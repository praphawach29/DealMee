import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// 3 Dec 2026: the bot-settings form posted a hidden ai_model=gemini-3.8-flash and the
// action saved it, so every shop that pressed Save was pinned to that model and stopped
// following the platform's GEMINI_MODEL. The model is DealMee's choice (or the shop's own
// BYOK model), not a field of this form.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const form = read('../src/app/dashboard/settings/SettingsForm.tsx')
const actions = read('../src/app/dashboard/settings/actions.ts')

test('the bot-settings form does not post a model', () => {
  assert.doesNotMatch(form, /name="ai_model"/)
})

test('saving bot settings never writes shops.ai_model', () => {
  const saved = actions.match(/for \(const key of \[([^\]]*)\]\)/)?.[1] ?? ''
  assert.match(saved, /'bot_name'/)
  assert.doesNotMatch(saved, /ai_model/)
})
