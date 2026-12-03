import assert from 'node:assert/strict'
import test from 'node:test'
import { claudeRequestBody, claudeThinkingParams } from '../src/lib/ai/salesAgentEngine.ts'

// 4 Dec 2026: Claude 5.x models think before answering unless told not to, and that thinking
// is billed as output and adds latency - not wanted for a chat reply. Each model has its own
// accepted setting; the wrong one is a 400 (Anthropic API reference, Thinking & Effort).

test('each Claude model gets the thinking setting it accepts for a chat reply', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['claude-haiku-5-5', { thinking: { type: 'disabled' } }],
    ['claude-sonnet-5-5', { thinking: { type: 'between_tools' } }],
    ['claude-sonnet-5', { thinking: { type: 'disabled' } }],
    ['claude-opus-5', { thinking: { type: 'disabled' } }],
    ['claude-opus-5-5', { output_config: { effort: 'low' } }],
    ['claude-fable-5-2', { output_config: { effort: 'low' } }],
    ['claude-sonnet-4-20250514', {}],
    ['claude-haiku-4-5', {}],
  ]
  for (const [model, expected] of cases) assert.deepEqual(claudeThinkingParams(model), expected, model)
})

test('the request caches the per-shop prompt and carries the thinking setting', () => {
  const body = claudeRequestBody({
    model: 'claude-haiku-5-5',
    staticSystemPrompt: 'กฎของร้าน',
    dynamicSystemPrompt: 'ข้อมูลลูกค้า',
    turns: [{ role: 'user', text: 'ส่งกี่วัน' }],
    toolSet: [{ name: 'search_products', description: 'ค้นสินค้า', parameters: { type: 'object', properties: {} } }] as never,
    maxTokens: 4096,
  })
  assert.equal(body.model, 'claude-haiku-5-5')
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.deepEqual((body.system as any[])[0], { type: 'text', text: 'กฎของร้าน', cache_control: { type: 'ephemeral' } })
  assert.equal((body.tools as any[])[0].name, 'search_products')
  assert.equal('tool_choice' in body, false)
})
