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
