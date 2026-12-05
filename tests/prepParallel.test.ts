import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// 4 Dec 2026, production log: about 5-6 s passed between a LINE message arriving and the
// model being called, most of it lookups made one after another although none of them
// needs another's result. They now start together and are each awaited where they were used.
const engine = readFileSync(new URL('../src/lib/ai/salesAgentEngine.ts', import.meta.url), 'utf8')

test('independent per-message lookups start together, before the first slow step', () => {
  const firstKnowledgeLoad = engine.indexOf('await loadKnowledgeContext(')
  for (const lookup of ['getCustomerProfileSummary(', 'retrieveWinningTrajectories(', 'retrieveActiveShopSkills(', 'retrieveAgentMemories(', ".from('conversations')"]) {
    const at = engine.indexOf(lookup, engine.indexOf('async function preparePlanningState'))
    assert.ok(at > 0 && at < firstKnowledgeLoad, `${lookup} should start before knowledge retrieval`)
    const line = engine.lastIndexOf('startEarly(', at)
    assert.ok(line > 0 && at - line < 400, `${lookup} should be started with startEarly`)
  }
})

test('the preparation time is logged so production can be measured', () => {
  assert.match(engine, /\[Prep time\]/)
})
