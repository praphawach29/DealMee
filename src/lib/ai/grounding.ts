/**
 * Checks a drafted customer reply before it is sent.
 *
 * Shop facts (price, stock, policy, shipping, specs, promotions, hours,
 * payment details) must be supported by retrieved chunks, the catalog, or a
 * tool result from this turn. Small talk is returned unchanged. The check is
 * local string matching: no extra model call.
 *
 * The model may end a factual reply with an internal citation line
 * `[[cite:chunk:<uuid>,tool:<name>]]`. That line is removed before the
 * customer sees the text.
 */

import type { CatalogFact } from './catalogSnapshot'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
/**
 * Citation markers, removed before the customer sees the reply. The prompt asks for
 * [[cite:chunk:<id>]], but 5 Dec 2026 gemini-3.5-flash-lite wrote "[cite: <id>]" and it
 * reached a customer, so single brackets, full-width brackets and a bare id count too.
 */
const CITE_RE = /(?:\[\[?|【)\s*cite\s*:([^\]】]*)(?:\]\]?|】)/gi
const CHUNK_BLOCK_RE = /\[chunk_id:\s*([0-9a-f-]{36})\s*\|[^\]]*\]\n?([\s\S]*?)(?=\n\[chunk_id:|$)/gi

/**
 * Opening-hours claims. They are checked against the business hours and the shop's
 * own knowledge only: on 3 Dec 2026 JackShop's bot invented "เปิดให้บริการ...ตลอด
 * 24 ชั่วโมง", and it passed because a water bottle "เก็บความเย็นได้ 24 ชั่วโมง".
 */
const HOURS_CUE = /เปิดให้บริการ|เปิดบริการ|ปิดให้บริการ|เปิดร้าน|ปิดร้าน|ร้านเปิด|ร้านปิด|เปิดทำการ|เวลาทำการ|เวลาเปิด|เปิดทุก|ปิดทุก|เปิด\s*24|ตลอด\s*24\s*(?:ชั่วโมง|ชม)|24\s*\/\s*7|business hours|open\s*24/i

const FACT_CUE = /เปิดให้บริการ|เปิดบริการ|ปิดให้บริการ|เปิดร้าน|ร้านเปิด|เปิด\s*24|ตลอด\s*24\s*(?:ชั่วโมง|ชม)|24\s*\/\s*7|ราคา|บาท|฿|baht|\bprice\b|สต็อก|สต๊อก|คงเหลือ|เหลือ\s*\d|ของหมด|สินค้าหมด|พร้อมส่ง|in stock|out of stock|จัดส่ง|ค่าส่ง|ส่งฟรี|ค่าจัดส่ง|shipping|delivery|นโยบาย|รับประกัน|คืนสินค้า|เปลี่ยนสินค้า|warranty|refund|เปิดทำการ|เวลาทำการ|เปิดทุก|ปิดทุก|เวลาเปิด|business hours|\d{1,2}[:.]\d{2}|พร้อมเพย์|promptpay|เลขบัญชี|ธนาคาร|เก็บเงินปลายทาง|เก็บปลายทาง|\bcod\b|โปรโมชั่น|ส่วนลด|แถม|discount|ของแท้|ไซส์|สเปก|รหัสสินค้า|\bsku\b|จองเรียบร้อย|รับออเดอร์แล้ว|เลขที่ออเดอร์|เลขที่จอง/i

const OPEN_QUESTION = /[?？]\s*$|(ไหม|มั้ย|หรือยัง|เท่าไหร่|กี่โมง|ดีคะ|ดีครับ)\s*$/
const CONCRETE = /ส่งฟรี|จัดส่งฟรี|ฟรีค่าส่ง|รับประกัน|เก็บเงินปลายทาง|เก็บปลายทาง|ของแท้|ของหมด|สินค้าหมด|เปิดทุก|พร้อมเพย์|promptpay|฿\s*[\d๐-๙]|\d[\d,.]*\s*(?:บาท|฿|%|ปี|เดือน|วัน|ชั่วโมง|ชม|ชิ้น)|\d{1,2}[:.]\d{2}|จองเรียบร้อย|รับออเดอร์แล้ว|เลขที่ออเดอร์|เลขที่จอง/i

const UNKNOWN_REPLY = /ไม่ทราบ|ไม่มีข้อมูล|ไม่พบข้อมูล|ให้แอดมิน|แอดมินช่วย|ไม่แน่ใจ|i don't have|don't know|not sure/i

/**
 * Questions that are not about the shop at all ("วันนี้อากาศดีไหม", "ดูดวงให้หน่อย").
 * They used to fall under "no information, hand off", so a customer making
 * conversation got "เรื่องนี้ยังไม่มีในข้อมูลของร้าน" and an admin alert. The model
 * answers them from general knowledge instead and brings the chat back to the shop.
 * Shop facts are still never guessed: this covers only things the shop's data
 * could not hold anyway.
 */
export const OFF_TOPIC_RULES = `[คำถามนอกเรื่องร้าน — ตอบได้ แล้ววกกลับ]
ถ้าลูกค้าคุยเล่นหรือถามเรื่องทั่วไปที่ไม่เกี่ยวกับร้าน เช่น อากาศ ทักทายถามสารทุกข์ อาหาร ความรู้ทั่วไป ดูดวง กีฬา
- ตอบคำถามนั้นก่อนเสมอ 1-2 ประโยค อย่างเป็นมิตรและเป็นธรรมชาติ ห้ามเมินคำถาม ห้ามตอบว่าไม่มีข้อมูลของร้าน
- เรื่องนี้ไม่ต้องเรียก search_knowledge_base และห้ามเรียก request_human_agent
- คุณไม่มีข้อมูลสด (อากาศวันนี้ ข่าว ผลบอล ราคาหุ้น ทองคำ) ห้ามแต่งตัวเลข อุณหภูมิ หรือเหตุการณ์ ให้ตอบแบบชวนคุย อวยพร หรือแนะนำทั่วไปแทน เช่น "ช่วงนี้อากาศร้อน ดื่มน้ำเยอะๆ นะคะ"
- ดูดวง: ตอบสนุกๆ เชิงให้กำลังใจได้ โดยไม่ทำนายเรื่องจริงจัง
- สุขภาพ กฎหมาย การลงทุน: ให้ข้อมูลทั่วไปสั้นๆ และแนะนำให้ปรึกษาผู้เชี่ยวชาญ การเมืองและศาสนา: ไม่แสดงความเห็น ตอบสุภาพสั้นๆ
- จากนั้นวกกลับเข้าเรื่องร้านในประโยคสุดท้าย ด้วยคำถามหรือข้อเสนอ 1 ข้อที่เกี่ยวกับสิ่งที่ร้านช่วยได้ ให้ต่อเนื่องจากสิ่งที่ลูกค้าพูด ไม่ใช่โฆษณายัดเยียด
- ทั้งข้อความไม่เกิน 3-4 บรรทัด และห้ามสอดแทรกราคา โปร หรือข้อเท็จจริงของร้านที่ไม่มีในข้อมูล`

export const GROUNDING_RULES = `[ข้อเท็จจริงของร้าน — ห้ามเดา]
ราคา สต็อก สเปก โปรโมชั่น นโยบาย การจัดส่ง เวลาทำการ และช่องทางชำระเงิน ต้องมาจากข้อความในพรอมต์นี้ หรือจากผลเครื่องมือในเทิร์นนี้เท่านั้น
- ราคาและจำนวนสินค้า: ใช้ตัวเลขจาก [แคตตาล็อกสินค้าของร้าน] หรือผล search_products / check_stock ห้ามจำราคาเอง
- นโยบาย วิธีส่ง โปรที่ไม่อยู่ในแคตตาล็อก สเปกที่แคตตาล็อกไม่มี และเวลาที่ไม่มีใน [เวลาทำการของร้าน]: เรียก search_knowledge_base ก่อนตอบ
- ห้ามสัญญาว่าส่งฟรี รับประกัน ของแท้ ลดราคา หรือตัดรอบเวลา ถ้าข้อมูลร้านไม่ได้เขียนไว้
- การบอกว่ารับหรือไม่รับเก็บเงินปลายทางต้องตรงกับสวิตช์ COD ของร้านทั้งสองทาง ห้ามสรุปจากคำว่าเก็บปลายทางที่อยู่ในประโยคปฏิเสธ
- การบอกว่าสินค้าหมดต้องมีผลเช็คสต็อกหรือแคตตาล็อกที่ระบุว่าหมดหรือเหลือ 0 ห้ามเดาจากความจำ
- ถ้าลูกค้าบอกเวลาที่จะสั่งหรือโอน ให้เทียบกับเวลาตัดรอบของร้าน: ก่อนเวลาตัดรอบส่งรอบนั้น หลังเวลาตัดรอบส่งรอบถัดไป ตอบโดยอ้างเวลาตัดรอบ เช่น "สั่งก่อนบ่ายสองโมงส่งวันนี้ค่ะ"
- ถ้าลูกค้าขอเวลาที่ไม่อยู่ในรอบว่าง ให้บอกว่ารอบนั้นยังไม่มี แล้วเสนอเฉพาะรอบที่ผลเครื่องมือระบุว่าว่าง ห้ามส่งต่อแอดมินเพียงเพราะเอ่ยเวลาที่ไม่มี
- ทักทาย ถามความต้องการ ขอชื่อ เบอร์ ที่อยู่ และชวนเลือกสินค้าได้ตามปกติ โดยไม่ต้องอ้างแหล่งข้อมูล
- ถ้าเป็นคำถามเกี่ยวกับร้าน (สินค้า บริการ ราคา นโยบาย การใช้งาน) แต่ไม่มีข้อมูล ให้บอกอย่างสุภาพว่าจะให้แอดมินช่วยตรวจ แล้วเรียก request_human_agent ห้ามแต่งคำตอบ
- ถ้ามีข้อมูลที่ช่วยได้บางส่วน (เช่น ไม่มีฟีเจอร์ตรงตัว แต่มีฟีเจอร์ใกล้เคียงที่ใช้แทนได้) ให้ตอบส่วนนั้นก่อน โดยบอกชัดว่าอะไรทำได้ อะไรไม่ได้ ห้ามเติมความสามารถที่ข้อมูลไม่ได้เขียนไว้
- เมื่อตอบข้อเท็จจริง ให้ปิดท้ายหนึ่งบรรทัดภายในรูปแบบ [[cite:chunk:<chunk_id>,tool:<ชื่อเครื่องมือ>]] ใส่เฉพาะ chunk_id หรือเครื่องมือที่มีจริงในเทิร์นนี้ ลูกค้าจะไม่เห็นบรรทัดนี้

${OFF_TOPIC_RULES}`

export const GROUNDING_HANDOFF = {
  th: 'เรื่องนี้ยังไม่มีในข้อมูลของร้านค่ะ เดี๋ยวส่งให้แอดมินช่วยตรวจสอบ แล้วจะติดต่อกลับนะคะ',
  en: "I don't have that in the shop's information. I'll ask the team to check and get back to you.",
} as const

export interface EvidenceChunk {
  id: string
  content: string
}

export interface GroundingInput {
  draft: string
  customerMessage: string
  language: 'th' | 'en'
  chunks: EvidenceChunk[]
  evidenceTexts: string[]
  /** search_knowledge_base returned nothing for this turn. */
  knowledgeMiss?: boolean
  /**
   * Shop COD switch. Offers are grounded only when this is true, denials only
   * when it is false. Omit it and any COD claim is unsupported.
   */
  codEnabled?: boolean | null
  /**
   * Catalog items with their unit price. A total in the reply is supported when it
   * is these prices times a quantity in the reply or the customer's message,
   * optionally plus a shipping fee from the shop's text.
   */
  catalog?: Pick<CatalogFact, 'name' | 'price'>[]
  /**
   * The customer's earlier messages in this chat. Only the quantities in them count toward a
   * total: "เสื้อ 2 ตัว ... ทั้งหมดกี่บาท" then "โอเค เอาเลย" still means 2.
   */
  recentCustomerText?: string
  /**
   * Business hours and the shop's own knowledge. Opening-hours claims are checked
   * against this only, never against product text. Omit it to use all evidence.
   */
  hoursEvidence?: string[]
}

export type GroundingReason = 'small_talk' | 'grounded' | 'unsupported_shop_fact' | 'invented_citation' | 'unanswered'

export interface GroundingVerdict {
  text: string
  skipped: boolean
  grounded: boolean
  shouldHandoff: boolean
  shouldLog: boolean
  reason: GroundingReason
  question: string
  /** The draft sentences that had no support, when the reply was replaced. */
  unsupported?: string[]
  /** Factual sentences the check accepted. */
  supported?: string[]
}

export interface GapExisting {
  id: string
  status: 'open' | 'dismissed'
  ask_count: number
}

export type GapPlan =
  | { action: 'insert' }
  | { action: 'increment'; id: string; askCount: number }

export function assertGapShop(shopId: string): string {
  const id = (shopId || '').trim()
  if (!UUID_RE.test(id)) throw new Error('shop id is required to log a knowledge gap')
  return id
}

export function questionKey(question: string): string {
  return question.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 200)
}

export function planGapWrite(existing: GapExisting | null): GapPlan {
  if (!existing) return { action: 'insert' }
  return { action: 'increment', id: existing.id, askCount: Math.max(0, existing.ask_count || 0) + 1 }
}

export function gapInsert(shopId: string, question: string, reason: GroundingReason) {
  return {
    shop_id: assertGapShop(shopId),
    question: question.trim().slice(0, 500),
    question_key: questionKey(question),
    reason,
    status: 'open' as const,
    ask_count: 1,
  }
}

export function chunksFromRetrievedText(text: string): EvidenceChunk[] {
  const chunks: EvidenceChunk[] = []
  for (const match of text.matchAll(CHUNK_BLOCK_RE)) {
    const id = match[1]
    const content = (match[2] || '').trim()
    if (id && content) chunks.push({ id, content })
  }
  return chunks
}

export function checkGrounding(input: GroundingInput): GroundingVerdict {
  const question = (input.customerMessage || '').trim().slice(0, 500)
  const { visible, citedChunkIds } = stripCitations(input.draft || '')
  const allowed = new Set(input.chunks.map((chunk) => chunk.id))
  const invented = citedChunkIds.some((id) => !allowed.has(id))
  const evidence = withSpokenTimes(normalize([
    ...input.evidenceTexts,
    ...input.chunks.map((chunk) => chunk.content),
  ].join('\n')))
  const sentences = splitSentences(visible)
  const factSentences = sentences.filter(isShopFactSentence)
  const base = {
    question,
    text: visible,
  }

  if (factSentences.length === 0) {
    const unanswered = Boolean(input.knowledgeMiss) && UNKNOWN_REPLY.test(visible) && !isOffTopicQuestion(question)
    return {
      ...base,
      skipped: !unanswered,
      grounded: true,
      shouldHandoff: unanswered,
      shouldLog: unanswered,
      reason: unanswered ? 'unanswered' : 'small_talk',
    }
  }

  const asked = normalize(input.customerMessage || '')
  const context: SentenceContext = {
    evidence,
    hoursEvidence: input.hoursEvidence ? withSpokenTimes(normalize(input.hoursEvidence.join('\n'))) : evidence,
    codEnabled: input.codEnabled,
    asked,
    totals: catalogTotals(normalize(visible), `${asked}\n${normalize(input.recentCustomerText || '')}`, input.catalog || [], evidence),
  }
  const unsupported = factSentences.filter((sentence) => !sentenceSupported(sentence, context))
  const supported = factSentences.filter((sentence) => !unsupported.includes(sentence))
  if (unsupported.length === 0) {
    return {
      ...base,
      text: supplementUnavailableSlotReply(visible, evidence, input.language),
      skipped: false,
      grounded: true,
      shouldHandoff: false,
      shouldLog: false,
      reason: 'grounded',
      supported,
    }
  }

  return {
    text: input.language === 'en' ? GROUNDING_HANDOFF.en : GROUNDING_HANDOFF.th,
    question,
    skipped: false,
    grounded: false,
    shouldHandoff: true,
    shouldLog: true,
    reason: invented ? 'invented_citation' : 'unsupported_shop_fact',
    unsupported,
    supported,
  }
}

/**
 * Small talk the shop's data could never answer. Saying "I can't check today's
 * weather" is a fine reply to it, not a knowledge gap for the admin.
 */
// "อากาศ" alone would also match products such as "เครื่องฟอกอากาศ", so only weather phrasings count.
const OFF_TOPIC_CUE = /สภาพอากาศ|อากาศ(?:วันนี้|ดี|ร้อน|หนาว|เย็น|เป็นยังไง|เป็นไง|แย่)|ฝนตก|ฝนจะตก|ร้อนจัง|หนาวจัง|ดูดวง|ดวงวันนี้|ผลบอล|ฟุตบอล|หวย|ข่าววันนี้|กินข้าวยัง|กินอะไรดี|สบายดีไหม|สบายดีมั้ย|weather|horoscope|tell me a joke|เล่ามุก/i

export function isOffTopicQuestion(message: string): boolean {
  return OFF_TOPIC_CUE.test(message || '')
}

function stripCitations(draft: string): { visible: string; citedChunkIds: string[] } {
  const citedChunkIds: string[] = []
  const visible = draft
    .replace(CITE_RE, (_all, body: string) => {
      for (const part of String(body).split(',')) {
        const token = part.trim()
        const chunk = /^(?:chunk:\s*)?([0-9a-f-]{36})$/i.exec(token)
        if (chunk) citedChunkIds.push(chunk[1])
      }
      return ''
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { visible, citedChunkIds }
}

/** "13:00 น." is a time, not the end of a sentence: the clause after it still belongs to it. */
function splitSentences(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?？])(?<!\d\s?น\.)\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function isShopFactSentence(sentence: string): boolean {
  if (!FACT_CUE.test(sentence)) return false
  if (OPEN_QUESTION.test(sentence) && !CONCRETE.test(sentence)) return false
  return true
}

/**
 * A corrected reply must not borrow a price from a different catalog item.
 * Use the named item in each claim, or the customer's item when it is unambiguous.
 */
export function catalogPriceClaimsSupported(
  sentences: string[],
  customerMessage: string,
  catalog: Pick<CatalogFact, 'name' | 'price'>[],
): boolean {
  const products = catalog.map(({ name, price }) => ({ name: normalize(name), price }))
  const question = normalize(customerMessage)
  const asked = products.filter(({ name }) => name && question.includes(name))
  return sentences.every((sentence) => {
    const text = normalize(sentence)
    // These amounts come from shipping, booking, promotions or an order tool, not the item price.
    if (/ค่าส่ง|ค่าจัดส่ง|ยอดรวม|ยอดสุทธิ|ค่ามัดจำ|ส่วนลด|shipping|deposit|discount|\btotal\b/i.test(text)) return true
    const amounts = extractClaims(text).filter(({ unit }) => unit === 'บาท' || unit === '฿' || unit === 'baht')
    if (!amounts.length) return true
    const named = products.filter(({ name }) => name && text.includes(name))
    const applicable = named.length ? named : asked
    if (!applicable.length) return true
    return amounts.every(({ digits }) => applicable.every(({ price }) => price === Number(digits)))
  })
}

/** A changed value in the same statement ties a correction to the rejected fact. */
export function coversRejectedFacts(rejected: string[], verified: string[], alreadyVerified: string[]): boolean {
  const pattern = (sentence: string) => normalize(sentence).replace(/\d+(?:\.\d+)?/g, '#')
  const corrected = new Set(verified.filter((sentence) => !alreadyVerified.includes(sentence)).map(pattern))
  return rejected.every((sentence) => corrected.has(pattern(sentence)))
}

/** Correct only a direct, single-item price statement whose catalog item is unique. */
function directCatalogPrice(sentence: string, catalog: Pick<CatalogFact, 'name' | 'price'>[]) {
  const claim = /^((.+?)\s*(?:ราคาคือ|ราคา|price\s+is)\s*(฿\s*)?)([0-9๐-๙][0-9๐-๙,]*(?:\.[0-9๐-๙]+)?)(\s*(บาท|฿|baht)?\s*(?:นะคะ|นะครับ|ค่ะ|ครับ)?[.!]?)$/i.exec(sentence)
  if (!claim) return null
  const [, prefix, item, symbol, amount, end, unit] = claim
  if (!symbol && !unit) return null
  const itemName = normalize(item)
  const items = catalog.filter(({ name }) => normalize(name) === itemName)
  if (items.length !== 1 || !Number.isFinite(items[0].price) || items[0].price < 0) return null
  return { prefix, amount: Number(normalize(amount)), end, price: items[0].price }
}

export function correctCatalogPriceDraft(
  draft: string,
  rejected: string[],
  catalog: Pick<CatalogFact, 'name' | 'price'>[],
): string | null {
  for (const sentence of rejected) {
    const claim = directCatalogPrice(sentence, catalog)
    if (!claim || claim.amount === claim.price) return null
    const amount = claim.price.toLocaleString('en-US', { maximumFractionDigits: 2 })
    draft = draft.replaceAll(sentence, claim.prefix + amount + claim.end)
  }
  return draft
}

export function verifiedCatalogPriceReply(
  sentences: string[],
  catalog: Pick<CatalogFact, 'name' | 'price'>[],
): string {
  const allDirectPrices = sentences.every((sentence) => {
    const claim = directCatalogPrice(sentence, catalog)
    return claim && claim.amount === claim.price
  })
  return allDirectPrices ? sentences.join('\n') : ''
}

/**
 * A number followed by one of these counts people or things, not money: "11 คน" in
 * "11 คนอยู่แพ็กเกจเล็ก เดือนละ 660 บาท" is the customer's headcount. Without this the price
 * sweep below read it as an 11-baht price and replaced a correct answer with the hand-off.
 */
const COUNT_AFTER = /^\s*(?:คน|ท่าน|ราย|สาขา|ข้อความ|ครั้ง|ที่นั่ง|ห้อง)/
/**
 * The first number of a count range: the 11 in "11–20 คน", "11 - 20 คน", "11 ถึง 20 คน".
 * 28 Nov 2026, CheckMee: "แพ็กเกจเล็ก 11–20 คน คนละ 60 บาท" was handed off as an 11-baht price,
 * because only a number followed directly by คน counted as a headcount. The second number is
 * followed by คน and is handled by COUNT_AFTER; both must still appear in the shop's data or
 * the customer's message.
 */
const COUNT_RANGE_AFTER = /^\s*(?:[-–—~]|ถึง)\s*\d{1,7}\s*(?:คน|ท่าน|ราย|สาขา|ข้อความ|ครั้ง|ที่นั่ง|ห้อง)/

/** The customer's message asks something rather than telling us something. */
const CUSTOMER_ASKS = /[?？]|ไหม|มั้ย|หรือเปล่า|หรือป่าว|ได้ป่าว|หรือยัง|เท่าไหร่|เท่าไร|กี่|ใช่ป่ะ|\b(?:how|what|when|is|are|do|does|can)\b/i

/** Concessions a customer cannot grant themselves by saying them ("ลดให้ 100 บาทได้เลย"). */
const OFFER_CUE = /ส่วนลด|ลดให้|ลดราคา|ลด\s*\d|โปร|แถม|ฟรี|discount|\bfree\b/i

/**
 * What the customer stated in this message, usable as evidence for repeating it
 * back. On 24 Nov 2026 a CheckMee owner answered the bot's own question with
 * "03:10-12:10 และ 10:00-20:00"; the setup advice that used those times was
 * thrown away and the chat handed off, because only shop data counted. A
 * question ("เปิดถึง 20:00 ไหม") is not a statement and supports nothing.
 */
function statedByCustomer(asked: string): string {
  return asked && !CUSTOMER_ASKS.test(asked) ? asked : ''
}

function countSupported(digits: string, evidence: string, asked: string): boolean {
  const re = new RegExp(`(?:^|[^\\d])${escapeRegExp(digits)}(?!\\d)`)
  return re.test(asked) || re.test(evidence)
}

/**
 * Retail units after a number on a price line: "500ml", "2 ชิ้น", "3 ใบ", "24-34 นิ้ว".
 * 3 Dec 2026, JackShop: "กระบอกน้ำสแตนเลส (ขนาด 500ml) ราคา 320 บาท" was handed off as a
 * 500-baht price. Like a headcount, the number must still appear in the shop's data or
 * the customer's message.
 */
const MEASURE_UNITS = '(?:ml|มล|มิลลิลิตร|ลิตร|ซม|cm|เซนติเมตร|เซน|มม|mm|นิ้ว|กรัม|กก|kg|ชิ้น|ตัว|ใบ|ผืน|คู่|อัน|ขวด|กล่อง|ถุง|แพ็ค|แพ็ก|ชุด|เซ็ต|เล่ม|หลอด|กระปุก|ซอง|ด้าม)'
const MEASURE_AFTER = new RegExp(`^\\s*${MEASURE_UNITS}`)
const MEASURE_RANGE_AFTER = new RegExp(`^\\s*(?:[-–—~]|ถึง)\\s*\\d{1,7}\\s*${MEASURE_UNITS}`)
/** A size or model number: "ไซส์ 42", "ไซส์ 36-44" (both ends), "เบอร์ 40", "รุ่น 15". */
const SIZE_BEFORE = /(?:ไซส์|ไซซ์|size|เบอร์|รุ่น)\s*(?:\d{1,3}\s*(?:[-–—~]|ถึง)\s*)?$/
/** Units a customer orders in. "2 ชิ้น" in the reply repeats the customer's quantity. */
const QUANTITY_UNITS = '(?:ชิ้น|ตัว|ใบ|ผืน|คู่|อัน|ขวด|กล่อง|ถุง|แพ็ค|แพ็ก|ชุด|เซ็ต|เล่ม|หลอด|กระปุก|ซอง|ด้าม)'
/** A quantity in a stock statement ("เหลือ 2 ชิ้น") is a shop fact, not the customer's order. */
const STOCK_CUE = /เหลือ|คงเหลือ|สต็อก|สต๊อก|มีของ|พร้อมส่ง|in stock/

interface SentenceContext {
  evidence: string
  hoursEvidence: string
  codEnabled?: boolean | null
  asked: string
  totals: Set<number>
}

function sentenceSupported(sentence: string, context: SentenceContext): boolean {
  const { evidence, codEnabled, asked } = context
  const norm = normalize(sentence)
  if (/จองเรียบร้อย|รับออเดอร์แล้ว/.test(norm)) {
    const id = norm.match(/[a-z]{2,}-\d{3,}/i)
    if (!id) return false
    return evidence.includes(id[0].toLowerCase())
  }
  const hoursClaim = HOURS_CUE.test(norm)
  if (!literalPhrasesSupported(norm, evidence, context.hoursEvidence)) return false
  if (!codClaimSupported(norm, codEnabled)) return false
  if (!stockoutSupported(norm, evidence)) return false
  if (!codesSupported(norm, evidence)) return false
  const claims = extractClaims(norm)
  if (/ราคา|บาท|฿|baht|\bprice\b/.test(norm)) {
    // Keep a decimal amount together so neither half becomes a second price.
    for (const match of norm.matchAll(/(?<![\d.])(\d{1,7}\.\d+|\d{2,7})(?!\d|\.\d)/g)) {
      const at = match.index ?? 0
      const before = norm.slice(0, at)
      const after = norm.slice(at + match[0].length)
      if (
        COUNT_AFTER.test(after) || COUNT_RANGE_AFTER.test(after) ||
        MEASURE_AFTER.test(after) || MEASURE_RANGE_AFTER.test(after) || SIZE_BEFORE.test(before)
      ) {
        // A count, size or measure is a fact only in that the shop or the customer said it.
        if (!countSupported(match[1], evidence, asked)) return false
        continue
      }
      // A spec number the shop wrote with the same word after it ("304 ฟู้ดเกรด") is not a price.
      // 8 Dec 2026 scenario test: a correct water-bottle spec was handed off for this.
      const nextWord = after.trimStart().slice(0, 4)
      if (nextWord && !/^(?:บาท|฿|baht|\.|-|\)|$)/.test(nextWord) && evidence.includes(`${match[1]} ${nextWord}`)) continue
      if (!claims.some((claim) => claim.digits === match[1])) {
        claims.push({ digits: match[1], unit: 'บาท', time: null })
      }
    }
  }
  const stated = OFFER_CUE.test(norm) ? '' : statedByCustomer(asked)
  const budgets = customerBudgets(asked)
  // Opening hours come from the business hours or the shop's knowledge, not product text.
  const sourceFor = (claim: NumberClaim) =>
    hoursClaim && (claim.time || claim.unit === 'ชั่วโมง' || claim.unit === 'ชม') ? context.hoursEvidence : evidence
  const customerTime = customerTimeAllowed(norm, claims, hoursClaim, sourceFor) ? withSpokenTimes(asked) : ''
  return claims.every((claim) => {
    return claimSupported(claim, sourceFor(claim)) ||
      (stated !== '' && claimSupported(claim, stated)) ||
      (claim.time !== null && customerTime !== '' && claimSupported(claim, customerTime)) ||
      quantityAsked(claim, norm, asked) ||
      totalSupported(claim, context.totals) ||
      (isBaht(claim) && budgets.has(Number(claim.digits)))
  })
}

/**
 * The customer's own budget ("งบ 1,000 บาท", "ไม่เกิน 500"). Repeating it back is not a
 * shop fact, even in a sentence that also says "แถม" in the sense of "what's more".
 * 8 Dec 2026 benchmark: a gift recommendation "ในงบ 1,000 บาท ... แถมยังกันน้ำ" was
 * handed off because the offer cue blocked the customer's stated amount.
 */
function customerBudgets(asked: string): Set<number> {
  const budgets = new Set<number>()
  for (const match of asked.matchAll(/(?:งบ(?:ประมาณ)?|ไม่เกิน|budget)\s*(\d+(?:\.\d+)?)/g)) budgets.add(Number(match[1]))
  return budgets
}

function isBaht(claim: NumberClaim): boolean {
  return claim.unit === 'บาท' || claim.unit === '฿' || claim.unit === 'baht'
}

/** "ถ้าสั่ง…", "หากโอน…", "สั่งตอน 13:00": the time is the customer's own plan, not a shop fact. */
const CUSTOMER_TIME_CONDITION = /ถ้า|หาก|กรณี|(?:สั่ง|โอน|ชำระ|จ่าย)(?:ซื้อ|เงิน)?\s*(?:ตอน|เวลา|ภายใน)/
/** A sentence that states the shop's own cut-off or hours cannot borrow the customer's time. */
const SHOP_TIME_CUE = /ตัดรอบ|รอบส่ง|รอบจัดส่ง/

/**
 * The customer's own time, even said in a question ("สั่งวันนี้บ่ายโมง ของจะออกวันไหน"),
 * may be repeated back when the sentence also carries a time the shop confirmed
 * ("สั่ง 13:00 ทันรอบ 14:00") or is a condition about the customer's order ("ถ้าสั่งภายใน
 * 13:00 …"). It never supports opening hours or the shop's cut-off on its own.
 * 3 Dec 2026, JackShop: a correct shipping answer was handed off for repeating 13:00.
 */
function customerTimeAllowed(
  sentence: string,
  claims: NumberClaim[],
  hoursClaim: boolean,
  sourceFor: (claim: NumberClaim) => string,
): boolean {
  if (hoursClaim || !claims.some((claim) => claim.time)) return false
  const shopTimeHere = claims.some((claim) => claim.time && claimSupported(claim, sourceFor(claim)))
  if (shopTimeHere) return true
  return !SHOP_TIME_CUE.test(sentence) && CUSTOMER_TIME_CONDITION.test(sentence)
}

/** "2 ชิ้น" repeats the quantity the customer asked about, unless it states stock. */
function quantityAsked(claim: NumberClaim, sentence: string, asked: string): boolean {
  if (claim.unit !== 'ชิ้น' || STOCK_CUE.test(sentence)) return false
  const digits = escapeRegExp(claim.digits)
  // "แนะนำ 2 ชิ้นนี้" counts the items the reply goes on to list, not the shop's stock.
  // 8 Dec 2026 benchmark: a correct gift recommendation was handed off for this phrase.
  if (Number(claim.digits) <= 5 && (
    new RegExp(`(?<![\\d.])${digits}\\s*${QUANTITY_UNITS}\\s*(?:นี้|ต่อไปนี้|ด้านล่าง)`).test(sentence) ||
    new RegExp(`(?:แนะนำ|เลือก(?:มา)?|จัดให้)\\s*${digits}\\s*${QUANTITY_UNITS}`).test(sentence)
  )) return true
  return new RegExp(`(?<![\\d.])${digits}\\s*${QUANTITY_UNITS}`).test(asked)
}

function totalSupported(claim: NumberClaim, totals: Set<number>): boolean {
  if (claim.unit !== 'บาท' && claim.unit !== '฿' && claim.unit !== 'baht') return false
  const amount = Number(claim.digits)
  return Number.isFinite(amount) && totals.has(amount)
}

const MAX_TOTAL_ITEMS = 3
const MAX_QUANTITY = 99
const MAX_HEADCOUNT = 9999
const MAX_BASE_AMOUNTS = 12
const MAX_QUANTITIES = 6

/** Words before an amount that is added to an order: shipping, COD and service fees. */
const FEE_AMOUNT_RE = /(?:ค่าส่ง|ค่าจัดส่ง|ค่าธรรมเนียม|ค่าบริการ|ค่าเก็บเงินปลายทาง|shipping|\bfee\b)[^\d\n]{0,30}?(\d+(?:\.\d+)?)\s*(?:บาท|฿|baht)/g
/** Words before an amount that is taken off an order. */
const DISCOUNT_AMOUNT_RE = /(?:ส่วนลด|ลด|discount)[^\d\n%]{0,20}?(\d+(?:\.\d+)?)\s*(?:บาท|฿|baht)/g
/** A percentage the shop adds or takes off (COD +3%, ลด 10%). */
const PERCENT_RE = /(?:ค่าธรรมเนียม|ค่าบริการ|ปลายทาง|\bcod\b|ส่วนลด|ลด|discount|\bfee\b|vat|ภาษี)[^\d\n]{0,30}?(\d{1,2}(?:\.\d+)?)\s*%/g

/**
 * Amounts a reply may state as a computed total. 3 Dec 2026: "เคสมือถือลายการ์ตูน
 * ชิ้นละ 199 บาท 2 ชิ้น รวม 398 บาท" was handed off because 398 is not written anywhere
 * in the shop's data. 8 Dec 2026 benchmark: "กางเกงยีนส์ + หมวก ส่งเชียงใหม่ เก็บปลายทาง
 * ทั้งหมดกี่บาท" (590 + 350, free shipping, COD fee 30 = 970) was handed off by every
 * model, and CheckMee's "11 คน คนละ 60 บาท = 660 บาท" by the same rule.
 *
 * Operands are prices the shop's data supports: catalog items the reply or customer
 * names, and baht amounts in the reply that the evidence states. Each operand may be
 * multiplied by a quantity or headcount from the reply or the customer's message; up
 * to three are summed. Then any combination of up to two fees from the shop's text is
 * added, a discount amount taken off, or a shop percentage applied. A total still has
 * to come out of the shop's own numbers; an invented number does not.
 */
function catalogTotals(reply: string, asked: string, catalog: Pick<CatalogFact, 'name' | 'price'>[], evidence: string): Set<number> {
  const totals = new Set<number>()
  const text = `${reply}\n${asked}`
  const bases = new Set<number>(catalog
    .filter(({ name, price }) => Number.isFinite(price) && price > 0 && (
      (name && text.includes(normalize(name))) || amountStated(reply, price)
    ))
    .map(({ price }) => price))
  for (const match of reply.matchAll(/(?<![\d.])(\d{1,7}(?:\.\d+)?)(?![\d])/g)) {
    const amount = Number(match[1])
    if (amount >= 10 && claimSupported({ digits: match[1], unit: 'บาท', time: null }, evidence)) bases.add(amount)
  }
  if (bases.size === 0) return totals
  const prices = [...bases].slice(0, MAX_BASE_AMOUNTS)

  const quantities = new Set<number>([1])
  const quantityPattern = new RegExp(`(?<![\\d.])(\\d{1,2})\\s*${QUANTITY_UNITS}|[x×*]\\s*(\\d{1,2})(?!\\d)`, 'g')
  for (const match of text.matchAll(quantityPattern)) {
    const quantity = Number(match[1] || match[2])
    if (quantity >= 1 && quantity <= MAX_QUANTITY) quantities.add(quantity)
  }
  for (const match of text.matchAll(/(?<![\d.])(\d{1,4})\s*(?:คน|ท่าน|สาขา|เดือน|ครั้ง|ที่นั่ง|ห้อง)/g)) {
    const count = Number(match[1])
    if (count >= 1 && count <= MAX_HEADCOUNT) quantities.add(count)
  }
  const quantityList = [...quantities].slice(0, MAX_QUANTITIES)

  const lines = prices.map((price) => quantityList.map((quantity) => roundBaht(price * quantity)))
  const sums = new Set<number>()
  const visit = (start: number, depth: number, sum: number) => {
    for (let i = start; i < lines.length; i++) {
      for (const line of lines[i]) {
        const next = roundBaht(sum + line)
        sums.add(next)
        if (depth + 1 < MAX_TOTAL_ITEMS) visit(i + 1, depth + 1, next)
      }
    }
  }
  visit(0, 0, 0)

  const amountsOf = (pattern: RegExp) => [...new Set([...evidence.matchAll(pattern)]
    .map((match) => Number(match[1]))
    .filter((value) => Number.isFinite(value) && value > 0))]
  const fees = amountsOf(FEE_AMOUNT_RE)
  const feeSums = new Set<number>([0])
  for (let i = 0; i < fees.length; i++) {
    feeSums.add(fees[i])
    for (let j = i + 1; j < fees.length; j++) feeSums.add(roundBaht(fees[i] + fees[j]))
  }
  const discounts = amountsOf(DISCOUNT_AMOUNT_RE)
  const percents = amountsOf(PERCENT_RE).filter((percent) => percent < 100)

  for (const sum of sums) {
    for (const fee of feeSums) {
      const total = roundBaht(sum + fee)
      totals.add(total)
      for (const discount of discounts) if (total - discount > 0) totals.add(roundBaht(total - discount))
    }
    for (const percent of percents) {
      const part = (sum * percent) / 100
      for (const value of [part, sum + part, sum - part]) {
        totals.add(roundBaht(value))
        totals.add(Math.round(value))
        totals.add(Math.ceil(value))
        for (const fee of feeSums) if (fee) totals.add(Math.round(value + fee))
      }
    }
  }
  return totals
}

function amountStated(text: string, price: number): boolean {
  const amount = escapeRegExp(String(price))
  return new RegExp(`(?<![\\d.])${amount}(?:\\.0+)?\\s*(?:บาท|฿|baht)|฿\\s*${amount}(?![\\d]|\\.\\d)`).test(text)
}

function roundBaht(value: number): number {
  return Math.round(value * 100) / 100
}

const THAI_HOUR_WORDS: Record<string, number> = {
  หนึ่ง: 1, นึง: 1, สอง: 2, สาม: 3, สี่: 4, ห้า: 5, หก: 6, เจ็ด: 7, แปด: 8, เก้า: 9, สิบ: 10, สิบเอ็ด: 11,
}
const HOUR_WORD = '(สิบเอ็ด|สิบ|หนึ่ง|นึง|สอง|สาม|สี่|ห้า|หก|เจ็ด|แปด|เก้า|\\d{1,2})'
const HALF = '(\\s*ครึ่ง)?'

function hourValue(word: string): number {
  return /^\d+$/.test(word) ? Number(word) : THAI_HOUR_WORDS[word] ?? NaN
}

/** Spoken Thai times and the clock hour each means, given the number said and the word around it. */
const SPOKEN_TIMES: { pattern: RegExp; hour: (n: number) => number | null }[] = [
  { pattern: new RegExp(`เที่ยงคืน${HALF}`, 'g'), hour: () => 0 },
  { pattern: new RegExp(`เที่ยง(?!คืน)(?:วัน)?${HALF}`, 'g'), hour: () => 12 },
  { pattern: new RegExp(`บ่าย\\s*โมง${HALF}`, 'g'), hour: () => 13 },
  { pattern: new RegExp(`บ่าย\\s*${HOUR_WORD}\\s*(?:โมง)?${HALF}`, 'g'), hour: (n) => (n >= 1 && n <= 5 ? 12 + n : null) },
  { pattern: new RegExp(`${HOUR_WORD}\\s*โมง\\s*เย็น${HALF}`, 'g'), hour: (n) => (n >= 4 && n <= 7 ? 12 + n : null) },
  { pattern: new RegExp(`${HOUR_WORD}\\s*โมง\\s*เช้า${HALF}`, 'g'), hour: (n) => (n >= 5 && n <= 11 ? n : null) },
  { pattern: new RegExp(`(?<!บ่าย\\s*)${HOUR_WORD}\\s*โมง(?!\\s*(?:เย็น|เช้า))${HALF}`, 'g'), hour: (n) => (n >= 7 && n <= 11 ? n : null) },
  { pattern: new RegExp(`${HOUR_WORD}\\s*ทุ่ม${HALF}`, 'g'), hour: (n) => (n >= 1 && n <= 5 ? 18 + n : null) },
  { pattern: new RegExp(`ตี\\s*${HOUR_WORD}${HALF}`, 'g'), hour: (n) => (n >= 1 && n <= 5 ? n : null) },
]

/**
 * Add the clock time after each spoken Thai time in shop text, so "14:00" in a reply
 * matches "สั่งก่อนบ่ายสองโมง". 3 Dec 2026, Sunday Clothing: a correct delivery answer
 * was handed off because the shop wrote the cut-off in words.
 */
function withSpokenTimes(text: string): string {
  const found: string[] = []
  for (const { pattern, hour } of SPOKEN_TIMES) {
    for (const match of text.matchAll(pattern)) {
      const word = match.length > 2 ? match[1] : undefined
      const half = match[match.length - 1]
      const value = hour(word === undefined ? NaN : hourValue(word))
      if (value === null || !Number.isFinite(value)) continue
      found.push(`${String(value).padStart(2, '0')}:${half ? '30' : '00'}`)
    }
  }
  return found.length ? `${text}\n${found.join(' ')}` : text
}

function codesSupported(sentence: string, evidence: string): boolean {
  if (!/รหัสสินค้า|\bsku\b/.test(sentence)) return true
  const codes = sentence.match(/[a-z]{1,8}-?\d{2,}/gi) || []
  if (codes.length === 0) return false
  return codes.every((code) => evidence.includes(code.toLowerCase()))
}

function literalPhrasesSupported(sentence: string, evidence: string, hoursEvidence: string): boolean {
  const groups: { phrases: string[]; source: string }[] = [
    { phrases: ['ส่งฟรี', 'จัดส่งฟรี', 'ฟรีค่าส่ง'], source: evidence },
    { phrases: ['รับประกัน'], source: evidence },
    { phrases: ['ของแท้'], source: evidence },
    { phrases: ['เปิดทุกวัน'], source: hoursEvidence },
  ]
  for (const { phrases, source } of groups) {
    const used = phrases.filter((phrase) => sentence.includes(phrase))
    if (used.length === 0) continue
    if (!used.some((phrase) => phraseOccurs(source, phrase))) return false
  }
  return true
}

function phraseOccurs(evidence: string, phrase: string): boolean {
  let from = 0
  while (from < evidence.length) {
    const at = evidence.indexOf(phrase, from)
    if (at < 0) return false
    const prefix = evidence.slice(Math.max(0, at - 8), at)
    if (!/ไม่(?:มี|ได้)?\s*$/.test(prefix)) return true
    from = at + phrase.length
  }
  return false
}

interface NumberClaim {
  digits: string
  unit: string | null
  time: string | null
}

const STOCKOUT_PHRASES = ['สินค้าหมดสต็อก', 'สินค้าหมดสต๊อก', 'หมดสต็อก', 'หมดสต๊อก', 'สินค้าหมด', 'ของหมด', 'out of stock']

/** A positive out-of-stock phrase. "ไม่หมด" and "ของหมดอายุ" are not claims. */
function claimsStockout(sentence: string): boolean {
  for (const phrase of STOCKOUT_PHRASES) {
    let from = 0
    while (from < sentence.length) {
      const at = sentence.indexOf(phrase, from)
      if (at < 0) break
      const prefix = sentence.slice(Math.max(0, at - 8), at)
      const tail = sentence.slice(at + phrase.length, at + phrase.length + 3)
      if (!/(?:ยังไม่|ไม่ได้|ไม่มี|ไม่)\s*$/.test(prefix) && !tail.startsWith('อายุ')) return true
      from = at + phrase.length
    }
  }
  return false
}

function evidenceHasStockout(evidence: string): boolean {
  if (STOCKOUT_PHRASES.some((phrase) => phraseOccurs(evidence, phrase))) return true
  return /คงเหลือ\s*:?\s*0\b/.test(evidence) || /เหลือ\s*:?\s*0\s*(?:ชิ้น|หลอด|ถุง|ขวด|อัน)/.test(evidence)
}

function stockoutSupported(sentence: string, evidence: string): boolean {
  if (!claimsStockout(sentence)) return true
  return evidenceHasStockout(evidence)
}

type CodDirection = 'offer' | 'deny'

function codDirection(sentence: string): CodDirection | 'mixed' | null {
  const text = sentence.toLowerCase()
  let offer = false
  let deny = false
  const mark = (at: number) => {
    const prefix = text.slice(Math.max(0, at - 18), at)
    if (/(?:ไม่(?:ได้)?(?:เปิด|รับ|มี)?|ไม่มีบริการ|ไม่รับ|no|not|don't|do not|doesn't)\s*$/i.test(prefix)) deny = true
    else offer = true
  }
  for (const phrase of ['เก็บเงินปลายทาง', 'เก็บปลายทาง']) {
    let from = 0
    while (from < text.length) {
      const at = text.indexOf(phrase, from)
      if (at < 0) break
      mark(at)
      from = at + phrase.length
    }
  }
  for (const match of text.matchAll(/\bcod\b/g)) mark(match.index ?? 0)
  if (!offer && !deny) return null
  if (offer && deny) return 'mixed'
  return deny ? 'deny' : 'offer'
}

/** COD offers need the switch on. Denials need it off. A missing switch supports neither. */
function codClaimSupported(sentence: string, codEnabled?: boolean | null): boolean {
  const direction = codDirection(sentence)
  if (!direction) return true
  if (direction === 'mixed') return false
  if (direction === 'offer') return codEnabled === true
  return codEnabled === false
}

const TIME_DENIED_BEFORE = /(?:ยังไม่มี|ไม่มีรอบ|ไม่ว่าง|ไม่เปิด|ไม่ได้เปิด|ไม่รับจอง|ไม่มี)\s*$/
const TIME_DENIED_AFTER = /^\s*(?:ยังไม่มี|ไม่ว่าง|เต็ม(?:แล้ว)?|ไม่เปิด|ไม่มี(?:แล้ว|รอบ)?|ปิดรับ)/

/** Clock times the reply says are unavailable. Those do not have to appear in shop text. */
function deniedTimeRanges(sentence: string): { start: number; end: number }[] {
  const times = [...sentence.matchAll(/(\d{1,2}):(\d{2})/g)].map((match) => ({
    start: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
  }))
  const denied: { start: number; end: number }[] = []
  for (let i = 0; i < times.length; i++) {
    const prevEnd = i > 0 ? times[i - 1].end : 0
    const nextStart = i + 1 < times.length ? times[i + 1].start : sentence.length
    const before = sentence.slice(prevEnd, times[i].start)
    const after = sentence.slice(times[i].end, nextStart)
    const beforeDenies = TIME_DENIED_BEFORE.test(before)
    const afterDenies = TIME_DENIED_AFTER.test(after)
    const sharedWithNext = afterDenies && TIME_DENIED_BEFORE.test(sentence.slice(times[i].end, nextStart))
    if (beforeDenies || (afterDenies && !sharedWithNext)) denied.push(times[i])
  }
  return denied
}

function replyHasTime(text: string, slot: string): boolean {
  const parts = slot.split(':')
  const hour = String(Number(parts[0]))
  const minute = parts[1] || '00'
  return text.includes(`${hour}:${minute}`) || text.includes(`${hour.padStart(2, '0')}:${minute}`)
}

function slotList(evidence: string): string[] {
  const marked = evidence.match(/เวลาว่าง:\s*([^\n]+)/)
  const source = marked ? marked[1] : evidence
  const lists = source.match(/\d{1,2}:\d{2}(?:\s*(?:,|และ)?\s*\d{1,2}:\d{2}){1,}/g) || []
  if (lists.length === 0) return []
  const best = [...lists].sort((a, b) => b.length - a.length)[0]
  return [...new Set(best.match(/\d{1,2}:\d{2}/g) || [])]
}

/**
 * A reply that names a time the shop does not open should keep that denial and
 * also list the slots the tool or booking text actually has.
 */
export function supplementUnavailableSlotReply(reply: string, evidence: string, language: 'th' | 'en'): string {
  if (deniedTimeRanges(normalize(reply)).length === 0) return reply
  const slots = slotList(evidence)
  if (slots.length < 2) return reply
  const normReply = normalize(reply)
  const missing = slots.filter((slot) => !replyHasTime(normReply, slot))
  if (missing.length === 0) return reply
  const line = language === 'en'
    ? `Available times: ${missing.join(', ')}`
    : `รอบที่ว่างคือ ${missing.join(' ')} ค่ะ`
  return `${reply}\n${line}`
}

function extractClaims(sentence: string): NumberClaim[] {
  const claims: NumberClaim[] = []
  const denied = deniedTimeRanges(sentence)
  for (const match of sentence.matchAll(/(\d{1,2}):(\d{2})/g)) {
    const start = match.index ?? 0
    if (denied.some((span) => span.start === start)) continue
    claims.push({ digits: '', unit: null, time: `${match[1].padStart(2, '0')}:${match[2]}` })
  }
  for (const match of sentence.matchAll(/(\d+(?:\.\d+)?)(\s*)(บาท|฿|baht|%|ปี|เดือน|วัน|ชั่วโมง|ชม|ชิ้น)/g)) {
    const digits = match[1]
    const unit = match[3]
    if ((digits === '1' || digits === '2') && !unit) continue
    claims.push({ digits, unit, time: null })
  }
  for (const match of sentence.matchAll(/฿\s*(\d+(?:\.\d+)?)/g)) {
    claims.push({ digits: match[1], unit: '฿', time: null })
  }
  for (const match of sentence.matchAll(/(?:^|[^\d])(\d{8,})(?!\d)/g)) {
    claims.push({ digits: match[1], unit: 'account', time: null })
  }
  return claims
}

function claimSupported(claim: NumberClaim, evidence: string): boolean {
  if (claim.time) {
    const alt = claim.time.replace(/^0/, '')
    return evidence.includes(claim.time) || evidence.includes(alt)
  }
  if (!claim.digits) return false
  if (claim.unit === 'บาท' || claim.unit === '฿' || claim.unit === 'baht') {
    const [whole, fraction] = claim.digits.split('.')
    const significantFraction = fraction?.replace(/0+$/, '')
    const amount = significantFraction ? whole + '\\.' + significantFraction + '0*' : whole + '(?:\\.0+)?'
    return new RegExp('(?<![\\d.])' + amount + '\\s*(?:บาท|฿|baht\\b)|฿\\s*' + amount + '(?!\\d|\\.\\d)').test(evidence)
  }
  if (claim.unit && claim.unit !== 'account') {
    const unit = claim.unit
    const re = new RegExp(`(?<![\\d.])${escapeRegExp(claim.digits)}\\s*${unit}|${unit}\\s*${escapeRegExp(claim.digits)}(?![\\d.])`)
    return re.test(evidence)
  }
  return new RegExp(`(?:^|[^\\d])${escapeRegExp(claim.digits)}(?!\\d)`).test(evidence)
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[๐-๙]/g, (digit) => String('๐๑๒๓๔๕๖๗๘๙'.indexOf(digit)))
    .replace(/,/g, '')
    // "24 ชม." and "24 ชั่วโมง" are the same fact (8 Dec 2026: a correct bottle spec was handed off)
    .replace(/(\d)\s*ชม\.?(?![ก-๙])/g, '$1 ชั่วโมง')
    .replace(/\s+/g, ' ')
    .trim()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
