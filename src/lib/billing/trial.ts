/**
 * Free-trial rules (decided 2026-10-18):
 * - 14 days with every Pro feature (auto orders, QR, slip checks, quotations,
 *   discounts) and up to 300 AI messages.
 * - When it ends the shop falls back to the Free plan: data is kept and the bot
 *   still answers questions, but sales automation is locked until the shop
 *   upgrades. Customers are never shown "trial expired"; orders are handed to
 *   the shop's admin instead.
 */

export const TRIAL_DAYS = 14
export const TRIAL_MESSAGE_LIMIT = 300
export const TRIAL_SLIP_LIMIT = 50
/** AI messages per month on the Free plan (2026-12-11: cut from 100). Fallback when `plans` has no free row. */
export const FREE_MESSAGE_LIMIT = 50
/** Free shops whose owner hasn't opened the dashboard: warn the owner after this many days... */
export const INACTIVITY_WARN_DAYS = 23
/** ...and stop the bot (customers get the holding reply) after this many. */
export const INACTIVITY_PAUSE_DAYS = 30
/** Days a paid plan keeps working after plan_expires_at, so a late top-up doesn't interrupt sales */
export const PLAN_GRACE_DAYS = 3

type ShopPlanFields = {
  plan?: string | null
  plan_key?: string | null
  trial_expires_at?: string | null
  plan_expires_at?: string | null
}

function isTrialShop(shop: ShopPlanFields | null | undefined): boolean {
  if (!shop) return false
  return (shop.plan || '').toLowerCase() === 'trial' || (shop.plan_key || '').toLowerCase() === 'trial'
}

export function trialStatus(shop: ShopPlanFields | null | undefined, now = new Date()) {
  if (!isTrialShop(shop)) return { isTrial: false, expired: false, daysLeft: 0, endsAt: null as Date | null }
  const endsAt = shop?.trial_expires_at ? new Date(shop.trial_expires_at) : null
  const expired = endsAt ? now >= endsAt : false
  const daysLeft = endsAt && !expired ? Math.max(1, Math.ceil((endsAt.getTime() - now.getTime()) / 86_400_000)) : 0
  return { isTrial: true, expired, daysLeft, endsAt }
}

/** True once a paid plan is past its end date and the grace period. No end date means it doesn't expire. */
export function planLapsed(shop: ShopPlanFields | null | undefined, now = new Date()): boolean {
  if (!shop?.plan_expires_at) return false
  return now.getTime() >= new Date(shop.plan_expires_at).getTime() + PLAN_GRACE_DAYS * 86_400_000
}

/**
 * Plan key the shop is entitled to right now: 'trial' while it runs, and 'free'
 * once the trial has ended or a paid plan has lapsed (past its end date and grace period).
 */
export function effectivePlanKey(shop: ShopPlanFields | null | undefined, now = new Date()): string {
  const trial = trialStatus(shop, now)
  if (trial.isTrial) return trial.expired ? 'free' : 'trial'
  if (planLapsed(shop, now)) return 'free'
  return (shop?.plan_key || shop?.plan || 'free').toLowerCase()
}

/** Auto orders, QR, slip verification, quotations and discounts are paid / trial features. */
export function salesAutomationEnabled(shop: ShopPlanFields | null | undefined): boolean {
  return effectivePlanKey(shop) !== 'free'
}

/** Tools hidden from the model when sales automation is locked. */
export const SALES_AUTOMATION_TOOLS = new Set<string>([
  'take_order', 'send_payment_qr', 'accept_quotation', 'apply_custom_discount',
  'create_quotation', 'create_official_letter',
])

export const SALES_LOCKED_PROMPT = `

[ระบบขายอัตโนมัติของร้านยังไม่เปิดใช้งาน]
ตอนนี้คุณยังสร้างออเดอร์ ส่ง QR ออกใบเสนอราคา หรือให้ส่วนลดเองไม่ได้ เมื่อลูกค้าต้องการสั่งซื้อหรือชำระเงิน ให้สรุปสินค้า จำนวน ชื่อ เบอร์โทร และที่อยู่ที่ลูกค้าแจ้ง แล้วเรียก request_human_agent เพื่อให้แอดมินดูแลการสั่งซื้อต่อ โดยบอกลูกค้าอย่างสุภาพว่าแอดมินจะติดต่อกลับเพื่อยืนยันออเดอร์ ห้ามพูดถึงแพ็กเกจหรือการหมดอายุกับลูกค้า`

type InactivityFields = ShopPlanFields & {
  owner_last_seen_at?: string | null
  features?: Record<string, any> | null
}

export type InactivityStage = 'none' | 'warn' | 'pause'

/**
 * Where an idle Free shop stands. The clock starts at the owner's last dashboard visit, or at the
 * end of the trial if that is later, so a shop is never paused sooner than 30 days after its
 * trial. Paid plans and running trials are never idle. A shop with no recorded visit counts as active.
 */
export function inactivityStage(shop: InactivityFields | null | undefined, now = new Date()): InactivityStage {
  if (!shop || effectivePlanKey(shop, now) !== 'free') return 'none'
  const seen = shop.owner_last_seen_at ? new Date(shop.owner_last_seen_at).getTime() : NaN
  if (!Number.isFinite(seen)) return 'none'
  const trialEnd = shop.trial_expires_at ? new Date(shop.trial_expires_at).getTime() : 0
  const idleDays = (now.getTime() - Math.max(seen, trialEnd)) / 86_400_000
  if (idleDays >= INACTIVITY_PAUSE_DAYS) return 'pause'
  if (idleDays >= INACTIVITY_WARN_DAYS) return 'warn'
  return 'none'
}

/** The cron set features.bot_paused_inactive; the bot answers customers with the holding reply while it stays set. */
export function botPausedForInactivity(shop: InactivityFields | null | undefined): boolean {
  return shop?.features?.bot_paused_inactive === true
}

/**
 * When the quota lookup itself fails: a Free shop is treated as over quota (the customer gets the
 * holding reply, the cost stays capped); trials, paid plans and BYOK keep answering, since a
 * bug on our side shouldn't cut off a shop that pays.
 */
export function quotaCheckFailsClosed(shop: ShopPlanFields | null | undefined): boolean {
  return effectivePlanKey(shop) === 'free'
}
