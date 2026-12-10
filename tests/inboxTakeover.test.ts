import assert from 'node:assert/strict'
import test from 'node:test'
import { isPauseExpired } from '../src/lib/inbox/adminPause.ts'

const expired = { id: 'chat', paused_until: '2020-01-01T00:00:00Z' }
function ticketDb(data: unknown, error: unknown = null) {
  const query = { select: () => query, eq: () => query, in: (_:string, statuses:string[]) => {
    assert.deepEqual(statuses, ['open', 'in_progress']); return query
  }, limit: () => query, maybeSingle: async () => ({ data, error }) }
  return { from: (table:string) => { assert.equal(table, 'helpdesk_tickets'); return query } }
}

test('an active case outlives the takeover timer', async () => {
  assert.equal(await isPauseExpired(ticketDb({ id: 'case' }), expired), false)
})
test('without an active case, the legacy timer still expires', async () => {
  assert.equal(await isPauseExpired(ticketDb(null), expired), true)
})
test('pre-migration missing table preserves legacy timer; other read failures keep mute', async () => {
  assert.equal(await isPauseExpired(ticketDb(null, { code: 'PGRST205' }), expired), true)
  assert.equal(await isPauseExpired(ticketDb(null, { code: '42501' }), expired), false)
})
