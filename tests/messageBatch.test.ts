import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AI_IMAGE_METADATA,
  BATCH_MAX_SPAN_MS,
  BATCH_WAIT_MS,
  imageOnlyQuery,
  mergeCustomerTexts,
  pendingCustomerTurn,
  replyIsSuperseded,
  supersededTextEvents,
} from '../src/lib/line/messageBatch.ts'

const at = (seconds: number) => new Date(Date.UTC(2026, 10, 24, 9, 35, 0) + seconds * 1000).toISOString()

test('two quick messages are answered once, by the newer one, with both texts', () => {
  // CheckMee, 24 Nov 2026 09:35: two messages four seconds apart got two replies
  const turn = pendingCustomerTurn([
    { id: 'b0', sender_type: 'bot', message: 'แจ้งเตือนได้ค่ะ', created_at: at(-60) },
    { id: 'u1', sender_type: 'user', message: 'เวลาพนักงานลงเข้าออกงานจะขึ้นแจ้งเตือนของเรามั้ยคะ', created_at: at(0) },
    { id: 'u2', sender_type: 'user', message: 'หรือว่าต้องกดเข้าไปดูเท่านั้น', created_at: at(4) },
  ])
  assert.equal(turn?.latestId, 'u2')
  assert.deepEqual(turn?.texts, ['เวลาพนักงานลงเข้าออกงานจะขึ้นแจ้งเตือนของเรามั้ยคะ', 'หรือว่าต้องกดเข้าไปดูเท่านั้น'])
  assert.equal(mergeCustomerTexts(turn!.texts), 'เวลาพนักงานลงเข้าออกงานจะขึ้นแจ้งเตือนของเรามั้ยคะ\nหรือว่าต้องกดเข้าไปดูเท่านั้น')
})

test('the older message sees a newer one and stays silent', () => {
  const turn = pendingCustomerTurn([
    { id: 'u1', sender_type: 'user', message: 'ก', created_at: at(0) },
    { id: 'u2', sender_type: 'user', message: 'ข', created_at: at(3) },
  ])
  assert.notEqual(turn?.latestId, 'u1')
})

test('messages the bot or an admin already answered are not repeated', () => {
  const turn = pendingCustomerTurn([
    { id: 'u1', sender_type: 'user', message: 'เก่า', created_at: at(0) },
    { id: 'a1', sender_type: 'admin', message: 'ตอบแล้วค่ะ', created_at: at(10) },
    { id: 'u2', sender_type: 'user', message: 'ใหม่', created_at: at(20) },
  ])
  assert.deepEqual(turn?.texts, ['ใหม่'])
})

test('messages left unanswered long ago are not pulled into a new reply', () => {
  const turn = pendingCustomerTurn([
    { id: 'u1', sender_type: 'user', message: 'ตอนแอดมินพักบอท', created_at: at(0) },
    { id: 'u2', sender_type: 'user', message: 'ใหม่', created_at: at(BATCH_MAX_SPAN_MS / 1000 + 60) },
  ])
  assert.deepEqual(turn?.texts, ['ใหม่'])
})

test('commands and image placeholders are left out of the merged text', () => {
  const turn = pendingCustomerTurn([
    { id: 'u1', sender_type: 'user', message: '[รูปภาพ]', created_at: at(0) },
    { id: 'u2', sender_type: 'user', message: '/ai', created_at: at(1) },
    { id: 'u3', sender_type: 'user', message: 'คืออะไรคะ', created_at: at(2) },
  ])
  assert.deepEqual(turn?.texts, ['คืออะไรคะ'])
})

test('a newest message from the bot means nothing is pending', () => {
  assert.equal(pendingCustomerTurn([{ id: 'b', sender_type: 'bot', message: 'x', created_at: at(0) }]), null)
  assert.equal(pendingCustomerTurn([]), null)
})

test('in one delivery, only the last text from each customer answers', () => {
  const text = (userId: string, t: string) => ({ type: 'message', message: { type: 'text', text: t }, source: { userId } })
  const image = (userId: string) => ({ type: 'message', message: { type: 'image' }, source: { userId } })
  const result = supersededTextEvents([text('A', 'หนึ่ง'), image('A'), text('B', 'x'), text('A', 'สอง')])
  assert.deepEqual([...result], [0])
})

test('a trailing command does not silence the messages before it', () => {
  const text = (t: string) => ({ type: 'message', message: { type: 'text', text: t }, source: { userId: 'A' } })
  assert.deepEqual([...supersededTextEvents([text('ถามหน่อย'), text('/ai')])], [])
})

// 5 Dec 2026: with Lite routing the model answers in about a second, and the 4 s wait was the
// largest part of a ~7 s reply on LINE. The owner chose 2 s, accepting that messages sent
// more than ~2 s apart (as in the 24 Nov case, 4 s apart) get separate replies again.
test('a message waits 2 seconds for the customer to keep typing', () => {
  assert.equal(BATCH_WAIT_MS, 2000)
})

const aiImage = (id: string, lineId: string, seconds: number) => ({
  id, sender_type: 'user', message: '[ลูกค้าส่งรูปภาพ]', created_at: at(seconds),
  platform_message_id: lineId, metadata: { ...AI_IMAGE_METADATA },
})

test('two images sent together are answered once, by the newer one, with both images', () => {
  // CheckMee, 7 Dec 2026 13:47: two screenshots at once got two replies, one of them
  // repeating the answer to a question from 5 Dec
  const messages = [
    { id: 'b0', sender_type: 'bot', message: 'ได้ค่ะ', created_at: at(-60) },
    aiImage('i1', 'L1', 0),
    aiImage('i2', 'L2', 0.3),
  ]
  const turn = pendingCustomerTurn(messages)
  assert.equal(turn?.latestId, 'i2')
  assert.deepEqual(turn?.imageRefs, ['L1', 'L2'])
  assert.deepEqual(turn?.texts, [])
  assert.equal(replyIsSuperseded(messages, 'i1'), true)
  assert.equal(replyIsSuperseded(messages, 'i2'), false)
})

test('a text sent right after an image answers both', () => {
  const turn = pendingCustomerTurn([aiImage('i1', 'L1', 0), { id: 'u1', sender_type: 'user', message: 'อนุมัติยังไงคะ', created_at: at(1) }])
  assert.equal(turn?.latestId, 'u1')
  assert.deepEqual(turn?.imageRefs, ['L1'])
  assert.deepEqual(turn?.texts, ['อนุมัติยังไงคะ'])
})

test('a payment slip or a command does not silence the message before it', () => {
  const messages = [
    { id: 'u1', sender_type: 'user', message: 'ถามหน่อยค่ะ', created_at: at(0) },
    { id: 's1', sender_type: 'user', message: '[ลูกค้าส่งรูปภาพ — สลิปยอด 500 บาท]', created_at: at(1), platform_message_id: 'L9' },
    { id: 'c1', sender_type: 'user', message: '/ai', created_at: at(2) },
  ]
  assert.equal(pendingCustomerTurn(messages)?.latestId, 'u1')
  assert.deepEqual(pendingCustomerTurn(messages)?.imageRefs, [])
  assert.equal(replyIsSuperseded(messages, 'u1'), false)
})

test('a reply written while a newer message arrived is dropped', () => {
  // CheckMee, 3 Dec 2026: messages 7 s apart; the second one's wait ended while the first
  // reply was still being written, so both replies went out
  const whileWriting = [
    { id: 'u1', sender_type: 'user', message: 'ตั้งแบบยืดหยุ่นไว้', created_at: at(0) },
    { id: 'u2', sender_type: 'user', message: 'แต่ก็ไม่เห็นจะหักเลยค่ะ', created_at: at(7) },
  ]
  assert.equal(replyIsSuperseded(whileWriting, 'u1'), true)
  assert.equal(replyIsSuperseded(whileWriting, 'u2'), false)
})

test('a reply is dropped when someone has already answered after it', () => {
  assert.equal(replyIsSuperseded([
    { id: 'u1', sender_type: 'user', message: 'ก', created_at: at(0) },
    { id: 'b1', sender_type: 'bot', message: 'ตอบแล้ว', created_at: at(5) },
  ], 'u1'), true)
})

test('an image with no typed question tells the model so, instead of an empty query', () => {
  assert.equal(imageOnlyQuery(2), '[ลูกค้าส่งรูปภาพ 2 รูป โดยไม่ได้พิมพ์คำถาม]')
})
