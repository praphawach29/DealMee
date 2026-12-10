import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { POST } from '../src/app/api/cron/helpdesk-sla/route.ts'

// Exercise the real route, PostgREST filters and LINE helper. Never leave this process.
function setup(t: TestContext, options: { pushOK?: boolean; noChannel?: boolean; stale?: boolean; stampLost?: boolean; rpcError?: boolean } = {}) {
  const env = { CRON_SECRET: ' secret ', NEXT_PUBLIC_SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test-key' }
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key]; process.env[key] = value
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  }
  const row = { id: 'ticket', shop_id: 'shop', priority: 'urgent', status: 'open', opened_at: new Date(Date.now()-3600000).toISOString(), sla_claimed_at: new Date().toISOString() }
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, opts: RequestInit = {}) => {
    const req = new Request(input, opts), url = new URL(req.url), query = url.searchParams
    const endpoint = url.pathname.split('/').pop(); calls.push(`${req.method} ${endpoint}`)
    if (url.origin === 'https://db.invalid') {
      if (endpoint === 'helpdesk_claim_sla') return Response.json(options.rpcError ? { message: 'private DB error' } : [row], { status: options.rpcError ? 503 : 200 })
      if (endpoint === 'shops') {
        assert.equal(query.get('id'), 'eq.shop')
        return Response.json({ line_token: options.noChannel ? null : 'shop-token', owner_line_id: 'admin', features: {} })
      }
      assert.equal(endpoint, 'helpdesk_tickets')
      for (const [key,value] of Object.entries({id:'eq.ticket', shop_id:'eq.shop', sla_alerted_at:'is.null'})) assert.equal(query.get(key), value)
      assert.ok(query.getAll('sla_claimed_at').includes(`eq.${row.sla_claimed_at}`))
      if (req.method === 'GET') {
        assert.equal(query.get('read_at'), 'is.null'); assert.equal(query.get('closed_at'), 'is.null')
        assert.equal(query.get('status'), 'neq.closed'); assert.equal(query.get('priority'), 'eq.urgent')
        const cutoff = Date.parse(query.get('opened_at')!.slice(4))
        assert.ok(Math.abs(Date.now() - cutoff - 15 * 60_000) < 2000)
        assert.ok(query.getAll('sla_claimed_at').some(v => v.startsWith('gt.')))
        return Response.json(options.stale ? [] : [{ id: row.id }])
      }
      const stamp = await req.json(); assert.ok(Date.parse(stamp.sla_alerted_at)); assert.equal(stamp.sla_claimed_at, null)
      return Response.json(options.stampLost ? [] : [{ id: row.id }])
    }
    assert.equal(url.href,'https://api.line.me/v2/bot/message/push'); assert.equal(req.headers.get('authorization'), 'Bearer shop-token')
    const body = await req.json(); assert.equal(body.to, 'admin'); assert.match(body.messages[0].text, /15/)
    return new Response(null, { status: options.pushOK === false ? 429 : 200 })
  })
  return { calls, run: (auth = 'Bearer secret') => POST(new Request('https://test.invalid', { method: 'POST', headers: { authorization: auth } })) }
}

test('rejects unauthorized and unconfigured requests before claiming', async t => {
  const {run, calls} = setup(t)
  assert.equal((await run('Bearer wrong')).status, 401)
  process.env.CRON_SECRET = ' '; assert.equal((await run()).status, 503); assert.deepEqual(calls, [])
})

test('claims, resolves the shop, rechecks immediately before LINE, then stamps with its lease', async t => {
  const {run, calls} = setup(t)
  const res = await run(); assert.equal(res.status, 200); assert.equal((await res.json()).sent, 1)
  assert.deepEqual(calls, ['POST helpdesk_claim_sla','GET shops','GET helpdesk_tickets','POST push','PATCH helpdesk_tickets'])
})

for (const [name, options, counter, status, lastCall] of [
  ['ticket changed or lease lost', { stale: true }, 'skipped', 200, 'GET helpdesk_tickets'],
  ['no shop channel', { noChannel: true }, 'noChannel', 200, 'GET shops'],
  ['provider rejected', { pushOK: false }, 'failed', 502, 'POST push'],
  ['stamp lost after acceptance', { stampLost: true }, 'unconfirmed', 502, 'PATCH helpdesk_tickets'],
] as const) {
  test(name, async t => {
    const {run, calls} = setup(t, options)
    const res = await run(), report = await res.json()
    assert.equal(res.status, status); assert.equal(report[counter], 1); assert.equal(report.sent, 0)
    assert.equal(calls.at(-1), lastCall)
    if (!options.hasOwnProperty('stampLost')) assert.ok(!calls.includes('PATCH helpdesk_tickets'))
  })
}

test('claim failure does not send or expose database errors', async t => {
  const {run, calls} = setup(t, {rpcError: true}); const res = await run()
  assert.equal(res.status, 503); assert.doesNotMatch(await res.text(), /private DB error/)
  assert.deepEqual(calls, ['POST helpdesk_claim_sla'])
})
