/** Fields from request_human_agent are descriptive only; shop and conversation IDs come from the webhook context. */
const categories = [
  ['ตามพัสดุ', /ตาม(?:ของ|พัสดุ|ออเดอร์)|เลขพัสดุ|ยังไม่ได้รับ|ของยังไม่(?:มา|ถึง)|tracking|where.*(?:order|package)|not received/i],
  ['สินค้ามีปัญหา', /พัง|เสียหาย|ชำรุด|ใช้ไม่ได้|ของผิด|ส่งผิด|broken|defective|damaged|wrong item/i],
  ['ขอคืนเงิน', /คืนเงิน|เงินคืน|refund/i],
] as const

export function handoffTicketFields(args: Record<string, unknown>) {
  const reason = String(args.reason || 'ลูกค้าขอคุยกับแอดมิน').replace(/\s+/g, ' ').slice(0, 300)
  const summary = String(args.case_summary || '').trim().slice(0, 1800) || [
    `ปัญหา: ${reason}`, 'เกิดอะไรขึ้นก่อนหน้า: ดูประวัติในแชท',
    'อารมณ์ลูกค้า: ไม่ระบุ', `ติดต่อ: ${String(args.phone || 'ทางแชทเดิม').replace(/\s+/g,' ').slice(0,80)}`,
  ].join('\n')
  const issue = `${reason} ${summary.split('\n').slice(0, 2).join(' ')}`
  return { summary, priority: args.urgency === 'urgent' || /โกรธจัด/.test(reason) ? 'urgent' : 'normal', tags: categories.filter(([, pattern]) => pattern.test(issue)).map(([tag]) => tag) }
}

export async function openHelpdeskTicket({db, shopId, conversationId, args}: {
  db: {rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{error: {message: string} | null}>}
  shopId: string; conversationId: string; args: Record<string, unknown>
}) {
  const fields = handoffTicketFields(args)
  const {error} = await db.rpc('helpdesk_open', { p_shop_id: shopId, p_conversation_id: conversationId,
    p_summary: fields.summary, p_priority: fields.priority, p_tags: fields.tags })
  if (error) throw new Error(`Helpdesk ticket could not be saved: ${error.message}`)
  return fields
}
