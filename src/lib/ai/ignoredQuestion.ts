/**
 * Replies that do not answer the customer at all. Seen in production-model tests on
 * 5 Dec 2026 (Flash-Lite, CheckMee): the whole reply was the customer's own question
 * repeated back, or only "สวัสดีค่ะ ต้องการสอบถาม…ด้านไหน" to a real question.
 */

const POLITE_TAIL = /(ค่ะ|คะ|ครับ|นะคะ|นะครับ|จ้า|จ้ะ|คับ)+$/u

/** Letters and digits only, without trailing polite particles, for comparing texts. */
function normalize(text: string): string {
  return text
    .normalize('NFC')
    .toLocaleLowerCase('th-TH')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .replace(POLITE_TAIL, '')
}

/**
 * The text is the customer's message again, allowing a few letters added at the end
 * ("5 ธันวา" came back as "5 ธันวาคม").
 */
function repeats(text: string, question: string): boolean {
  const asked = normalize(question)
  const said = normalize(text)
  return asked.length >= 6 && said.startsWith(asked) && said.length - asked.length <= 4
}

/** The reply's first line, when it is only the customer's message repeated. */
function echoedFirstLine(reply: string, question: string): string | null {
  const first = reply.trim().split('\n', 1)[0]
  return repeats(first, question) ? first : null
}

/** The reply is the customer's message repeated and nothing else. */
export function replyEchoesQuestion(reply: string, question: string): boolean {
  return repeats(reply, question)
}

/**
 * Drops a first line that only repeats the customer's message, when a real answer follows.
 * Production, 5 Dec 2026: "ทำไมพนักงานไม่ได้เงินพิเศษวันหยุด 5 ธันวาคะ" opened the answer.
 */
export function stripEchoedQuestion(reply: string, question: string): string {
  const first = echoedFirstLine(reply, question)
  if (!first) return reply
  const rest = reply.trim().slice(first.length).trim()
  return rest || reply
}

const GREETING_ONLY = /^(สวัสดี\S*\s*)?(คุณลูกค้า\S*\s*)?(ยินดี(ให้บริการ|ต้อนรับ)\S*\s*)?((ต้องการ|อยาก)?สอบถาม|มีอะไรให้|ให้(ช่วย|แอดมินช่วย))[^\n]{0,80}(ด้านไหน|เรื่องไหน|อะไร|ได้เลย)[^\n]{0,20}$/u

function isGreeting(question: string): boolean {
  return /^(สวัสดี|หวัดดี|ดีค่ะ|ดีครับ|hello|hi\b|hey\b)/iu.test(question.trim()) && normalize(question).length < 25
}

/** A greeting or "what would you like to ask?" sent back to a customer who asked something. */
export function replyIsGreetingOnly(reply: string, question: string): boolean {
  const text = reply.trim().replace(/\s+/g, ' ')
  if (!text || text.length > 160 || /\d/.test(text)) return false
  if (isGreeting(question) || normalize(question).length < 8) return false
  return GREETING_ONLY.test(text)
}

/** Either kind of reply that leaves the customer's question unanswered. */
export function replyIgnoresQuestion(reply: string, question: string): boolean {
  return replyEchoesQuestion(reply, question) || replyIsGreetingOnly(reply, question)
}
