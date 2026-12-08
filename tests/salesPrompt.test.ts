import assert from 'node:assert/strict'
import test from 'node:test'
import { salesRules } from '../src/lib/ai/salesPrompt.ts'

// 8 Dec 2026 benchmark: retail replies invented product properties, handed ambiguous
// questions to the admin and ran long. The old block was about 9,700 characters.

test('the sales block is short', () => {
  assert.ok(salesRules(true).length < 5600, String(salesRules(true).length))
})

test('product properties come only from the shop data', () => {
  const rules = salesRules(true)
  assert.match(rules, /\[ห้ามเติมข้อมูลสินค้า\]/)
  assert.match(rules, /แห้งไว/)
  assert.doesNotMatch(rules, /ขายดีมากเลยค่ะ/)
})

test('an ambiguous question gets a clarifying question, not a hand-off', () => {
  assert.match(salesRules(true), /ถามกลับ 1 คำถาม[^\n]*ไม่ต้องส่งต่อแอดมิน/)
})

test('the tool protocols survive', () => {
  const rules = salesRules(false)
  for (const tool of ['search_products', 'create_quotation', 'create_official_letter', 'take_order', 'send_payment_qr', 'check_available_slots', 'book_appointment', 'cancel_booking', 'request_human_agent']) {
    assert.match(rules, new RegExp(tool))
  }
  assert.match(rules, /เลขที่ออเดอร์/)
  assert.match(rules, /เลขที่จอง/)
  assert.match(rules, /ห้ามเสนอหรือรับออเดอร์แบบเก็บเงินปลายทาง/)
  assert.match(salesRules(true), /เก็บปลายทาง/)
  assert.match(rules, /ห้าม markdown/)
})
