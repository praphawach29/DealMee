/**
 * Call-center Phase 1 — chat support intelligence (docs/CALL_CENTER_MASTER_PLAN.md §1).
 *
 * 1.1 Emotion & Frustration Detection: three levels, judged from the message and the
 *     customer's recent turns, zero extra model calls (unlike upsetSignal.ts, which is
 *     a binary TypeSafe check used for alerting/model routing — this module shapes the
 *     reply itself and decides when a human must take over).
 * 1.2 Multi-turn troubleshooting: support-issue turns get a one-question-at-a-time rule.
 * 1.3 Smart handover summary: a 4-line case summary the admin reads instead of the
 *     whole thread, delivered through request_human_agent's admin LINE alert.
 *
 * Rule-based on purpose: frustration is common, cheap to spot in Thai, and must never
 * depend on a paid API call succeeding before the bot can de-escalate.
 *
 * Dependency-free so tests/ can import it directly (see tests/callCenterSupport.test.ts).
 */

export type FrustrationLevel = 0 | 1 | 2 | 3

export interface FrustrationResult {
  level: FrustrationLevel
  /** Thai/English signal names that fired, for logs and the admin summary */
  signals: string[]
  /** The turn complains about an order, delivery or a broken product/service */
  supportIssue: boolean
}

// ─── 1.1 Signal dictionaries (Thai-first, English second) ────────────────────

/** Level 3: raw anger — profanity, threats, accusations of fraud, demands to escalate now */
const RAGE_TH = [
  /โกง/u, /หลอกลวง/u, /ไอ้(เวร|สัส|บ้า|เหี้ย|ห่า|ช้าง|เย็ด)/u, /ผี(เสื้อ)?เสื้อ?อะไรวะ/u,
  /แจ้งความ/u, /ฟ้อง(ร้อง)?/u, /ด่าทุกแรง/u, /เกลียด(มาก|ร้าน|นี้|มากๆ)/u,
  /(เงิน|ตัง).{0,6}(คืน).{0,4}(ทันที|เดี๋ยวนี้|เลยตอนนี้)/u, /ยกเลิกไปเลย.*ไม่ซื้อแล้ว/u,
  /ผู้จัดการ|หัวหน้า|เจ้าของร้าน.*เดี๋ยวนี้|ติดต่อผู้(ใหญ่|จัดการ)/u,
]
const RAGE_EN = [
  /\b(scam|fraud|cheat|liar|thief)\b/i, /\b(lawyer|police|report you)\b/i,
  /\bf+u+c+k+/i, /\bsh[i*]t\b/i, /\bstupid bot\b/i, /\bmanager,? now\b/i,
  /\brefund.{0,10}(right now|immediately|now!)/i,
]

/** Level 2: blame, complaints about broken/faulty/late things, asking for money back */
const COMPLAINT_TH = [
  /พัง/u, /ใช้ไม่ได้/u, /ไม่ทำงาน/u, /ตาม(ของ|สินค้า|ออเดอร์)/u, /ยังไม่ได้(รับ|ของ)/u,
  /ของ(ไม่มา|หาย|ผิด|เสีย|ชำรุด|เสียหาย|ยังไม่(มา|ได้))/u, /สั่งไปทำไม/u, /เสีย(เงิน|ตัง).{0,8}(เปล่า|ฟรี)?/u,
  /คืน(เงิน|ตัง)/u, /งง(มาก|มากๆ|สุดๆ)?/u, /หลอก(ลวง)?/u, /ช้า(มาก|จัง|มากๆ)/u,
  /เบื่อ(ร้าน|บอท|นี่)/u, /งี่เง่า/u, /แย่(มาก|จัง|มากๆ)/u,
  /เลิกใช้|เลิกซื้อ|ไม่กลับมาซื้ออีก/u,
]
const COMPLAINT_EN = [
  /\b(broken|doesn'?t work|not working|defective|damaged)\b/i,
  /\bwhere.?s my (order|package|stuff)\b/i, /\b(still )?(haven'?t|have not) received\b/i,
  /\bwrong (item|order|product)\b/i, /\brefund\b/i, /\bterrible|awful|worst\b/i,
  /\bwhy (is|haven'?t).{0,15}(still|not)?\b/i, /\bso slow\b/i, /\bnever again\b/i,
]

/** Level 1: impatience — repeated asks, chasing, "hello????" */
const IMPATIENCE_TH = [
  /ทำไมยังไม่(ตอบ|เห็น|ช่วย)/u, /ห่าอะไร/u, /\?\?\?/u, /ตอบ(ดิ|สิ|มา)/u,
  /เฮ้(ย)?/u, /ยังไง(อะ|อ่ะ|แล้ว)/u, /แล้วไงต่อ/u, /ที่สอบถาม(ไป|มา)/u,
]
const IMPATIENCE_EN = [
  /anyone (there|home)\??/i, /hello\?\?\??/i, /\?\?\?/, /still (waiting|here)\b/i,
  /so\?/i, /can you answer/i,
]

/** A support/delivery/technical problem is being discussed at all */
const SUPPORT_ISSUE_TH = [
  /พัง|ใช้ไม่ได้|ตามของ|ยังไม่ได้รับ|ของ(หาย|ผิด|เสีย|ชำรุด)|ติดตั้ง|สมัคร|เข้าไม่ได้|ล็อกอิน|เข้าสู่ระบบไม่ได้|จ่ายเงินไม่(ได้|ผ่าน)|ชำระเงินไม่(ได้|ผ่าน)/u,
]
const SUPPORT_ISSUE_EN = [
  /\b(broken|error|bug|can'?t (log ?in|pay|access|use)|payment failed|order (late|lost|missing|wrong))\b/i,
]

function hits(text: string, patterns: RegExp[]): RegExp[] {
  return patterns.filter((p) => p.test(text))
}

function normalize(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

function levelOfMessage(text: string): { level: FrustrationLevel; signals: string[] } {
  const signals: string[] = []
  const rageHits = hits(text, RAGE_TH).length + hits(text, RAGE_EN).length
  const complaintHits = hits(text, COMPLAINT_TH).length + hits(text, COMPLAINT_EN).length
  const impatienceHits = hits(text, IMPATIENCE_TH).length + hits(text, IMPATIENCE_EN).length

  if (rageHits > 0) {
    signals.push('rage_word')
    return { level: 3, signals }
  }
  if (complaintHits > 0) {
    signals.push('complaint_word')
    return { level: 2, signals }
  }
  if (impatienceHits > 0) {
    signals.push('impatience_word')
    return { level: 1, signals }
  }
  return { level: 0, signals }
}
/**
 * True when the customer already asked essentially the same thing before (Level-1 repeat ask).
 * `recentCustomerMessages` are the turns before `message`, which may or may not repeat its text.
 */
function repeatedAsk(message: string, recentCustomerMessages: string[]): boolean {
  const normalized = normalize(message).toLocaleLowerCase('th-TH')
  if (normalized.length < 4) return false
  const isShortQuestion = normalized.length <= 60
  return recentCustomerMessages.some((earlier) => {
    const e = normalize(earlier).toLocaleLowerCase('th-TH')
    if (e === normalized && normalized.length >= 6) return true
    return isShortQuestion && e.includes(normalized)
  })
}

export function detectFrustration(input: {
  message: string
  /** Earlier customer turns in this conversation, oldest first, excluding `message` */
  recentCustomerMessages?: string[]
}): FrustrationResult {
  const message = String(input.message || '')
  const recent = (input.recentCustomerMessages || []).filter(Boolean)
  const current = levelOfMessage(message)

  const supportIssue =
    hits(message, SUPPORT_ISSUE_TH).length + hits(message, SUPPORT_ISSUE_EN).length > 0 ||
    recent.some((m) => hits(m, SUPPORT_ISSUE_TH).length + hits(m, SUPPORT_ISSUE_EN).length > 0)

  const levels: FrustrationLevel[] = recent.map((m) => levelOfMessage(m).level)
  const signals = [...current.signals]

  let level: FrustrationLevel = current.level

  // Asking the same unanswered thing again is itself frustration, even politely worded.
  if (level < 1 && repeatedAsk(message, recent)) {
    level = 1
    signals.push('repeated_ask')
  }

  // History escalates: complaints on multiple turns or one complaint followed by
  // silence-chasing pushes one level up; any rage in history pins Level 3.
  if (levels.includes(3)) level = 3
  const complaintTurns = levels.filter((l) => l >= 2).length
  // A chase on top of earlier complaints, or complaints on several turns, escalates.
  if (level < 2 && (complaintTurns >= 2 || (complaintTurns >= 1 && level >= 1))) {
    level = 2
    signals.push('escalating_thread')
  }
  if (level < 1 && levels.filter((l) => l >= 1).length >= 2 && current.level >= 1) {
    level = 2
    signals.push('escalating_thread')
  }
  if (level >= 2) signals.push('support_issue')

  return { level, signals, supportIssue: supportIssue || level >= 2 }
}

// ─── 1.1 → prompt context per level ────────────────────────────────────────────

const FRUSTRATION_PROMPTS: Record<FrustrationLevel, string> = {
  0: '',
  1: `[ระบบตรวจพบ: ลูกค้าเริ่มหงุดหงิด ถามซ้ำ/เร่งคำตอบ]
กติกาตอบเทิร์นนี้: ตอบกระชับ ตรงประเด็นที่ถาม ไม่เกิน 3 ประโยค ห้ามถามข้อมูลที่ลูกค้าเคยให้แล้วในแชทนี้ซ้ำ ห้ามเสนอขายสินค้าอื่นในเทิร์นนี้ ปิดท้ายด้วยสิ่งที่จะทำให้ทันที`,
  2: `[ระบบตรวจพบ: ลูกค้าตำหนิ/มีปัญหากับร้าน — ใช้หลัก Empathy First เสมอ]
กติกาตอบเทิร์นนี้:
1. ประโยคแรกต้องรับทราบปัญหาและขอโทษที่เกิดความไม่สะดวกก่อนเสมอ ห้ามเริ่มด้วยคำถาม ห้ามเริ่มด้วยคำตอบแช่นอกเรื่อง
2. ยืนยันว่าเข้าใจปัญหาถูกแล้วใน 1 ประโยค
3. ถ้าต้องข้อมูลเพิ่มเพื่อแก้ปัญหา ถามเจาะจงทีละ 1 คำถามเท่านั้น
4. ห้ามเสนอขาย ห้ามส่วนลดเพื่อกลบปัญหา ห้ามโยนลิงก์คู่มือยาว
5. ถ้าปัญหาเกินที่บอทแก้ได้ ให้เรียก request_human_agent พร้อมเหตุผลสรุปปัญหาของลูกค้า แล้วบอกลูกค้าว่าแอดมินจะติดต่อกลับโดยเร็ว`,
  3: `[ระบบตรวจพบ: ลูกค้าโกรธจัด — ต้องส่งต่อคนทันที]
กติกาตอบเทิร์นนี้ (ทำตามลำดับ ห้ามข้าม):
1. ขอโทษสั้น ๆ ประโยคเดียว รับผิดต่อปัญหา ห้ามโต้เถียงหรือแก้ตัว
2. ถ้ายังไม่มีเบอร์โทรของลูกค้าในแชท ขอเบอร์โทรเพื่อให้แอดมินโทรกลับ
3. สรุปปัญหาของลูกค้าให้ฟังสั้น ๆ 1-2 ประโยค แสดงว่าเข้าใจ
4. เรียก request_human_agent ทันทีในตอบกลับนี้ โดยใส่ case_summary เป็นสรุปเคส 4 บรรทัด และ urgency = "urgent" ห้ามพยายามแก้ปัญหาต่อเอง ห้ามถามคำถามวินิจฉัยเพิ่ม ห้ามขายของ`,
}

export function frustrationPromptContext(level: FrustrationLevel): string {
  return FRUSTRATION_PROMPTS[level] || ''
}

// ─── 1.2 Multi-turn troubleshooting rules ────────────────────────────────────

export const TROUBLESHOOTING_PROMPT = `[ระบบ: โหมดแก้ปัญหาเชิงเทคนิค/ออเดอร์]
เมื่อวินิจฉัยปัญหาให้ลูกค้า ให้ถามเจาะจงทีละ 1 คำถามเท่านั้น จากสิ่งที่สำคัญที่สุดต่อการวินิจฉัยก่อน (เช่น ขั้นตอนที่ค้างอยู่ ข้อความ error ที่เห็น เลขออเดอร์) ห้ามส่งขั้นตอนยาวหรือหลายคำถามในข้อความเดียว ถ้าเสนอทางแก้ ให้เสนอทางเดียวที่น่าจะได้ผลที่สุดก่อน แล้วถามผลลัพธ์กลับ สูงสุด 2-3 รอบ ถ้ายังไม่ได้ ให้เรียก request_human_agent`

export function troubleshootingPromptContext(supportIssue: boolean, level: FrustrationLevel): string {
  if (level >= 3) return '' // Level 3 stops diagnosing and hands over
  return supportIssue ? TROUBLESHOOTING_PROMPT : ''
}

// ─── 1.3 Smart handover summary ───────────────────────────────────────────────

export const FRUSTRATION_LABELS: Record<FrustrationLevel, string> = {
  0: 'ปกติ',
  1: 'เริ่มหงุดหงิด',
  2: 'ไม่พอใจ/ตำหนิ',
  3: 'โกรธจัด ⚠️',
}

/**
 * The 4-line case summary an admin reads instead of the whole thread:
 * problem → what happened so far → customer mood → contact/next step.
 */
export function buildHandoverSummary(input: {
  level: FrustrationLevel
  message: string
  recentCustomerMessages?: string[]
  customerName?: string | null
  phone?: string | null
}): string {
  const message = normalize(input.message).slice(0, 160)
  const earlier = (input.recentCustomerMessages || []).filter(Boolean).map(normalize)
  const before = earlier.slice(-4).join(' / ').slice(0, 180)
  const mood = FRUSTRATION_LABELS[input.level]
  const contact = [input.customerName, input.phone].filter(Boolean).join(' · ') || 'ยังไม่มีเบอร์โทร — ขอเบอร์จากลูกค้า'

  return [
    `ปัญหา: ${message}`,
    `เกิดอะไรขึ้นก่อนหน้า: ${before || 'ลูกค้าเพิ่งเริ่มเรื่องนี้'}`,
    `อารมณ์ลูกค้า: ${mood}`,
    `ติดต่อลูกค้า: ${contact}`,
  ].join('\n')
}
