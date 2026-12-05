import assert from 'node:assert/strict'
import test from 'node:test'
import { getGeminiPromptCache } from '../src/lib/ai/geminiCache.ts'

// 4 Dec 2026, production log: two messages a minute apart each created a new prompt cache
// ("[Gemini cache] created ..."), about 2 s and a storage charge each, because every Vercel
// instance only remembered its own caches. A cache now carries a name derived from what it
// holds, and an instance that has not seen it looks it up before creating one.

type Call = { method: string; url: string; body?: any }

function mockFetch(handler: (call: Call) => unknown): Call[] {
  const calls: Call[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const call = { method: init?.method || 'GET', url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined }
    calls.push(call)
    return new Response(JSON.stringify(handler(call)), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
  return calls
}

const later = (ms: number) => new Date(Date.now() + ms).toISOString()

test('a cache another instance created is reused instead of creating a second one', async () => {
  let createdName = ''
  const first = mockFetch((call) => {
    if (call.method === 'POST') {
      createdName = 'cachedContents/abc'
      return { name: createdName, expireTime: later(900_000), displayName: call.body.displayName }
    }
    return { cachedContents: [] }
  })
  const name = await getGeminiPromptCache({ apiKey: 'k', model: 'gemini-3.5-flash-lite', systemText: 'shop A rules', tools: [] })
  assert.equal(name, 'cachedContents/abc')
  const created = first.find((call) => call.method === 'POST')
  assert.match(created?.body.displayName, /^dealmee-[0-9a-f]{40,}$/)

  // A different instance: same prompt, no memory of it - it must find the existing cache by name
  const { getGeminiPromptCache: freshInstance } = await import(`../src/lib/ai/geminiCache.ts?instance=${Date.now()}`)
  const second = mockFetch((call) => {
    if (call.method === 'POST') throw new Error('should not create')
    return { cachedContents: [{ name: 'cachedContents/abc', model: 'models/gemini-3.5-flash-lite', displayName: created?.body.displayName, expireTime: later(600_000) }] }
  })
  assert.equal(await freshInstance({ apiKey: 'k', model: 'gemini-3.5-flash-lite', systemText: 'shop A rules', tools: [] }), 'cachedContents/abc')
  assert.equal(second.filter((call) => call.method === 'POST').length, 0)
})

test('an expiring or different cache is not reused', async () => {
  const calls = mockFetch((call) => {
    if (call.method === 'POST') return { name: 'cachedContents/new', expireTime: later(900_000) }
    return {
      cachedContents: [
        { name: 'cachedContents/old', model: 'models/gemini-3.5-flash-lite', displayName: 'dealmee-whatever', expireTime: later(600_000) },
        { name: 'cachedContents/soon', model: 'models/gemini-3.5-flash-lite', displayName: 'x', expireTime: later(10_000) },
      ],
    }
  })
  assert.equal(await getGeminiPromptCache({ apiKey: 'k', model: 'gemini-3.5-flash-lite', systemText: 'shop B rules', tools: [] }), 'cachedContents/new')
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1)
})
