import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildHandoverSummary,
  detectFrustration,
  frustrationPromptContext,
  troubleshootingPromptContext,
} from '../src/lib/ai/callCenterSupport.ts'

// ─── 1.1 Level detection ─────────────────────────────────────────────────────

test('calm messages are level 0', () => {
  for (const message of [
    'สวัสดีค่ะ อยากทราบราคาหูฟังรุ่นนี้ค่ะ',
    'hello, do you have this in blue?',
    'ขอบคุณมากนะคะ',
  ]) {
    assert.equal(detectFrustration({ message }).level, 0, message)
    assert.equal(detectFrustration({ message }).supportIssue, false, message)
  }
})

test('Level 1: impatience and repeated unanswered asks', () => {
  assert.equal(detectFrustration({ message: 'ทำไมยังไม่ตอบ???', recentCustomerMessages: [] }).level, 1)
  assert.equal(detectFrustration({ message: 'hello???', recentCustomerMessages: [] }).level, 1)
  // politely repeated same short question → repeated_ask
  const r = detectFrustration({
    message: 'ส่งวันไหนคะ',
    recentCustomerMessages: ['ส่งวันไหนคะ'],
  })
  assert.equal(r.level, 1)
  assert.ok(r.signals.includes('repeated_ask'))
})

test('Level 2: blame and complaints (พัง / ตามของ / คืนเงิน)', () => {
  for (const message of [
    'ของพังค่ะ สั่งไปทำไม',
    'ตามของยังไงคะ สั่งมาสัปดาห์แล้ว',
    'ยังไม่ได้รับของเลยค่ะ',
    'I want a refund, the item arrived damaged',
  ]) {
    assert.equal(detectFrustration({ message }).level, 2, message)
    assert.equal(detectFrustration({ message }).supportIssue, true, message)
  }
})

test('Level 3: rage words, fraud accusations and threats beat everything', () => {
  for (const message of [
    'ร้านนี้โกงลูกค้า จะแจ้งความ',
    'this is a scam, give me my money back right now',
    'พูดกับผู้จัดการเดี๋ยวนี้!!',
  ]) {
    assert.equal(detectFrustration({ message }).level, 3, message)
  }
  // rage in history pins level 3 even if the newest message looks calm
  assert.equal(
    detectFrustration({ message: 'งั้นตอบมาซิ', recentCustomerMessages: ['ร้านโกง จะแจ้งความแน่นอน'] }).level,
    3,
  )
})

test('complaints across several turns escalate to level 2', () => {
  const r = detectFrustration({
    message: 'ตอบดิ',
    recentCustomerMessages: ['ของยังไม่มาเลย', 'ทำไมยังไม่ตอบ'],
  })
  assert.equal(r.level, 2)
  assert.ok(r.signals.includes('escalating_thread'))
})

test('a price remark is not frustration', () => {
  assert.equal(detectFrustration({ message: 'แพงจังเลยค่ะ' }).level, 0)
})

// ─── 1.1 → prompt shaping ────────────────────────────────────────────────────

test('prompt context is empty at level 0 and grows with the level', () => {
  assert.equal(frustrationPromptContext(0), '')
  assert.ok(frustrationPromptContext(1).includes('กระชับ'))
  assert.ok(frustrationPromptContext(2).includes('Empathy First'))
  assert.ok(frustrationPromptContext(3).includes('request_human_agent'))
})

// ─── 1.2 Multi-turn troubleshooting ──────────────────────────────────────────

test('support issues get one-question-at-a-time rules, level 3 does not', () => {
  assert.ok(troubleshootingPromptContext(true, 0).includes('ทีละ 1 คำถาม'))
  assert.equal(troubleshootingPromptContext(false, 2), '')
  // Level 3 stops diagnosing and hands over instead
  assert.equal(troubleshootingPromptContext(true, 3), '')
})

// ─── 1.3 Smart handover summary ──────────────────────────────────────────────

test('handover summary is four labelled lines an admin can act on', () => {
  const summary = buildHandoverSummary({
    level: 2,
    message: 'ของผิดไปค่ะ อยากเปลี่ยน',
    recentCustomerMessages: ['สั่งเมื่อวันจันทร์', 'ยังไม่ได้รับของ'],
    customerName: 'คุณแพรวา',
    phone: '0812345678',
  })
  const lines = summary.split('\n')
  assert.equal(lines.length, 4)
  assert.ok(lines[0].startsWith('ปัญหา: ของผิดไปค่ะ'))
  assert.ok(lines[1].includes('ยังไม่ได้รับของ'))
  assert.ok(lines[2].includes('ไม่พอใจ'))
  assert.ok(lines[3].includes('0812345678'))
})

test('handover summary says so when no phone was left', () => {
  const summary = buildHandoverSummary({ level: 3, message: 'โกง จะแจ้งความ', recentCustomerMessages: [] })
  assert.ok(summary.includes('ยังไม่มีเบอร์โทร'))
  assert.ok(summary.includes('โกรธจัด'))
})
