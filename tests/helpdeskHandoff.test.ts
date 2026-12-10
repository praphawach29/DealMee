import test from 'node:test'
import assert from 'node:assert/strict'
import { handoffTicketFields, openHelpdeskTicket } from '../src/lib/inbox/helpdeskHandoff.ts'

test('ticket tags use the complaint, not incidental words in the mood or contact line', () => {
  const fields = handoffTicketFields({reason:'ส่งต่อคน', case_summary:'ปัญหา: ของยังไม่ถึง ของพัง อยากขอคืนเงิน\nเกิดอะไรขึ้นก่อนหน้า: -\nอารมณ์ลูกค้า: ไม่พอใจ\nติดต่อลูกค้า: ทางแชท',urgency:'urgent'})
  assert.deepEqual(fields.tags, ['ตามพัสดุ','สินค้ามีปัญหา','ขอคืนเงิน'])
  assert.equal(fields.priority, 'urgent')
  assert.equal(fields.summary.split('\n').length, 4)
  const ordinary = handoffTicketFields({reason:'ขอคุยกับพนักงาน'})
  assert.deepEqual(ordinary.tags, [])
  assert.equal(ordinary.priority, 'normal')
  assert.equal(ordinary.summary.split('\n').length, 4)
})

test('use trusted conversation/shop IDs and fail if the durable handoff cannot be written', async () => {
  const db = {rpc(name: string, args: Record<string, unknown>) {
    assert.equal(name, 'helpdesk_open'); assert.equal(args.p_shop_id, 'shop'); assert.equal(args.p_conversation_id,'conv')
    return Promise.resolve({error: {message:'failed'}})
  }}
  await assert.rejects(openHelpdeskTicket({db,shopId:'shop',conversationId:'conv',args:{shop_id:'forged',reason:'test'}}), /ticket/i)
})
