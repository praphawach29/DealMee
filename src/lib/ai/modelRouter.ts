/**
 * Which Gemini model answers a turn: the cheaper Lite model by default, the main model
 * for the turns Lite got wrong in testing.
 *
 * 3 Dec 2026 model comparison (100 fixture cases × 2 runs, plus real shops in the Chat
 * Playground): gemini-3.5-flash-lite matched or beat gemini-3.8-flash on price, stock,
 * ordering and shop settings at about a third of the price and a quarter of the latency,
 * but handed off upset customers 2/10 times (Flash 7/10) and questions the shop has no
 * data for 4/10 times (Flash 10/10). Those turns, and anything the shop or plan pins,
 * stay on the main model. A Lite draft that fails grounding is retried on the main
 * model in the engine (see continueSalesAgentPlanning).
 *
 * Off until the platform setting GEMINI_MODEL_LITE is set. Dependency-free for tests.
 */

export interface ReplyModelInput {
  mainModel: string
  /** GEMINI_MODEL_LITE; empty turns routing off */
  liteModel: string
  /** The shop's own key: its own model, its own bill */
  byok: boolean
  /** shops.custom_ai_model / ai_model set */
  shopPinnedModel: boolean
  complexity: 'LOW' | 'HIGH'
  isVip: boolean
  /** Knowledge search found nothing for this question */
  knowledgeMiss: boolean
  /** true / false from the upset check; null when the check failed */
  upset: boolean | null
}

export type ReplyModelReason =
  | 'lite'
  | 'lite_off'
  | 'byok'
  | 'shop_model'
  | 'upset'
  | 'upset_unknown'
  | 'knowledge_miss'
  | 'vip'
  | 'complex'

export function chooseReplyModel(input: ReplyModelInput): { model: string; lite: boolean; reason: ReplyModelReason } {
  const main = (reason: ReplyModelReason) => ({ model: input.mainModel, lite: false, reason })
  if (!input.liteModel.trim()) return main('lite_off')
  if (input.byok) return main('byok')
  if (input.shopPinnedModel) return main('shop_model')
  if (input.upset === true) return main('upset')
  if (input.upset === null) return main('upset_unknown')
  if (input.knowledgeMiss) return main('knowledge_miss')
  if (input.isVip) return main('vip')
  if (input.complexity === 'HIGH') return main('complex')
  return { model: input.liteModel.trim(), lite: true, reason: 'lite' }
}

/**
 * Complaints, threats and anger in Thai chat. Used when no TypeSafe key is set
 * (TypeSafe is the stronger check, see upsetSignal.ts). Leans towards catching:
 * a false positive only costs a main-model reply.
 */
const UPSET_WORDS = /แย่|ห่วย|ผิดหวัง|ไม่พอใจ|โกง|หลอก|ฟ้อง|ร้องเรียน|สคบ|แจ้งความ|คืนเงิน|เคลม|ชำรุด|เสียหาย|ขาด|แตก|พัง|ผิดไซส์|คนละไซส์|ส่งผิด|ได้ผิด|ไม่ตรงปก|ยังไม่ได้(?:ของ|รับ|อะไร)|ไม่ได้ของ|รอนาน|รอมา|ช้า(?:มาก|ชิบ|จัง)|ตอบช้า|แพ้|รับผิดชอบ|นอยด์|นอยส์|โมโห|โกรธ|หงุดหงิด|เซ็ง|มึง|ชิบหาย|เหี้ย|ควาย|สัส|😡|😤|🤬|💢/u

export function looksUpset(message: string): boolean {
  return UPSET_WORDS.test(String(message || ''))
}
