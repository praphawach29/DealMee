import assert from 'node:assert/strict'
import { test } from 'node:test'
import { geminiContents, geminiStep } from './providers.ts'

// 3 Dec 2026: every live eval case that called a tool failed its second step with
// "Function call is missing a thought_signature" (HTTP 400), because the eval caller
// dropped the signature the engine itself echoes back (salesAgentEngine callGeminiApi).

test('a Gemini tool call keeps its thought signature from either spelling or a preceding part', () => {
  const onCall = geminiStep([{ functionCall: { name: 'search_products', args: { q: 'ยีน' } }, thoughtSignature: 'sig-a' }], 0)
  assert.equal(onCall.toolCall?.thoughtSignature, 'sig-a')
  const snake = geminiStep([{ functionCall: { name: 'check_stock', args: {} }, thought_signature: 'sig-b' }], 1)
  assert.equal(snake.toolCall?.thoughtSignature, 'sig-b')
  const before = geminiStep([{ thought: true, text: 'คิด', thoughtSignature: 'sig-c' }, { functionCall: { name: 'search_products', args: {} } }], 2)
  assert.equal(before.toolCall?.thoughtSignature, 'sig-c')
  // Thought text is not part of the reply
  assert.equal(before.text, '')
})

test('the next Gemini request echoes the signature on the functionCall part', () => {
  const contents = geminiContents([
    { role: 'user', text: 'ยีนขาม้ามีไหม' },
    { role: 'assistant', toolCall: { name: 'search_products', args: { q: 'ยีน' }, id: 'live-0', thoughtSignature: 'sig-a' } },
    { role: 'tool_result', toolCallId: 'live-0', toolName: 'search_products', result: 'กางเกงยีนส์ขาม้า 590 บาท' },
  ]) as { role: string; parts: Record<string, unknown>[] }[]
  assert.equal(contents[1].parts[0].thoughtSignature, 'sig-a')
  assert.deepEqual(contents[1].parts[0].functionCall, { name: 'search_products', args: { q: 'ยีน' } })
})

// 4 Dec 2026: comparing gpt-6-luna needs the eval to call OpenAI directly.
import { chatCompletionsBody, providerFromEnv } from './providers.ts'

test('EVAL_PROVIDER=openai reads the OpenAI key and defaults to gpt-6-luna', () => {
  const saved = { ...process.env }
  try {
    process.env.EVAL_PROVIDER = 'openai'
    delete process.env.EVAL_MODEL
    process.env.OPENAI_API_KEY = 'test-key'
    assert.deepEqual(providerFromEnv(), { provider: 'openai', model: 'gpt-6-luna', apiKey: 'test-key' })
  } finally {
    process.env = saved
  }
})

test('new OpenAI models get max_completion_tokens and no temperature; OpenRouter keeps its body', () => {
  const messages = [{ role: 'user', content: 'สวัสดี' }]
  const luna = chatCompletionsBody('openai', 'gpt-6-luna', messages, [])
  assert.equal(luna.max_completion_tokens, 1024)
  assert.equal(luna.reasoning_effort, 'none')
  assert.equal('temperature' in luna, false)
  assert.equal('max_tokens' in luna, false)
  const router = chatCompletionsBody('openrouter', 'google/gemini-2.5-flash', messages, [])
  assert.equal(router.temperature, 0.2)
  assert.equal('max_completion_tokens' in router, false)
})

// 4 Dec 2026: comparing Claude Haiku 5.5 / Sonnet 5.5 needs the eval to call Anthropic directly.
import { claudeStep } from './providers.ts'

test('EVAL_PROVIDER=anthropic reads the Claude key and defaults to claude-haiku-5-5', () => {
  const saved = { ...process.env }
  try {
    process.env.EVAL_PROVIDER = 'anthropic'
    delete process.env.EVAL_MODEL
    process.env.CLAUDE_API_KEY = 'test-key'
    assert.deepEqual(providerFromEnv(), { provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'test-key' })
  } finally {
    process.env = saved
  }
})

test('a Claude response gives its reply text, first tool call and cached tokens', () => {
  const step = claudeStep({
    content: [
      { type: 'thinking', thinking: '' },
      { type: 'text', text: 'เช็กสต็อกให้นะคะ' },
      { type: 'tool_use', id: 'toolu_1', name: 'check_stock', input: { product_name: 'เสื้อยืด' } },
    ],
    usage: { input_tokens: 800, output_tokens: 40, cache_read_input_tokens: 9600 },
  })
  assert.equal(step.text, 'เช็กสต็อกให้นะคะ')
  assert.deepEqual(step.toolCall, { name: 'check_stock', args: { product_name: 'เสื้อยืด' }, id: 'toolu_1' })
  assert.deepEqual(step.usage, { promptTokens: 10400, completionTokens: 40, cacheReadTokens: 9600 })
})
