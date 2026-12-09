import test from 'node:test'
import assert from 'node:assert/strict'
import { generateProactiveMessage, type FollowUpTask } from '../src/lib/ai/proactiveFollowUp.ts'

test('qr_recovery follow up message formats order number and amount correctly', () => {
  const task: FollowUpTask = {
    id: 'test-task-1',
    shop_id: 'shop-1',
    conversation_id: 'conv-1',
    customer_user_id: 'user-1',
    task_type: 'qr_recovery',
    reference_id: 'ORD-1001',
    trigger_at: new Date().toISOString(),
    status: 'pending',
    payload: {
      orderNumber: 'ORD-1001',
      amount: 1250,
      customerName: 'คุณสมชาย',
    },
    created_at: new Date().toISOString(),
  }

  const msg = generateProactiveMessage({ task, shop: { name: 'ร้านเสื้อผ้าแฟชั่น' } })
  assert.match(msg, /#ORD-1001/)
  assert.match(msg, /1,250 บาท/)
  assert.match(msg, /กำลังเตรียมแพ็กสินค้า/)
  assert.match(msg, /ส่งรูปสลิป/)
})

test('qr_recovery follow up applies male voice personality if configured', () => {
  const task: FollowUpTask = {
    id: 'test-task-2',
    shop_id: 'shop-2',
    conversation_id: 'conv-2',
    customer_user_id: 'user-2',
    task_type: 'qr_recovery',
    reference_id: 'ORD-1002',
    trigger_at: new Date().toISOString(),
    status: 'pending',
    payload: {
      orderNumber: 'ORD-1002',
      amount: 500,
    },
    created_at: new Date().toISOString(),
  }

  const msg = generateProactiveMessage({ task, shop: { name: 'ร้านไอที', personality: 'ชาย สุภาพ เป็นกันเอง' } })
  assert.match(msg, /ครับ/)
  assert.equal(msg.includes('ค่ะ'), false)
})
