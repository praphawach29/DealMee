import { createAdminClient } from '@/lib/supabase/admin'
import { pushToOwner } from '@/lib/billing/ownerAlerts'
import { adminLineRecipient } from '@/lib/line/adminAlertRouting'

type Claim = { id: string; shop_id: string; sla_claimed_at: string }
const MINUTE = 60_000

export async function runHelpdeskSla() {
  const db = createAdminClient()
  const deadline = Date.now() + 45_000 // Leave room for an in-flight send and its stamp.
  const { data, error } = await db.rpc('helpdesk_claim_sla')
  if (error || !Array.isArray(data)) throw new Error('Claim failed')
  const claims: Claim[] = data
  const result = { claimed: claims.length, sent: 0, skipped: 0, noChannel: 0, failed: 0, unconfirmed: 0, deferred: 0 }

  async function processClaim(c: Claim) {
    if (Date.now() >= deadline) return 'deferred' as const
    const { data: shop, error: shopError } = await db.from('shops')
      .select('line_token, owner_line_id, features').eq('id', c.shop_id).maybeSingle()
    if (shopError) throw shopError
    // Leave unsuccessful claims leased: never stamp a skip as delivered, or hot-loop a broken shop.
    if (!shop?.line_token?.trim() || shop.features?.admin_notify === false || !adminLineRecipient(shop)) return 'noChannel' as const

    const now = Date.now()
    if (now >= deadline) return 'deferred' as const
    // Mirror helpdesk_claim_sla's predicates: an in-progress but unread ticket is still due.
    const { data: live, error: checkError } = await db.from('helpdesk_tickets').select('id')
      .eq('id', c.id).eq('shop_id', c.shop_id).eq('sla_claimed_at', c.sla_claimed_at)
      .gt('sla_claimed_at', new Date(now - 5 * MINUTE).toISOString())
      .neq('status', 'closed').eq('priority', 'urgent').is('closed_at', null).is('read_at', null)
      .is('sla_alerted_at', null).lte('opened_at', new Date(now - 15 * MINUTE).toISOString())
    if (checkError) throw checkError
    if (!live?.length || !(Date.parse(c.sla_claimed_at) + 5 * MINUTE > Date.now())) return 'skipped' as const

    const inbox = `${process.env.NEXT_PUBLIC_APP_URL || 'https://app.dealmee.app'}/dashboard/inbox`
    const ok = await pushToOwner(shop, `⚠️ เคสด่วน ${c.id} ยังไม่มีคนเปิดอ่านหลัง 15 นาที\nเปิด Inbox เพื่อตรวจสอบ: ${inbox}`)
    if (!ok) return 'failed' as const
    // Record an accepted push even if the ticket was just read. Never overwrite a new claimant.
    try {
      const { data: stamped, error: stampError } = await db.from('helpdesk_tickets')
        .update({ sla_alerted_at: new Date().toISOString(), sla_claimed_at: null })
        .eq('id', c.id).eq('shop_id', c.shop_id).eq('sla_claimed_at', c.sla_claimed_at)
        .is('sla_alerted_at', null).select('id')
      return !stampError && stamped?.length === 1 ? 'sent' as const : 'unconfirmed' as const
    } catch { return 'unconfirmed' as const }
  }

  // A slow/failing shop need not hold up every other shop in the batch.
  let next = 0
  async function drain() {
    while (next < claims.length) {
      const claim = claims[next++]
      try { result[await processClaim(claim)]++ } catch { result.failed++ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, claims.length) }, drain))
  return result
}
