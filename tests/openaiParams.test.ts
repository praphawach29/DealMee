import assert from 'node:assert/strict'
import test from 'node:test'
import { openAiTokenParams, openAiUsage } from '../src/lib/ai/salesAgentEngine.ts'

// 4 Dec 2026, probe against the platform key: gpt-6-luna answers 400 "Unsupported parameter:
// 'max_tokens'" and accepts max_completion_tokens with reasoning_effort 'none'. Only gpt-5*
// got the new parameters, so any gpt-6 model failed on every call.

test('gpt-5 and later get max_completion_tokens and no reasoning', () => {
  for (const model of ['gpt-5.6-luna', 'gpt-6-luna', 'gpt-6.2-sol', 'gpt-10-x']) {
    assert.deepEqual(openAiTokenParams(model, 4096), { max_completion_tokens: 4096, reasoning_effort: 'none' }, model)
  }
})

test('older chat models keep max_tokens', () => {
  for (const model of ['gpt-4o-mini', 'gpt-4.1', 'llama-3.1-70b', 'deepseek-chat']) {
    assert.deepEqual(openAiTokenParams(model, 4096), { max_tokens: 4096 }, model)
  }
})

test('cached prompt tokens are counted', () => {
  assert.deepEqual(
    openAiUsage({ prompt_tokens: 12000, completion_tokens: 120, total_tokens: 12120, prompt_tokens_details: { cached_tokens: 10240 } }),
    { promptTokens: 12000, completionTokens: 120, totalTokens: 12120, provider: 'openai', cacheReadTokens: 10240 },
  )
  assert.deepEqual(
    openAiUsage({ prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }),
    { promptTokens: 10, completionTokens: 2, totalTokens: 12, provider: 'openai' },
  )
  assert.equal(openAiUsage(undefined), undefined)
})
