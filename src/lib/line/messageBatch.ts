/**
 * Answers a burst of customer messages once, instead of once per message.
 *
 * Seen live (CheckMee, 24 Nov 2026): a customer sent "จะขึ้นแจ้งเตือนมั้ยคะ" and,
 * four seconds later, "หรือว่าต้องกดเข้าไปดูเท่านั้น". Each webhook call answered
 * its own message, so the customer got two replies that did not quite agree.
 *
 * Each text message now waits BATCH_WAIT_MS after it is saved. If a newer
 * customer message has arrived by then, this one stays silent: the newer one
 * answers for both. The newest message answers every customer message since the
 * bot (or an admin) last spoke, limited to BATCH_MAX_SPAN_MS so messages left
 * unanswered during an admin pause are not dragged into a fresh reply.
 *
 * Dependency-free so tests/ can import it directly.
 */

/**
 * How long a message waits for the customer to keep typing. 2 s since 5 Dec 2026 (was 4 s):
 * with the Lite model answering in about a second, the wait was most of a LINE reply's
 * delay. Messages sent further apart than this get separate replies.
 */
export const BATCH_WAIT_MS = 2000

/** Oldest message, relative to the newest, that can join the same reply. */
export const BATCH_MAX_SPAN_MS = 2 * 60 * 1000

export interface BatchMessage {
  id: string
  sender_type: string
  message: string | null
  created_at: string
  /** For a customer image, the platform's message id: the image is downloaded again from it. */
  platform_message_id?: string | null
  metadata?: Record<string, unknown> | null
}

export interface PendingTurn {
  /** The newest customer message the bot will answer; only its webhook call should answer. */
  latestId: string
  /** Customer texts to answer together, oldest first. */
  texts: string[]
  /** Platform message ids of the customer images to answer together, oldest first. */
  imageRefs: string[]
}

/**
 * Marks a logged customer image that goes to the AI (not a payment slip), so a
 * burst of images, or images and text, gets one reply. Stored in chat_messages.metadata.
 *
 * Seen live (CheckMee, 7 Dec 2026 13:47): a customer sent two screenshots at once and
 * got two replies, one of them repeating the answer to a question from two days earlier.
 */
export const AI_IMAGE_METADATA = { batch: 'image' } as const

/** Text the model gets for a turn with images and no typed question. */
export function imageOnlyQuery(count: number): string {
  return `[ลูกค้าส่งรูปภาพ ${count} รูป โดยไม่ได้พิมพ์คำถาม]`
}

function isAiImage(msg: BatchMessage): boolean {
  return msg.metadata?.batch === AI_IMAGE_METADATA.batch && Boolean(msg.platform_message_id)
}

/** A customer text the bot answers: not a command (/ai, /admin-link) or an image placeholder. */
function answerableText(msg: BatchMessage): string | null {
  const text = (msg.message || '').trim()
  if (!text || text.startsWith('/') || /^\[(รูปภาพ|ลูกค้าส่งรูปภาพ)/.test(text)) return null
  return text
}

/**
 * The customer messages still waiting for an answer, from messages ordered
 * oldest first. Null when the newest message is not the customer's, or none of
 * the customer's latest messages is one the bot answers.
 */
export function pendingCustomerTurn(messages: BatchMessage[]): PendingTurn | null {
  const latest = messages[messages.length - 1]
  if (!latest || latest.sender_type !== 'user') return null
  const newestAt = Date.parse(latest.created_at)
  let latestId: string | null = null
  const texts: string[] = []
  const imageRefs: string[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.sender_type !== 'user') break
    if (Number.isFinite(newestAt) && newestAt - Date.parse(msg.created_at) > BATCH_MAX_SPAN_MS) break
    // Commands and payment slips are handled on their own and answer nothing else
    const text = answerableText(msg)
    if (text) texts.unshift(text)
    else if (isAiImage(msg)) imageRefs.unshift(String(msg.platform_message_id))
    else continue
    latestId ??= msg.id
  }
  return latestId ? { latestId, texts, imageRefs } : null
}

/**
 * True when the reply being prepared for `ownId` must not be sent: a newer customer
 * message has arrived and its own webhook call answers this one too, or someone
 * has already replied.
 *
 * Checked after the model runs as well as before it: on 3 Dec 2026 two messages
 * 7 s apart got two replies, because the second one's wait ended while the first
 * reply was still being written, so it answered both.
 */
export function replyIsSuperseded(messages: BatchMessage[], ownId: string): boolean {
  const turn = pendingCustomerTurn(messages)
  return !turn || turn.latestId !== ownId
}

/** One query for the model from a burst of customer messages. */
export function mergeCustomerTexts(texts: string[]): string {
  return texts.join('\n')
}

/**
 * Indexes of text events that a later text event from the same customer in the
 * same webhook delivery will answer for. LINE can put several messages in one
 * delivery, and they are handled one after another, so the database check
 * alone would not see the later ones yet.
 */
export function supersededTextEvents(events: Array<{ type?: string; message?: { type?: string; text?: string }; source?: { userId?: string } }>): Set<number> {
  const lastByUser = new Map<string, number>()
  events.forEach((event, index) => {
    const userId = event.source?.userId
    // A command (/ai, /admin-link) never reaches the AI, so it cannot answer for earlier messages
    const isCommand = (event.message?.text || '').trim().startsWith('/')
    if (userId && event.type === 'message' && event.message?.type === 'text' && !isCommand) lastByUser.set(userId, index)
  })
  const superseded = new Set<number>()
  events.forEach((event, index) => {
    const userId = event.source?.userId
    if (!userId || event.type !== 'message' || event.message?.type !== 'text') return
    const last = lastByUser.get(userId)
    if (last !== undefined && index < last) superseded.add(index)
  })
  return superseded
}
