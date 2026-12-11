import test from 'node:test'
import assert from 'node:assert/strict'
import {
  botPausedForInactivity,
  FREE_MESSAGE_LIMIT,
  inactivityStage,
  quotaCheckFailsClosed,
} from '../src/lib/billing/trial.ts'

const NOW = new Date('2026-12-11T00:00:00Z')
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString()
const freeShop = (seenDaysAgo: number | null, extra: Record<string, unknown> = {}) => ({
  plan: 'free',
  plan_key: 'free',
  owner_last_seen_at: seenDaysAgo === null ? null : daysAgo(seenDaysAgo),
  ...extra,
})

test('Free plan allowance is 50 messages', () => {
  assert.equal(FREE_MESSAGE_LIMIT, 50)
})

test('inactivityStage: active, warn at 23 days, pause at 30 days', () => {
  assert.equal(inactivityStage(freeShop(22.9), NOW), 'none')
  assert.equal(inactivityStage(freeShop(23), NOW), 'warn')
  assert.equal(inactivityStage(freeShop(29.9), NOW), 'warn')
  assert.equal(inactivityStage(freeShop(30), NOW), 'pause')
  assert.equal(inactivityStage(freeShop(90), NOW), 'pause')
})

test('inactivityStage: no recorded visit counts as active', () => {
  assert.equal(inactivityStage(freeShop(null), NOW), 'none')
  assert.equal(inactivityStage(null, NOW), 'none')
})

test('inactivityStage: clock starts at the trial end when that is later than the last visit', () => {
  // Owner last seen 40 days ago, but the trial only ended 5 days ago
  const shop = freeShop(40, { plan: 'trial', plan_key: 'trial', trial_expires_at: daysAgo(5) })
  assert.equal(inactivityStage(shop, NOW), 'none')
  // Trial ended 31 days ago and no visit since
  const old = freeShop(40, { plan: 'trial', plan_key: 'trial', trial_expires_at: daysAgo(31) })
  assert.equal(inactivityStage(old, NOW), 'pause')
})

test('inactivityStage: running trials and paid plans are never idle', () => {
  const trial = { plan: 'trial', plan_key: 'trial', trial_expires_at: new Date(NOW.getTime() + 86_400_000).toISOString(), owner_last_seen_at: daysAgo(60) }
  assert.equal(inactivityStage(trial, NOW), 'none')
  const paid = { plan: 'pro', plan_key: 'pro', plan_expires_at: new Date(NOW.getTime() + 10 * 86_400_000).toISOString(), owner_last_seen_at: daysAgo(60) }
  assert.equal(inactivityStage(paid, NOW), 'none')
})

test('botPausedForInactivity reads only the explicit flag', () => {
  assert.equal(botPausedForInactivity({ features: { bot_paused_inactive: true } }), true)
  assert.equal(botPausedForInactivity({ features: { auto_reply: false } }), false)
  assert.equal(botPausedForInactivity({ features: null }), false)
  assert.equal(botPausedForInactivity(null), false)
})

test('quota lookup failure: Free fails closed, trial and paid keep answering', () => {
  assert.equal(quotaCheckFailsClosed({ plan: 'free', plan_key: 'free' }), true)
  assert.equal(quotaCheckFailsClosed({ plan: 'pro', plan_key: 'pro' }), false)
  assert.equal(quotaCheckFailsClosed({ plan: 'byok', plan_key: 'byok' }), false)
  const trial = { plan: 'trial', plan_key: 'trial', trial_expires_at: new Date(Date.now() + 86_400_000).toISOString() }
  assert.equal(quotaCheckFailsClosed(trial), false)
  const expiredTrial = { plan: 'trial', plan_key: 'trial', trial_expires_at: new Date(Date.now() - 86_400_000).toISOString() }
  assert.equal(quotaCheckFailsClosed(expiredTrial), true)
})
