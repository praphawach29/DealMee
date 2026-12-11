import { createAdminClient } from '@/lib/supabase/admin'
import {
  botPausedForInactivity,
  FREE_MESSAGE_LIMIT,
  INACTIVITY_PAUSE_DAYS,
  inactivityStage,
  TRIAL_DAYS,
  trialStatus,
} from './trial'
import { isOrderPaid } from '@/lib/orders/paymentState'
import { adminLineRecipient, shouldSendAdminAlert } from '@/lib/line/adminAlertRouting'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://app.dealmee.app'
const UPGRADE_URL = `${APP_URL}/dashboard/billing`

type Shop = Record<string, any>

/** LINE push to the shop owner through the shop's own OA; silently skipped when not set up. */
export async function pushToOwner(shop: Shop, text: string): Promise<boolean> {
  const token = shop.line_token ? String(shop.line_token).trim() : ''
  const to = adminLineRecipient(shop)
  if (!token || !to) return false
  try {
    const res = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ to, messages: [{ type: 'text', text }] }),
    })
    if (!res.ok) console.error('[OwnerAlerts] LINE push failed:', await res.text())
    return res.ok
  } catch (err) {
    console.error('[OwnerAlerts] LINE push exception:', err)
    return false
  }
}

/** Order/slip alerts to the shop admin; skipped when the shop turned admin notifications off. */
export async function notifyShopAdmin(
  shop: Shop,
  text: string,
  options: { excludeLineUserId?: string | null } = {}
): Promise<void> {
  if (shop?.features?.admin_notify === false) return
  if (!shouldSendAdminAlert(shop, options.excludeLineUserId)) return
  await pushToOwner(shop, text)
}

async function setFeatureFlag(shopId: string, key: string, value: unknown) {
  const admin = createAdminClient()
  // Re-read so a settings save made in between isn't overwritten with a stale copy
  const { data } = await admin.from('shops').select('features').eq('id', shopId).single()
  await admin.from('shops').update({ features: { ...((data?.features as Record<string, any>) || {}), [key]: value } }).eq('id', shopId)
}

async function setFeatureFlags(shopId: string, flags: Record<string, unknown>) {
  const admin = createAdminClient()
  const { data } = await admin.from('shops').select('features').eq('id', shopId).single()
  await admin.from('shops').update({ features: { ...((data?.features as Record<string, any>) || {}), ...flags } }).eq('id', shopId)
}

/** Orders and paid revenue since the trial began, for the reminder messages. */
async function trialResults(shopId: string, since: Date) {
  const admin = createAdminClient()
  const { data } = await admin
    .from('orders')
    .select('total_amount, status')
    .eq('shop_id', shopId)
    .gte('created_at', since.toISOString())
  const orders = data?.length || 0
  const revenue = (data || [])
    .filter((o: any) => isOrderPaid(o.status))
    .reduce((sum: number, o: any) => sum + (Number(o.total_amount) || 0), 0)
  return { orders, revenue }
}

function resultsLine({ orders, revenue }: { orders: number; revenue: number }) {
  if (orders === 0) return ''
  return `\n\nช่วงทดลองที่ผ่านมา บอทรับออเดอร์ให้แล้ว ${orders} รายการ${revenue > 0 ? ` ยอดชำระแล้ว ${revenue.toLocaleString('th-TH')} บาท` : ''} 🎉`
}

type ReminderKey = 'd3' | 'd1' | 'ended'

function reminderText(key: ReminderKey, results: { orders: number; revenue: number }) {
  const stats = resultsLine(results)
  if (key === 'd3') {
    return `⏰ ช่วงทดลอง DealMee เหลืออีก 3 วัน${stats}\n\nหลังหมดช่วงทดลอง บอทยังตอบคำถามลูกค้าได้ แต่การรับออเดอร์ ส่ง QR และตรวจสลิปอัตโนมัติจะหยุด\nอัปเกรดเพื่อใช้งานต่อเนื่อง: ${UPGRADE_URL}`
  }
  if (key === 'd1') {
    return `⏰ ช่วงทดลอง DealMee จะหมดพรุ่งนี้${stats}\n\nอัปเกรดวันนี้ บอทจะรับออเดอร์และตรวจสลิปให้ต่อได้ทันที: ${UPGRADE_URL}`
  }
  return `ช่วงทดลอง DealMee หมดแล้ว ร้านของคุณย้ายมาใช้แพ็กเกจ Free${stats}\n\nข้อมูลทั้งหมดยังอยู่ครบ บอทยังตอบคำถามลูกค้าได้ (${FREE_MESSAGE_LIMIT} ข้อความ/เดือน) ส่วนออเดอร์และสลิปจะส่งให้แอดมินดูแลเอง\nอัปเกรดเมื่อไหร่ ทุกอย่างกลับมาทำงานทันที: ${UPGRADE_URL}`
}

/**
 * Sends the "3 days left", "1 day left" and "trial ended" messages, each once per
 * shop (tracked in features.trial_reminders_sent). Run from the follow-up cron.
 */
export async function sendTrialReminders(limit = 50): Promise<{ checked: number; sent: number }> {
  const admin = createAdminClient()
  const now = new Date()
  // Only trials ending within 3 days or ended in the last 7 (older ones were handled or predate this)
  const from = new Date(now.getTime() - 7 * 86_400_000).toISOString()
  const to = new Date(now.getTime() + 3 * 86_400_000).toISOString()

  const { data: shops } = await admin
    .from('shops')
    .select('id, plan, plan_key, trial_expires_at, line_token, owner_line_id, features')
    .or('plan.eq.trial,plan_key.eq.trial')
    .gte('trial_expires_at', from)
    .lte('trial_expires_at', to)
    .limit(limit)

  let sent = 0
  for (const shop of shops || []) {
    const trial = trialStatus(shop, now)
    if (!trial.isTrial || !trial.endsAt) continue
    const key: ReminderKey = trial.expired ? 'ended' : trial.daysLeft <= 1 ? 'd1' : 'd3'
    const already: string[] = Array.isArray(shop.features?.trial_reminders_sent) ? shop.features.trial_reminders_sent : []
    if (already.includes(key)) continue

    const since = new Date(trial.endsAt.getTime() - TRIAL_DAYS * 86_400_000)
    await pushToOwner(shop, reminderText(key, await trialResults(shop.id, since)))
    // Recorded even when LINE isn't linked, so the dashboard banner carries the message instead
    // of retrying every 5 minutes; a skipped 'd3' is also implied once 'd1' goes out.
    await setFeatureFlag(shop.id, 'trial_reminders_sent', [...already, key])
    sent++
  }
  return { checked: shops?.length || 0, sent }
}

/**
 * Tells the owner once per month that the AI quota ran out and customers are getting
 * a holding reply until someone answers or the shop upgrades.
 */
export async function notifyQuotaExhausted(shop: Shop): Promise<void> {
  // A bot paused for inactivity also returns the holding reply, but the quota isn't the reason
  if (botPausedForInactivity(shop)) return
  const period = new Date().toISOString().slice(0, 7)
  if (shop.features?.quota_alert_period === period) return
  await pushToOwner(
    shop,
    `⚠️ ข้อความ AI ของร้านเดือนนี้ใช้ครบแล้ว\nตอนนี้ลูกค้าที่ทักมาจะได้รับข้อความว่าแอดมินจะตอบกลับ กรุณาตอบลูกค้าใน Inbox\n\nซื้อแพ็กข้อความเสริมหรืออัปเกรดแพ็กเกจเพื่อให้บอทตอบต่อทันที: ${UPGRADE_URL}`
  )
  await setFeatureFlag(shop.id, 'quota_alert_period', period)
}

/**
 * Alerts the shop owner when their BYOK AI key fails (invalid, out of credits, or provider down),
 * notifying them that chats are being handed off to human admins. Throttled to at most once per 2 hours.
 */
export async function notifyByokKeyFailure(shop: Shop, provider: string, reason: string): Promise<boolean> {
  const lastAlertKey = 'byok_alert_last'
  const lastAlert = shop.features?.[lastAlertKey]
  const now = Date.now()
  if (lastAlert && now - Number(lastAlert) < 2 * 3600 * 1000) return false

  if (shop.features) {
    shop.features[lastAlertKey] = now
  }
  const ok = await pushToOwner(
    shop,
    `⚠️ แจ้งเตือน API Key (${provider.toUpperCase()}) ของร้านขัดข้อง\nสาเหตุ: ${reason}\n\nขณะนี้ระบบได้ส่งต่อแชตลูกค้าให้แอดมินดูแลแทนแล้ว กรุณาตรวจสอบยอดเงินคงเหลือหรือเปลี่ยน Key ได้ที่หน้าตั้งค่าบอท: ${APP_URL}/dashboard/settings`
  )
  try {
    await setFeatureFlag(shop.id, lastAlertKey, now)
  } catch {
    // Offline or test environment
  }
  return ok
}

/**
 * Idle Free shops: a LINE warning once the owner has been away 23 days, and at 30 days the bot
 * pauses (features.bot_paused_inactive; customers get the holding reply) with a second message.
 * Each step is recorded in features.inactivity_notices_sent so it goes out once. Opening the
 * dashboard clears the pause (see recordOwnerVisit). Run from the follow-up cron.
 */
export async function sendInactivityNotices(limit = 100): Promise<{ checked: number; warned: number; paused: number }> {
  const admin = createAdminClient()
  const now = new Date()
  const cutoff = new Date(now.getTime() - 20 * 86_400_000).toISOString()

  // Cheap pre-filter in SQL; inactivityStage makes the real call (plan, trial end, grace)
  const { data: shops } = await admin
    .from('shops')
    .select('id, plan, plan_key, trial_expires_at, plan_expires_at, owner_last_seen_at, line_token, owner_line_id, features')
    .lt('owner_last_seen_at', cutoff)
    .or('features->>bot_paused_inactive.is.null,features->>bot_paused_inactive.neq.true')
    .order('owner_last_seen_at', { ascending: true })
    .limit(limit)

  let warned = 0
  let paused = 0
  for (const shop of shops || []) {
    const stage = inactivityStage(shop, now)
    if (stage === 'none') continue
    const already: string[] = Array.isArray(shop.features?.inactivity_notices_sent) ? shop.features.inactivity_notices_sent : []
    if (stage === 'warn' && !already.includes('warn')) {
      await pushToOwner(
        shop,
        `⏰ ร้านของคุณไม่ได้เข้า DealMee มาหลายวันแล้ว\n\nหากไม่เข้าใช้งานภายใน ${INACTIVITY_PAUSE_DAYS - 23} วัน บอทจะหยุดตอบลูกค้าชั่วคราว (ลูกค้าจะได้รับข้อความว่าแอดมินจะตอบกลับ) แค่เปิดหน้าแดชบอร์ดอีกครั้ง บอทก็จะกลับมาทำงานทันที\n${APP_URL}/dashboard`
      )
      await setFeatureFlag(shop.id, 'inactivity_notices_sent', [...already, 'warn'])
      warned++
    } else if (stage === 'pause' && !botPausedForInactivity(shop)) {
      // Pause first, notify second: a LINE failure must not leave a shop answering for free forever
      await setFeatureFlags(shop.id, {
        bot_paused_inactive: true,
        inactivity_notices_sent: [...already.filter((k) => k !== 'pause'), 'warn', 'pause'],
      })
      await pushToOwner(
        shop,
        `⏸️ บอท DealMee ของร้านหยุดตอบลูกค้าชั่วคราว เพราะไม่มีการเข้าใช้งานมา ${INACTIVITY_PAUSE_DAYS} วัน\n\nลูกค้าที่ทักมาจะได้รับข้อความว่าแอดมินจะตอบกลับ กรุณาตอบใน Inbox เปิดหน้าแดชบอร์ดอีกครั้ง บอทจะกลับมาทำงานทันที:\n${APP_URL}/dashboard`
      )
      paused++
    }
  }
  return { checked: shops?.length || 0, warned, paused }
}

/**
 * Called on dashboard loads: stamps the owner's visit (at most every 12 hours) and lifts an
 * inactivity pause so the bot answers again straight away. Never throws.
 */
export async function recordOwnerVisit(shop: Shop | null | undefined, now = new Date()): Promise<void> {
  try {
    if (!shop?.id) return
    const last = shop.owner_last_seen_at ? new Date(shop.owner_last_seen_at).getTime() : 0
    const paused = botPausedForInactivity(shop)
    if (!paused && now.getTime() - last < 12 * 3600 * 1000) return

    const admin = createAdminClient()
    const patch: Record<string, unknown> = { owner_last_seen_at: now.toISOString() }
    if (paused || Array.isArray(shop.features?.inactivity_notices_sent)) {
      // Re-read so a settings save made in between isn't overwritten with a stale copy
      const { data } = await admin.from('shops').select('features').eq('id', shop.id).single()
      const { bot_paused_inactive: _p, inactivity_notices_sent: _n, ...rest } = (data?.features as Record<string, any>) || {}
      patch.features = rest
    }
    await admin.from('shops').update(patch).eq('id', shop.id)
  } catch (err) {
    console.error('[OwnerAlerts] recordOwnerVisit failed:', err)
  }
}
