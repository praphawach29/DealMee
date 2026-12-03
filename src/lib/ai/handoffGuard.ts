const THAI_PARTICLE = 'ครับผม|นะครับ|นะคะ|นะค่ะ|ค้าบ+|คับ+|ครับ|ค่ะ|คะ|ค่า+|จ้า+|จ๊ะ|จ้ะ|งับ|ฮ่ะ|ฮะ|นะ'
const THAI_GREETING_ONLY = new RegExp(
  `^(?:สวัสดี|หวัดดี|ดี|ฮัลโหล่*|ฮัลโล่*|เฮลโหล่*|ฮัลโล)(?:\\s*(?:${THAI_PARTICLE}))?$`,
  'u',
)
const ENGLISH_GREETING_ONLY = /^(?:hi|hello|hey|hallo)(?: there)?$/u

function normalizeGreeting(text: string): string {
  return text
    .trim()
    .toLocaleLowerCase('th-TH')
    .replace(/[!?.…,~。、]/gu, '')
    .replace(/\p{Extended_Pictographic}|\uFE0F/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function isGreetingOnlyMessage(text: string): boolean {
  const normalized = normalizeGreeting(text)
  return THAI_GREETING_ONLY.test(normalized) || ENGLISH_GREETING_ONLY.test(normalized)
}

export function shouldBlockGreetingHandoff(input: {
  message: string
  isFirstCustomerTurn?: boolean
  toolName: string
}): boolean {
  return (
    input.toolName === 'request_human_agent' &&
    isGreetingOnlyMessage(input.message)
  )
}

export function greetingOnlyReply(language: 'th' | 'en'): string {
  return language === 'en'
    ? 'Hello! How can I help you today?'
    : 'สวัสดีค่ะ 😊 วันนี้สนใจสอบถามเรื่องอะไรเป็นพิเศษคะ'
}

const HUMAN_TH = /แอดมิน|ทีมงาน|เจ้าหน้าที่|พนักงานของร้าน/
const FOLLOW_UP_TH = /ติดต่อกลับ|ตรวจสอบ|ประสานงาน|ดูแล|แจ้งข้อมูล|ส่งต่อ|ส่งเรื่อง/
const HUMAN_EN = /\b(?:admin|team|staff|colleague|someone)\b/i
const FOLLOW_UP_EN = /get back to you|contact you|reach out|follow up|look into|check (?:on|this|it)|passed (?:this|it)/i
/** An offer or a question leaves the choice to the customer; nothing has been promised yet. */
const OFFER = /[?？]|ไหม|มั้ย|หรือเปล่า|หากต้องการ|ถ้าต้องการ|อยากให้|แจ้งได้|สอบถาม(?:แอดมิน)?ได้|ทักได้|\bwould you\b|\bif you\b|feel free/i

/**
 * True when the reply tells the customer a person will check, call back or take over.
 * 3 Dec 2026: replies said "เดี๋ยวแอดมินตรวจสอบให้" without calling request_human_agent,
 * so no admin was told, including for upset customers. Judged one sentence at a time:
 * an offer ("อยากให้แอดมินช่วยแนะนำไหม") is not a promise.
 */
export function promisesHumanFollowUp(reply: string): boolean {
  return String(reply || '')
    .split(/(?<=[\n.!?？])/)
    .some((sentence) => {
      if (OFFER.test(sentence)) return false
      return (HUMAN_TH.test(sentence) && FOLLOW_UP_TH.test(sentence)) ||
        (HUMAN_EN.test(sentence) && FOLLOW_UP_EN.test(sentence))
    })
}
