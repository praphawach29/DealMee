import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { businessHoursPromptContext } from '@/lib/shop/businessHours'
import { botPausedForInactivity, effectivePlanKey, quotaCheckFailsClosed, salesAutomationEnabled, SALES_AUTOMATION_TOOLS, SALES_LOCKED_PROMPT } from '@/lib/billing/trial'
import { getShopAiKey, SHOP_AI_PROVIDERS, type ShopAiProvider } from '@/lib/billing/shopAiKey'
import { notifyByokKeyFailure } from '@/lib/billing/ownerAlerts'
import { highValueThreshold, isHighValue, HIGH_VALUE_TAG, INFO_ONLY_PROMPT, highValuePrompt } from '@/lib/ai/salesModes'
import { getPlanLimits, getAddonRemaining, consumeAddonCredit } from '@/lib/billing/planLimits'
import { loadKnowledgeContext } from '@/lib/knowledge/retrieve'
import { recordKnowledgeGap } from '@/lib/knowledge/gaps'
import {
  catalogPriceClaimsSupported, checkGrounding, chunksFromRetrievedText, correctCatalogPriceDraft, coversRejectedFacts,
  GROUNDING_RULES, verifiedCatalogPriceReply,
  type EvidenceChunk, type GroundingInput, type GroundingVerdict,
} from '@/lib/ai/grounding'
import type { CatalogFact } from '@/lib/ai/catalogSnapshot'
import { createAdminClient } from '@/lib/supabase/admin'
import { platformSecret } from '@/lib/platformSecrets'
import { buildBusinessPromptContext } from '@/lib/businessGreeting'
import { containsThaiKeyword } from '@/lib/ai/thaiMatch'
import { extractStageTag, STAGE_TAG_INSTRUCTION } from '@/lib/ai/stageMarker'
import { formatPersona } from '@/lib/ai/personaStyle'
import { CONSULTANT_THINKING } from '@/lib/ai/consultantMode'
import { formatShopRules, looksLikeReasoningLeak, recoverReplyFromLeak, stripThinkBlocks } from '@/lib/ai/reasoningLeak'
import { getCurrentPeriod } from '@/lib/billing/usage'
import { getCustomerProfileSummary, formatCustomerProfileContext, isVipProfile } from '@/lib/customerMemory'
import { getGeminiPromptCache, dropGeminiPromptCache } from '@/lib/ai/geminiCache'
import { executeTool as realExecuteTool, type ToolExecutor, type ToolExecutionContext, type CustomerMessage } from '@/lib/ai/toolDispatcher'
import { mergeProductCards, isKeywordProductQuery, productsNamedInReply } from '@/lib/ai/productCards'
import { t, detectCustomerLanguage, type CustomerLanguage } from '@/lib/i18n/customerMessages'
import {
  formatSalesStagePromptContext,
  determineNextSalesStage,
  type SalesStage,
} from '@/lib/ai/salesWorkflow'
import {
  retrieveWinningTrajectories,
  formatGoldenClosersPromptContext,
} from '@/lib/ai/salesTrajectory'
import { formatShopSkillsEvidence, formatShopSkillsPromptContext, retrieveActiveShopSkills } from '@/lib/ai/shopSkills'
import { redactPii } from '@/lib/ai/redactPii'
import { createShadowExecutor, SHADOW_READ_TOOLS } from '@/lib/ai/shadowSandbox'
import { shadowSkillContext, type ShadowSkillReplay } from '@/lib/ai/shadowSkills'
import { QA_ONLY_PROMPT, qaToolAllowed, formatQaCatalogContext } from '@/lib/ai/assistantPolicy'
import {
  fetchKiwmeeAiContext,
  formatKiwmeeContextForPrompt,
  getKiwmeeConfig,
  isKiwmeeBridgeActive,
} from '@/lib/kiwmee/client'
import {
  fetchHrBridgeContext,
  formatHrBridgeContextForPrompt,
  getHrBridgeConfig,
  isHrBridgeActive,
} from '@/lib/hrBridge/client'
import { buildKnowledgeQuery } from '@/lib/ai/knowledgeQuery'
import { codPaymentInfoLine, shopCodEnabled } from '@/lib/ai/codPolicy'
import { salesRules } from '@/lib/ai/salesPrompt'
import {
  buildHandoverSummary,
  detectFrustration,
  frustrationPromptContext,
  troubleshootingPromptContext,
  type FrustrationResult,
} from '@/lib/ai/callCenterSupport'
import { shopSkillsRetrievalEnabled } from '@/lib/ai/shopSkillsRollout'
import { greetingOnlyReply, promisesHumanFollowUp, shouldBlockGreetingHandoff } from '@/lib/ai/handoffGuard'
import { replyIgnoresQuestion, stripEchoedQuestion } from '@/lib/ai/ignoredQuestion'
import {
  continuationNote,
  finishCheckEnabled,
  finishCheckPrompt,
  formatChecklistPromptContext,
  parseChecklist,
  parseFinishCheck,
  shouldSkipFinishCheck,
  type SalesChecklist,
} from '@/lib/ai/finishCheck'
import { chooseReplyModel } from '@/lib/ai/modelRouter'
import { upsetForRouting } from '@/lib/ai/upsetAlert'
import { orderPaymentLabel } from '@/lib/orders/paymentState'

/** A replay masks personal data but keeps order numbers so order lookups still work. */
const REPLAY_REDACTION = { keepDocumentNumbers: true }

// Created on first use so tests can import the planning loop without a database.
let engineSupabaseClient: SupabaseClient | null = null
function engineSupabase(): SupabaseClient {
  if (!engineSupabaseClient) engineSupabaseClient = createAdminClient()
  return engineSupabaseClient
}

/**
 * Sent the moment a plan turns out to need more than one AI call, so the
 * customer isn't left waiting in silence. Takes the state rather than a bare
 * language so callers can't accidentally send it in the wrong one, and so
 * the Chat Playground shows exactly what LINE sends.
 */
export function planningAckMessage(state: PlanningState): string {
  return t('planningAck', state.language)
}

export const QUOTA_EXCEEDED_MESSAGE_TH = t('quotaExceeded', 'th')

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface ImageAttachment {
  type: 'image'
  mimeType: string
  base64?: string
  url?: string
}

export interface SalesAgentRequest {
  shop: any
  userQuery: string
  attachments?: ImageAttachment[]
  userId: string
  conversationId: string
  /**
   * Optional explicit conversation history, used in place of the
   * chat_messages DB lookup. The Chat Playground never persists turns to
   * chat_messages (unlike the real LINE webhook), so without this override
   * every Playground message would be treated as the start of a brand new
   * conversation with no memory of what was just said.
   */
  conversationHistory?: { sender: 'user' | 'bot'; text: string }[]
  isPlayground?: boolean
  /**
   * Overrides tool execution — defaults to the real executeTool() (writes to
   * the database, sends real LINE messages via the returned
   * immediateMessages). The Chat Playground supplies a safe-preview
   * executor instead, so testing a multi-step plan never creates real
   * orders/bookings/etc.
   */
  toolExecutor?: ToolExecutor
  /**
   * Test seam. When set, the planning loop asks this function instead of Gemini,
   * OpenAI, or Claude. Production callers leave it unset.
   */
  modelCaller?: ModelCaller
  /**
   * Optional caller-scoped Supabase client. Dashboard server actions pass the
   * authenticated user client so RLS-protected shop data (products, KB, etc.)
   * is visible inside the agent loop; webhook callers can omit this and use
   * the existing anon-key client behavior.
   */
  supabaseClient?: SupabaseClient
  /**
   * Replay a turn without sending messages or writing shop data.
   * extraSkills are prompt-only. omitSkillIds hides an active skill for the
   * control arm. Nothing here changes shop_skills.
   */
  shadowReplay?: ShadowSkillReplay
}

/** One turn of the Planning Layer's provider-agnostic conversation state. Each callXApi function serializes this into its own wire format. */
export type PlanningTurn =
  | { role: 'user'; text: string; attachments?: ImageAttachment[] }
  | { role: 'assistant'; text?: string; toolCall?: IdentifiedToolCall }
  | { role: 'tool_result'; toolCallId?: string; toolName: string; result: string }

export type ComplexityLevel = 'LOW' | 'HIGH'
export type AiProvider = 'gemini' | 'claude' | 'openai' | 'groq' | 'deepseek' | 'openrouter' | 'ollama' | 'custom_openai'

export type AgentToolName =
  | 'send_payment_qr'
  | 'take_order'
  | 'check_order_status'
  | 'apply_custom_discount'
  | 'accept_quotation'
  | 'search_products'
  | 'check_stock'
  | 'check_available_slots'
  | 'book_appointment'
  | 'reschedule_booking'
  | 'check_booking'
  | 'cancel_booking'
  | 'check_kiwmee_slots'
  | 'send_kiwmee_booking_link'
  | 'check_hr_attendance'
  | 'check_hr_leave_quota'
  | 'send_hr_checkin_link'
  | 'calculate_shipping'
  | 'save_lead'
  | 'update_customer_note'
  | 'add_customer_tag'
  | 'update_customer_preference'
  | 'get_customer_history'
  | 'check_loyalty_points'
  | 'search_knowledge_base'
  | 'get_active_promotions'
  | 'create_quotation'
  | 'create_official_letter'
  | 'request_human_agent'
  | 'transfer_to_agent'
  | 'schedule_followup'

export interface AgentToolCall {
  name: AgentToolName
  args: Record<string, any>
}

/**
 * A tool call plus the provider's own id for it (required to send the
 * matching tool result back on the next planning-loop turn). `thoughtSignature`
 * is Gemini-only (opaque per-functionCall reasoning-continuity token Gemini
 * 3.6 attaches — must be echoed back on the same functionCall part on the
 * next turn or Gemini 400s with "missing a thought_signature"); other
 * providers just never set it.
 */
export type IdentifiedToolCall = AgentToolCall & { id?: string; thoughtSignature?: string }

/** One provider step. Exported so an eval harness can script or record the same shape the loop consumes. */
export interface ModelStepResult {
  text: string
  toolCall?: IdentifiedToolCall
  usage?: AgentUsage
  truncated?: boolean
}

export type ModelCaller = (input: {
  systemInstruction: string
  turns: PlanningTurn[]
  toolNames: string[]
  step: number
}) => Promise<ModelStepResult | null>

export interface AgentUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  provider: AiProvider
  /** Cached input tokens (Claude prompt caching, Gemini cachedContentTokenCount). */
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

export interface AgentResult {
  text: string
  usage?: AgentUsage
  quotaExceeded?: boolean
  /** Messages (QR images, order confirmations, etc.) to push to the customer — tool execution now happens inside processSalesAgentChat's planning loop, so the caller (webhook route) just delivers these instead of dispatching tools itself. Always an array (empty if no tool ran). */
  immediateMessages: CustomerMessage[]
  /** Every tool actually executed this turn, in order — for future use by the Sales Workflow Engine (stage transitions) and debugging. Always an array. */
  toolCallsExecuted: AgentToolCall[]
  /** Delayed pushes (schedule_followup) — the engine has no channel access to set its own setTimeout, so the caller (webhook route) does it. Always an array. */
  scheduledMessages: { delayMs: number; message: CustomerMessage; productName?: string; reason?: string }[]
  /** Catalog rows from search_products / check_stock. Channels render one carousel from this list. */
  productsData?: any[]
  /** Active sales stage computed at the end of the turn (greeting, discovery, showcase, closing, post_sale). */
  salesStage?: SalesStage
  /** Heuristic response confidence (0-1) used by the Phase 0 skill data pipeline. */
  ai_confidence?: number
  /** Detected user intent — used by Phase 0 skill data pipeline. */
  intent?: string
  /** Present only for a shadow replay. The draft is the model text before grounding replaces it. */
  shadowTrace?: {
    draft: string
    evidenceTexts: string[]
    chunks: EvidenceChunk[]
    toolCalls: { name: string; args?: Record<string, unknown> }[]
  }
}

/**
 * Bounded multi-step tool loop. Most messages resolve in a single step
 * (identical behavior to before this existed); a message like
 * "มีเสื้อยืดไซส์ L ไหม ถ้ามีเอา 2 ตัว" can chain
 * search_products/check_stock -> take_order in one customer turn.
 */
export const MAX_PLANNING_STEPS = 6

export function planningStepLimit(state: { maxSteps?: number }): number {
  const requested = state.maxSteps
  if (!requested || requested < 1) return MAX_PLANNING_STEPS
  return Math.min(MAX_PLANNING_STEPS, Math.floor(requested))
}

/**
 * Output-token ceiling per provider call. Deliberately generous because
 * Gemini 3.x bills its internal reasoning against this same budget: at the
 * previous 1024 a single booking turn could burn most of the budget thinking
 * and return a reply truncated mid-sentence (observed live). Thai also
 * tokenizes poorly — a normal confirmation message costs far more tokens
 * here than the equivalent English one.
 */
export const MAX_OUTPUT_TOKENS = 4096

/**
 * Legacy ceilings from when every knowledge row was loaded into the prompt.
 * Retrieval now sends only the chunks that match the message (about 6,000
 * characters) and leaves the rest to search_knowledge_base.
 */
export const KNOWLEDGE_INLINE_MAX_ITEMS = 150
export const KNOWLEDGE_INLINE_MAX_CHARS = 50000

/**
 * The whole system prompt is resent on every planning step, so per-message
 * context is capped: a long bot reply (product lists, order summaries) in the
 * history or a pasted product description otherwise rides along several times
 * per customer message. The full text stays in the database and the tools.
 */
export const HISTORY_LINE_MAX_CHARS = 500
export const PRODUCT_DESCRIPTION_MAX_CHARS = 150

function clipForPrompt(text: string | null | undefined, max: number): string {
  const t = String(text || '')
  return t.length > max ? `${t.slice(0, max)}…` : t
}

/**
 * Everything a planning step needs, carried across steps so the webhook
 * route can pause after step 0 (to send a LINE ack once it knows the plan
 * needs more than one AI call) and resume the rest in the background — the
 * same reply-then-push-later shape `verifySlipAndNotify` already uses for
 * slip verification, just applied to multi-step planning instead.
 */
export interface PlanningState {
  shop: any
  conversationId: string
  salesStage: SalesStage
  isFirstCustomerTurn: boolean
  /** Language of the customer's message, so the strings the system writes itself match the language the model is replying in. */
  language: CustomerLanguage
  turns: PlanningTurn[]
  /** Index of the step about to run (0-based) — callers own incrementing this between steps. */
  step: number
  routing: ReturnType<typeof classifyMessageComplexity>
  executor: ToolExecutor
  toolCtx: ToolExecutionContext
  staticSystemPrompt: string
  dynamicSystemPrompt: string
  systemInstruction: string
  modelName: string
  geminiKey: string
  claudeKey: string
  openAiKey: string
  allUsage: AgentUsage[]
  immediateMessages: CustomerMessage[]
  toolCallsExecuted: AgentToolCall[]
  scheduledMessages: { delayMs: number; message: CustomerMessage; productName?: string; reason?: string }[]
  productsData?: any[]
  /** Catalog rows (with images) for cards when the reply names products without a catalog tool */
  cardCatalog?: any[]
  /** This turn is on GEMINI_MODEL_LITE; a draft that fails grounding is retried on mainModelName */
  liteActive?: boolean
  mainModelName?: string
  escalated?: boolean
  /** The turns the planning loop started from, for a retry on the main model */
  initialTurns?: PlanningTurn[]
  lastProviderError?: string
  isPlayground?: boolean
  /** The shop runs on its own AI key only (no platform fallback) */
  byok?: boolean
  byokProvider?: ShopAiProvider
  byokKey?: string
  byokModel?: string
  byokBaseUrl?: string
  /** Chunks and shop text the grounding check may quote. Tool results are appended as the plan runs. */
  groundingChunks: EvidenceChunk[]
  groundingTexts: string[]
  groundingCatalog?: Pick<CatalogFact, 'id' | 'name' | 'price'>[]
  /** The shop's business hours. Opening-hours claims are checked against this and the knowledge chunks only. */
  groundingHoursText?: string
  /** The customer's earlier messages, for quantities a total in the reply depends on. */
  groundingRecentCustomerText?: string
  /** Set only by tests and the live eval runner. Production leaves this empty. */
  modelCaller?: ModelCaller
  /** Shadow replay: no channel send, no shop writes, shorter tool loop. */
  shadowReplay?: boolean
  maxSteps?: number
  /** Shared across provider fallbacks during the optional text-only correction. */
  replyCorrectionDeadline?: AbortSignal
  /** The shop turned on the finish check (finishCheck.ts): judge the draft, maybe do one more read-only pass */
  finishCheck?: boolean
  /**
   * Phase 1.1 call-center intelligence (callCenterSupport.ts): how frustrated the
   * customer is this turn (0-3). Level 2 shapes the reply (Empathy First),
   * Level 3 forces a handover to a human with a case summary.
   */
  frustration?: FrustrationResult
  /** The customer's earlier turns this turn was judged against (for the handover summary) */
  frustrationHistory?: string[]
  /** The customer's checklist from earlier messages, as stored on the conversation */
  salesChecklist?: SalesChecklist | null
  /** The recent chat as the reply prompt shows it, for the finish check */
  historyText?: string
  /**
   * Set during the finish check's extra pass, when a usable draft already exists: a failed
   * or cut-off step returns no text (the draft is sent) instead of handing the chat to the admin.
   */
  softFail?: boolean
}

export type PlanningStart =
  | { done: true; result: AgentResult }
  | { done: false; state: PlanningState }

type ProviderStepResult = ModelStepResult

// ─────────────────────────────────────────────────────────────────────────────
// Master Tool List (36 Tools) — OpenAI format (canonical)
// ─────────────────────────────────────────────────────────────────────────────

const MASTER_TOOLS = [
  // ── 💳 Payment ──────────────────────────────────────────────────────────────
  {
    name: 'send_payment_qr',
    description: 'ส่ง QR Code PromptPay ของออเดอร์ที่รอชำระ (หรือมัดจำการจอง) ให้ลูกค้าสแกนจ่าย ยอดเงินระบบดึงจากออเดอร์เอง เรียกได้ทันทีเมื่อลูกค้าขอ QR/ขอวิธีโอน โดยไม่ต้องถามเลขออเดอร์ ถ้ายังไม่มีออเดอร์ระบบจะบอกให้ take_order ก่อน',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'เลขที่ออเดอร์ เช่น ORD-123456 ไม่ต้องถามลูกค้า ถ้าไม่ระบุระบบใช้ออเดอร์ที่รอชำระล่าสุดของลูกค้ารายนี้เอง' },
        amount: { type: 'number', description: 'ยอดที่คาดว่าต้องชำระ (ใช้เทียบเท่านั้น ระบบใช้ยอดจากออเดอร์จริง)' },
      },
      required: [],
    },
  },
  {
    name: 'apply_custom_discount',
    description: 'ให้ส่วนลดกับออเดอร์ที่รอชำระของลูกค้าเพื่อปิดการขาย ระบบจำกัดไม่เกินเพดานที่ร้านตั้งไว้ และให้ได้ครั้งเดียวต่อออเดอร์ ต้องมีออเดอร์ (take_order) ก่อน',
    parameters: {
      type: 'object',
      properties: {
        discount_amount: { type: 'number', description: 'จำนวนเงินที่ขอลดให้ (บาท) ระบบจะลดไม่เกินเพดานของร้าน' },
        reason: { type: 'string', description: 'เหตุผลที่ให้ส่วนลด' },
      },
      required: ['discount_amount', 'reason'],
    },
  },
  {
    name: 'accept_quotation',
    description: 'เมื่อลูกค้ายืนยันตกลงตามใบเสนอราคาที่ออกให้ในแชทนี้ ให้เรียกเพื่อสร้างออเดอร์จากใบเสนอราคาตามยอดในเอกสาร จากนั้นเรียก send_payment_qr',
    parameters: {
      type: 'object',
      properties: {
        quotation_no: { type: 'string', description: 'เลขที่ใบเสนอราคา เช่น QT-20261017-1234 (ถ้าไม่ระบุ ใช้ใบล่าสุดของแชทนี้)' },
        payment_method: { type: 'string', description: 'วิธีชำระเงิน เช่น โอนเงิน' },
      },
      required: [],
    },
  },
  {
    name: 'create_quotation',
    description: 'สร้างใบเสนอราคา (Quotation) และส่ง Link ให้ลูกค้า',
    parameters: {
      type: 'object',
      properties: {
        customer_name: { type: 'string', description: 'ชื่อลูกค้า' },
        customer_phone: { type: 'string', description: 'เบอร์โทรศัพท์ลูกค้า (ถ้ามี)' },
        customer_address: { type: 'string', description: 'ที่อยู่ลูกค้า (ถ้ามี)' },
        items: {
          type: 'array',
          description: 'รายการสินค้าหรือแพ็กเกจที่ต้องการออกใบเสนอราคา',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'ชื่อสินค้าหรือแพ็กเกจตามแคตตาล็อกของร้าน' },
              qty: { type: 'number', description: 'จำนวน เช่น 1' },
              price: { type: 'number', description: 'ราคาต่อหน่วย (บาท)' },
            },
            required: ['name', 'qty', 'price'],
          },
        },
      },
      required: ['customer_name', 'items'],
    },
  },
  {
    name: 'create_official_letter',
    description: 'ร่างและสร้างหนังสือราชการภายนอก (ตามระเบียบงานสารบรรณ) มีตราครุฑ พร้อมออกลิงก์ดู A4 และดาวน์โหลดไฟล์ Word (.docx) สำเร็จรูป',
    parameters: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'เรื่องของหนังสือราชการ เช่น ขอความอนุเคราะห์วิทยากรบรรยาย' },
        recipient: { type: 'string', description: 'เรียน (ตำแหน่งหรือชื่อผู้รับหนังสือ เช่น อธิบดีกรมส่งเสริมการเกษตร)' },
        department: { type: 'string', description: 'ชื่อส่วนราชการ/หน่วยงานเจ้าของหนังสือ (ถ้ามี)' },
        body_facts: { type: 'string', description: 'ภาคเหตุ (ด้วย... หรือ ตามที่...)' },
        body_purpose: { type: 'string', description: 'ภาคประสงค์หรือข้อพิจารณา (ในการนี้...)' },
        body_conclusion: { type: 'string', description: 'ภาคสรุป (จึงเรียนมาเพื่อโปรดพิจารณา...)' },
        signatory_name: { type: 'string', description: 'ชื่อผู้ลงนาม เช่น (นายสมชาย ใจดี)' },
        signatory_position: { type: 'string', description: 'ตำแหน่งผู้ลงนาม เช่น ผู้อำนวยการสำนักบริหารกลาง' },
        reference_to: { type: 'string', description: 'อ้างถึง (ถ้ามี)' },
        enclosures: { type: 'string', description: 'สิ่งที่ส่งมาด้วย (ถ้ามี)' },
      },
      required: ['subject', 'recipient', 'body_facts'],
    },
  },

  // ── 🛒 Order ─────────────────────────────────────────────────────────────────
  {
    name: 'take_order',
    description: 'สรุปและสร้างออเดอร์ใหม่เมื่อลูกค้าให้ข้อมูลครบถ้วนและตกลงซื้อแล้ว ระบบคำนวณราคา ค่าส่ง และตรวจสต๊อกจากข้อมูลร้านเอง ให้ใช้ชื่อสินค้าตามที่ search_products คืนมา ถ้าลูกค้าสั่งหลายสินค้า ให้ใส่ทุกรายการใน items ในออเดอร์เดียว (ห้ามแยกเป็นหลายออเดอร์)',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'ชื่อลูกค้า' },
        phone: { type: 'string', description: 'เบอร์โทรติดต่อ' },
        items: {
          type: 'array',
          description: 'รายการสินค้าทั้งหมดที่ลูกค้าสั่งในออเดอร์นี้ (สินค้าเดียวก็ใส่ 1 รายการ)',
          items: {
            type: 'object',
            properties: {
              product: { type: 'string', description: 'ชื่อสินค้า' },
              qty: { type: 'number', description: 'จำนวน' },
              variants: { type: 'string', description: 'สี, ขนาด หรือตัวเลือกอื่นๆ ถ้าไม่มีใส่ "-"' },
            },
            required: ['product', 'qty'],
          },
        },
        address: { type: 'string', description: 'ที่อยู่จัดส่งครบถ้วน' },
        payment_method: { type: 'string', description: 'วิธีชำระเงินที่ร้านเปิดอยู่ เช่น โอนเงิน หรือพร้อมเพย์ ห้ามใส่เก็บปลายทางถ้าพรอมต์บอกว่าร้านไม่เปิด COD' },
        total_price: { type: 'number', description: 'ยอดรวมทั้งหมดที่ต้องชำระ (บาท)' },
        tax_invoice: { type: 'string', description: 'ต้องการใบกำกับภาษีหรือไม่' },
      },
      required: ['name', 'phone', 'items', 'address', 'payment_method', 'total_price'],
    },
  },
  {
    name: 'check_order_status',
    description: 'ตรวจสอบสถานะออเดอร์ การชำระเงิน และเลขพัสดุของลูกค้าในแชทนี้ ใช้เมื่อลูกค้าถามว่าของส่งหรือยัง ถึงไหนแล้ว หรือขอเลขพัสดุ ถ้าลูกค้าไม่ได้บอกเลขออเดอร์ ให้เรียกโดยไม่ใส่ order_id จะได้ออเดอร์ล่าสุดของลูกค้าคนนี้',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'รหัสออเดอร์ เช่น ORD-000123 (ไม่บังคับ)' },
      },
      required: [],
    },
  },
  {
    name: 'calculate_shipping',
    description: 'คำนวณอัตราค่าจัดส่งตามจังหวัดปลายทางจากข้อมูลร้าน ตอบค่าส่งตามผลเครื่องมือเท่านั้น ถ้าไม่มีอัตรา ห้ามเดา ให้เรียก request_human_agent',
    parameters: {
      type: 'object',
      properties: {
        province: { type: 'string', description: 'จังหวัดปลายทาง' },
        weight_kg: { type: 'number', description: 'น้ำหนักพัสดุ (กิโลกรัม) ถ้ามี' },
      },
      required: ['province'],
    },
  },

  // ── 📦 Product ────────────────────────────────────────────────────────────────
  {
    name: 'search_products',
    description: 'ค้นหาสินค้าจากฐานข้อมูลจริง ใช้เมื่อลูกค้าถามสินค้า ราคา หรือสต็อก บอกราคาและจำนวนได้เฉพาะรายการที่เครื่องมือหรือแคตตาล็อกมี ห้ามเดาราคา',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'คำค้นหาเฉพาะ เช่น "ชุดนอน" "สีชมพู" หรือชื่อสินค้า ถ้าลูกค้าถามกว้างๆ ว่ามีสินค้าอะไรบ้างให้เว้นว่างเพื่อแสดงรายการทั้งหมด' },
        category: { type: 'string', description: 'หมวดหมู่สินค้า (optional)' },
        max_price: { type: 'number', description: 'ราคาสูงสุดที่ลูกค้ารับได้ (บาท, optional)' },
        limit: { type: 'number', description: 'จำนวนสินค้าที่ต้องการ (default 5, max 10)' },
      },
    },
  },
  {
    name: 'check_stock',
    description: 'ตรวจสอบจำนวนสต็อกสินค้า real-time เพื่อป้องกันแนะนำสินค้าที่หมด',
    parameters: {
      type: 'object',
      properties: {
        product_name: { type: 'string', description: 'ชื่อสินค้าที่ต้องการเช็ค สามารถใช้ชื่อย่อได้' },
      },
      required: ['product_name'],
    },
  },

  // ── 📅 Booking ───────────────────────────────────────────────────────────────
  {
    name: 'check_available_slots',
    description: 'ตรวจสอบเวลาว่างสำหรับจองคิว ต้องเรียกก่อน book_appointment เสมอ',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'วันที่ต้องการเช็ค เช่น "พรุ่งนี้" "วันศุกร์" "15/07/2025"' },
        service: { type: 'string', description: 'ชื่อบริการที่ต้องการจอง ถ้าลูกค้าไม่ได้ระบุ ให้ใช้แม่แบบจองหลักของร้าน' },
        time: { type: 'string', description: 'เวลาที่ลูกค้าถามหรืออยากจอง เช่น 18:00 ใช้เพื่อตรวจว่าตรงกับรอบจริงหรือไม่' },
        guest_count: { type: 'number', description: 'จำนวนคน/จำนวนที่นั่งที่ต้องการจอง ถ้าเป็นร้านอาหารหรือคลาส' },
        resource: { type: 'string', description: 'ช่าง โต๊ะ ห้อง โซน หรือทรัพยากรที่ลูกค้าต้องการ ถ้ามี' },
      },
      required: [],
    },
  },
  {
    name: 'book_appointment',
    description: 'จองคิวรับบริการ (ต้องเรียก check_available_slots ก่อนเสมอ)',
    parameters: {
      type: 'object',
      properties: {
        service: { type: 'string', description: 'ชื่อบริการที่ต้องการจอง' },
        date: { type: 'string', description: 'วันที่จอง (DD/MM/YYYY)' },
        time: { type: 'string', description: 'เวลาที่จอง เช่น 10:00, 14:30' },
        name: { type: 'string', description: 'ชื่อลูกค้า' },
        phone: { type: 'string', description: 'เบอร์โทรติดต่อ' },
        deposit_amount: { type: 'number', description: 'ค่ามัดจำ (ถ้ามี)' },
        guest_count: { type: 'number', description: 'จำนวนคน/จำนวนที่นั่ง เช่น จองโต๊ะ 4 คน' },
        resource: { type: 'string', description: 'ช่าง โต๊ะ ห้อง โซน หรือทรัพยากรที่ลูกค้าเลือก' },
        booking_type: { type: 'string', description: 'ประเภทการจอง เช่น service, table, queue, class, consultation' },
        note: { type: 'string', description: 'หมายเหตุเพิ่มเติม' },
      },
      required: ['service', 'date', 'time', 'name', 'phone'],
    },
  },
  {
    name: 'reschedule_booking',
    description: 'เลื่อนคิวจองบริการเป็นวัน/เวลาใหม่ ให้ AI ดำเนินการเองเหมือนเปิดสมุดจอง: ใช้ booking_id ถ้ามี หรือใช้ชื่อ/เบอร์/วันเวลาเดิมเพื่อค้นหารายการ แล้วอัปเดตด้วยเครื่องมือนี้ ห้ามโอนให้ BookingAgent สำหรับงานปกติ',
    parameters: {
      type: 'object',
      properties: {
        booking_id: { type: 'string', description: 'รหัสคิวเดิม เช่น BK-000123' },
        query: { type: 'string', description: 'ชื่อ เบอร์โทร เลขที่การจอง หรือข้อมูลเดิมสำหรับค้นหารายการจอง' },
        name: { type: 'string', description: 'ชื่อลูกค้าที่ใช้จองเดิม' },
        phone: { type: 'string', description: 'เบอร์โทรที่ใช้จองเดิม' },
        date: { type: 'string', description: 'วันจองเดิม ถ้าทราบ' },
        time: { type: 'string', description: 'เวลาจองเดิม ถ้าทราบ' },
        new_date: { type: 'string', description: 'วันที่ใหม่ (DD/MM/YYYY)' },
        new_time: { type: 'string', description: 'เวลาใหม่ เช่น 10:00' },
      },
      required: ['new_date', 'new_time'],
    },
  },
  {
    name: 'check_booking',
    description: 'ตรวจสอบ/เปิดดูสมุดจอง ค้นได้ด้วย booking_id, booking_no, ชื่อ, เบอร์โทร, วัน หรือเวลา ใช้ก่อนเลื่อน/ยกเลิกถ้ายังไม่แน่ใจรายการ',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'ชื่อ เบอร์โทร เลขที่การจอง หรือคำค้นหาอื่น ๆ' },
      },
      required: [],
    },
  },
  {
    name: 'cancel_booking',
    description: 'ยกเลิกการจองนัดหมาย ให้ AI ดำเนินการเองจากสมุดจอง: ใช้ booking_id ถ้ามี หรือใช้ชื่อ/เบอร์/วันเวลาเดิมเพื่อค้นหารายการ ห้ามโอนให้ BookingAgent สำหรับงานปกติ',
    parameters: {
      type: 'object',
      properties: {
        booking_id: { type: 'string', description: 'Booking ID ที่ต้องการยกเลิก' },
        query: { type: 'string', description: 'ชื่อ เบอร์โทร เลขที่การจอง หรือข้อมูลเดิมสำหรับค้นหารายการจอง' },
        name: { type: 'string', description: 'ชื่อลูกค้าที่ใช้จอง' },
        phone: { type: 'string', description: 'เบอร์โทรที่ใช้จอง' },
        date: { type: 'string', description: 'วันจองเดิม ถ้าทราบ' },
        time: { type: 'string', description: 'เวลาจองเดิม ถ้าทราบ' },
        reason: { type: 'string', description: 'เหตุผลที่ยกเลิก (optional)' },
      },
      required: [],
    },
  },
  {
    name: 'check_kiwmee_slots',
    description: 'เช็กเวลาว่างสดจากระบบจองคิว Kiwmee สำหรับสาขาและวันที่ต้องการ',
    parameters: {
      type: 'object',
      properties: {
        branch_slug: { type: 'string', description: 'slug ของสาขาใน Kiwmee (ดูจากข้อมูลสาขาในระบบ)' },
        date: { type: 'string', description: 'วันที่ต้องการเช็ก รูปแบบ YYYY-MM-DD เช่น 2026-12-15' },
        offering_id: { type: 'string', description: 'รหัสบริการ (offeringId) ถ้าลูกค้าเลือกบริการแล้ว' },
      },
      required: ['branch_slug', 'date'],
    },
  },
  {
    name: 'send_kiwmee_booking_link',
    description: 'ส่งการ์ดปุ่มกดจองคิว Kiwmee LIFF ให้ลูกค้ากดเข้าไปจองด้วยตัวเอง (ห้ามจองลง DealMee เอง)',
    parameters: {
      type: 'object',
      properties: {
        branch_slug: { type: 'string', description: 'slug ของสาขาใน Kiwmee ถ้าลูกค้าระบุสาขา' },
        note: { type: 'string', description: 'ข้อความแนะนำสั้น ๆ บนการ์ด เช่น แนะนำแพ็กเกจหรือเวลาที่ลูกค้าสนใจ' },
      },
      required: [],
    },
  },
  {
    name: 'check_hr_attendance',
    description: 'เช็กประวัติเวลาเข้า-ออกงานของพนักงานที่กำลังทักแชทอยู่จากระบบลงเวลา HR ภายนอก',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'วันที่ต้องการเช็ก รูปแบบ YYYY-MM-DD (ไม่ระบุ = วันนี้)' },
      },
      required: [],
    },
  },
  {
    name: 'check_hr_leave_quota',
    description: 'เช็กวันลาคงเหลือ (ลาป่วย ลากิจ ลาพักร้อน) ของพนักงานที่กำลังทักแชทอยู่จากระบบ HR ภายนอก',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'send_hr_checkin_link',
    description: 'ส่งการ์ดปุ่มกดเปิดหน้าลงเวลาเข้า-ออกงาน LIFF ให้พนักงาน',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'ข้อความสั้น ๆ บนการ์ด (ไม่บังคับ)' },
      },
      required: [],
    },
  },

  // ── 👤 Customer ───────────────────────────────────────────────────────────────
  {
    name: 'save_lead',
    description: 'บันทึกข้อมูลลูกค้าที่สนใจสินค้าแต่ยังไม่ตัดสินใจซื้อ เพื่อ Follow-up ภายหลัง',
    parameters: {
      type: 'object',
      properties: {
        product_name: { type: 'string', description: 'สินค้าที่ลูกค้าสนใจ' },
        customer_name: { type: 'string', description: 'ชื่อลูกค้า (ถ้าทราบ)' },
      },
      required: ['product_name'],
    },
  },
  {
    name: 'update_customer_note',
    description: 'บันทึกข้อมูลสำคัญเกี่ยวกับลูกค้า เช่น ความชอบ โรคประจำตัว ข้อมูลพิเศษ เพื่อปรับปรุงบริการครั้งต่อไป',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'ข้อมูลที่ต้องการบันทึก เช่น "ชอบสีชมพู" "แพ้สีเอียน"' },
      },
      required: ['note'],
    },
  },
  {
    name: 'add_customer_tag',
    description: 'ติด Tag ให้ลูกค้าเพื่อจัดกลุ่มอัตโนมัติ เช่น VIP, Wholesale, Complain',
    parameters: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'ชื่อ Tag เช่น "VIP" "Wholesale" "ลูกค้าประจำ"' },
      },
      required: ['tag'],
    },
  },
  {
    name: 'get_customer_history',
    description: 'ดูประวัติการซื้อและออเดอร์เก่าของลูกค้ารายนี้ เพื่อให้บริการส่วนตัวมากขึ้น',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'check_loyalty_points',
    description: 'เช็คคะแนนสะสม (Loyalty Points) หรือยอดซื้อสะสมของลูกค้ารายนี้',
    parameters: { type: 'object', properties: {}, required: [] },
  },

  // ── 🧠 Knowledge ──────────────────────────────────────────────────────────────
  {
    name: 'search_knowledge_base',
    description: 'ค้นคลังความรู้ของร้าน ทั้งคำถาม-คำตอบที่ร้านเขียนและเนื้อหาไฟล์ที่อัปโหลด เรียกก่อนตอบนโยบาย การจัดส่ง โปรโมชั่นที่ไม่อยู่ในแคตตาล็อก สเปก เวลาทำการ หรือรายละเอียดที่ search_products ไม่ได้ให้ ห้ามใช้แทน search_products หรือ check_stock สำหรับราคาและจำนวนคงเหลือ ถ้าไม่พบ ห้ามเดา ให้เรียก request_human_agent',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'คำถามหรือข้อความที่ต้องการค้นหา' },
      },
      required: ['query'],
    },
  },

  // ── 🎁 Promotions ──────────────────────────────────────────────────────────────
  {
    name: 'get_active_promotions',
    description: 'ดึงโปรโมชั่นที่ร้านเปิดอยู่ พูดถึงส่วนลดหรือของแถมได้เฉพาะรายการที่เครื่องมือคืนมา ห้ามแต่งโปรโมชั่นเอง',
    parameters: { type: 'object', properties: {}, required: [] },
  },

  // ── 🙋 Escalation ─────────────────────────────────────────────────────────────
  {
    name: 'request_human_agent',
    description: 'เรียกแอดมิน/เจ้าของร้านเข้ามาดูแลแชท เมื่อ AI ไม่สามารถช่วยได้ ลูกค้าต้องการพูดคุยกับคน หรือลูกค้าสนใจสินค้าที่แอดมินต้องปิดการขายเอง (ใส่ชื่อ เบอร์ และสิ่งที่สนใจถ้ามี แอดมินจะได้รับแจ้งทาง LINE ทันที)',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'เหตุผลที่ต้องการ Human Agent' },
        urgency: { type: 'string', description: 'urgent หรือ normal' },
        case_summary: { type: 'string', description: 'สรุปเคส 4 บรรทัด ให้แอดมินอ่านเข้าใจทันทีโดยไม่ต้องไล่อ่านทั้งแชท: ปัญหา / เกิดอะไรขึ้นก่อนหน้า / อารมณ์ลูกค้า / ช่องทางติดต่อ — ใส่เมื่อลูกค้ามีปัญหาหรือโกรธ' },
        customer_name: { type: 'string', description: 'ชื่อลูกค้า (ถ้าลูกค้าให้มา)' },
        phone: { type: 'string', description: 'เบอร์โทรหรือช่องทางติดต่อของลูกค้า (ถ้าลูกค้าให้มา)' },
        interest: { type: 'string', description: 'สิ่งที่ลูกค้าสนใจ เช่น สินค้า แพ็กเกจ จำนวน งบประมาณ' },
      },
      required: ['reason'],
    },
  },
  {
    name: 'transfer_to_agent',
    description: 'โอนสายให้ Agent แผนกอื่นเมื่อเจตนาลูกค้าเปลี่ยน เช่น จาก Sales ไป Support หรือ Booking',
    parameters: {
      type: 'object',
      properties: {
        target_agent: { type: 'string', description: 'SalesAgent, BookingAgent, หรือ SupportAgent' },
        reason: { type: 'string', description: 'เหตุผลที่โอนสาย' },
      },
      required: ['target_agent', 'reason'],
    },
  },

  // ── 📅 Follow-up ──────────────────────────────────────────────────────────────
  {
    name: 'schedule_followup',
    description: 'ตั้งเวลาให้ระบบทักหาลูกค้าอัตโนมัติ เมื่อลูกค้าบอกจะคิดก่อนหรือต้องการเวลาตัดสินใจ',
    parameters: {
      type: 'object',
      properties: {
        delay_minutes: { type: 'number', description: 'จำนวนนาทีที่รอก่อนทักกลับ เช่น 30, 60, 120' },
        reason: { type: 'string', description: 'เหตุผล: general (ติดตามทั่วไป) หรือ back_in_stock (แจ้งเตือนเมื่อสินค้ามา)' },
        product_name: { type: 'string', description: 'ชื่อสินค้าที่ลูกค้าสอบถาม (ใช้เมื่อ reason=back_in_stock)' },
      },
      required: ['delay_minutes', 'reason'],
    },
  },

  // ── ✨ NEW Tools (Added in dealmee-saas-web) ────────────────────────────────────
]

// ─────────────────────────────────────────────────────────────────────────────
// Convert MASTER_TOOLS → Provider-specific format
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Gemini: functionDeclarations. The current generateContent API expects
 * standard lowercase JSON-Schema type strings ("object", "string", ...) —
 * same as what Claude/OpenAI already accept in MASTER_TOOLS as authored.
 * An earlier version of this code uppercased them (matching an older
 * Gemini SDK convention), which the live API now rejects wholesale with a
 * 400 INVALID_ARGUMENT on every function declaration in the request.
 */
function toGeminiTools(tools: typeof MASTER_TOOLS) {
  return [
    {
      // Gemini also rejects any declaration with type:"object" and an empty
      // properties map, so no-argument tools must omit `parameters` entirely
      // rather than send `{ type: 'object', properties: {}, required: [] }`.
      functionDeclarations: tools.map((t) => {
        const hasProperties = Object.keys(t.parameters?.properties || {}).length > 0
        return {
          name: t.name,
          description: t.description,
          ...(hasProperties ? { parameters: t.parameters } : {}),
        }
      }),
    },
  ]
}

/** Claude: tools with input_schema and Prompt Caching enabled on the last tool */
function toClaudeTools(tools: typeof MASTER_TOOLS) {
  return tools.map((t, index) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
    ...(index === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
  }))
}

/** OpenAI: tools array with type: 'function' wrapper */
function toOpenAITools(tools: typeof MASTER_TOOLS) {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }))
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool Groups (mirroring original toolDefinitions.js)
// ─────────────────────────────────────────────────────────────────────────────

const SALES_TOOL_NAMES: AgentToolName[] = [
  'search_products', 'check_stock', 'get_active_promotions', 'apply_custom_discount', 'calculate_shipping',
  'take_order', 'create_quotation', 'accept_quotation', 'create_official_letter', 'send_payment_qr',
  'save_lead', 'update_customer_note', 'add_customer_tag', 'get_customer_history', 'check_loyalty_points',
  'schedule_followup', 'request_human_agent', 'transfer_to_agent', 'search_knowledge_base',
]

const BOOKING_TOOL_NAMES: AgentToolName[] = [
  'check_available_slots', 'book_appointment', 'reschedule_booking', 'check_booking', 'cancel_booking',
  'get_active_promotions', 'update_customer_note', 'send_payment_qr', 'search_knowledge_base',
]

const SUPPORT_TOOL_NAMES: AgentToolName[] = [
  'check_order_status', 'search_knowledge_base', 'request_human_agent', 'update_customer_note', 'add_customer_tag',
  'transfer_to_agent',
]

const GENERAL_TOOL_NAMES: AgentToolName[] = [
  'search_knowledge_base', 'request_human_agent', 'transfer_to_agent', 'search_products', 'check_stock',
  'get_active_promotions', 'create_quotation', 'accept_quotation', 'create_official_letter',
]

const ROUTED_TOOL_NAMES: AgentToolName[] = [
  ...new Set<AgentToolName>([
    ...SALES_TOOL_NAMES,
    ...BOOKING_TOOL_NAMES,
    ...SUPPORT_TOOL_NAMES,
    ...GENERAL_TOOL_NAMES,
    'check_kiwmee_slots',
    'send_kiwmee_booking_link',
    'check_hr_attendance',
    'check_hr_leave_quota',
    'send_hr_checkin_link',
  ]),
]

// Offered on every message whatever the intent guess: keyword routing missed plain
// requests like "ขอ QR หน่อย" or "สั่งออเดอร์ 2 ชิ้น", leaving the model without the
// tool it needed and free to type totals or account numbers itself.
const CORE_SALES_TOOL_NAMES: AgentToolName[] = [
  'search_products', 'check_stock', 'take_order', 'send_payment_qr', 'accept_quotation',
  'apply_custom_discount', 'create_quotation', 'calculate_shipping',
  'search_knowledge_base', 'request_human_agent',
]

function filterTools(names: AgentToolName[]) {
  const wanted = new Set<string>([...names, ...CORE_SALES_TOOL_NAMES])
  return MASTER_TOOLS.filter((t) => wanted.has(t.name))
}

const CATALOG_TOOL_NAMES = new Set<string>(['search_products', 'check_stock'])
const KIWMEE_TOOL_NAMES = new Set<string>(['check_kiwmee_slots', 'send_kiwmee_booking_link'])
const HR_BRIDGE_TOOL_NAMES = new Set<string>(['check_hr_attendance', 'check_hr_leave_quota', 'send_hr_checkin_link'])
const INTERNAL_BOOKING_TOOL_NAMES = new Set<string>(BOOKING_TOOL_NAMES.filter((name) =>
  ['check_available_slots', 'book_appointment', 'reschedule_booking', 'check_booking', 'cancel_booking'].includes(name)
))

/**
 * Tools the model is allowed to see for this shop. Same filters as the planning
 * setup: Q&A-only keeps handoff and knowledge search, a free plan or an empty
 * catalog drops sales-automation tools, and an empty catalog drops catalog search.
 */
export function toolsOfferedForShop(
  shop: { features?: Record<string, unknown> | null; plan?: string | null; plan_key?: string | null; trial_expires_at?: string | null; plan_expires_at?: string | null },
  options?: { catalogEmpty?: boolean },
) {
  const features = (shop.features || {}) as Record<string, boolean>
  const qaOnly = features.assistant_qa_only === true
  const kiwmeeActive = isKiwmeeBridgeActive(shop)
  const hrBridgeActive = isHrBridgeActive(shop)
  let toolSet = filterTools(ROUTED_TOOL_NAMES)
  if (qaOnly) toolSet = MASTER_TOOLS.filter((tool) => qaToolAllowed(tool.name))
  const salesLocked = !salesAutomationEnabled(shop) || options?.catalogEmpty === true
  if (salesLocked) toolSet = toolSet.filter((tool) => !SALES_AUTOMATION_TOOLS.has(tool.name))
  // No products: searching the catalog can only answer "ไม่พบสินค้า", which the
  // model repeated to customers of shops whose offer lives in the knowledge base.
  if (options?.catalogEmpty === true) toolSet = toolSet.filter((tool) => !CATALOG_TOOL_NAMES.has(tool.name))
  if (kiwmeeActive) {
    toolSet = toolSet.filter((tool) => !INTERNAL_BOOKING_TOOL_NAMES.has(tool.name))
  } else {
    toolSet = toolSet.filter((tool) => !KIWMEE_TOOL_NAMES.has(tool.name))
  }
  if (!hrBridgeActive) {
    toolSet = toolSet.filter((tool) => !HR_BRIDGE_TOOL_NAMES.has(tool.name))
  }
  return toolSet
}

/** Blocks commerce tools in Q&A-only mode before they reach the dispatcher. */
export function guardQaOnlyExecutor(qaOnly: boolean, underlying: ToolExecutor): ToolExecutor {
  if (!qaOnly) return underlying
  return (name, args, context) => {
    if (!qaToolAllowed(name)) {
      throw new Error('This tool is disabled in Q&A-only mode')
    }
    return underlying(name, args, context)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// DealMee Brain Engine™: Complexity Classifier & Router
// ─────────────────────────────────────────────────────────────────────────────

// Negotiation/discount keywords — expanded per ROADMAP_AI_AGENT.md §4 step 1
// beyond the original narrow list, to catch more real phrasings without
// needing an extra AI call.
const NEGOTIATION_KEYWORDS = [
  'ลด', 'ส่วนลด', 'ลดได้ไหม', 'ลดอีกไหม', 'แถม', 'ของแถม',
  'แพง', 'แพงกว่า', 'เทียบ', 'ต่อรอง', 'โปรโมชั่นพิเศษ', 'ราคาส่ง', 'เหมา',
  'พอลดได้ไหม', 'ราคาพิเศษ', 'ซื้อเยอะลดไหม', 'งบไม่พอ', 'แพงไป', 'ลดหน่อย', 'ขอราคาพิเศษ',
]

// Hesitation and objection keywords — customer hesitation, quality/trust anxiety,
// fit/suitability concerns, or delivery worries that require consultative sales persuasion.
const HESITATION_AND_OBJECTION_KEYWORDS = [
  // Hesitation / Indecision
  'คิดดูก่อน', 'ขอดูก่อน', 'ยังไม่แน่ใจ', 'ไว้ค่อยดู', 'ดูก่อนนะ', 'ขอปรึกษา', 'ยังไม่ซื้อ', 'ขอคิดดู',
  // Quality / Trust / Safety
  'ของแท้ไหม', 'แท้ไหม', 'ดีจริงไหม', 'เห็นผลไหม', 'มีประกันไหม', 'ประกันกี่วัน', 'กลัวแพ้', 'แพ้ง่าย', 'ปลอดภัยไหม', 'มีอย', 'มีรีวิวไหม', 'น่าเชื่อถือไหม',
  // Suitability / Confusion
  'ใช้ยากไหม', 'เหมาะกับ', 'คนอ้วนใส่ได้ไหม', 'ไซส์ไหนดี', 'แนะนำหน่อย', 'สูตรไหนดี', 'เลือกไม่ถูก',
  // Delivery & Payment hesitation
  'ส่งกี่วัน', 'ส่งช้าไหม', 'ของจะพังไหม', 'กลัวไม่ตรงปก', 'มีเก็บเงินปลายทางไหม', 'เก็บปลายทางได้ไหม', 'กี่วันถึง',
]

/** Complexity score threshold at/above which a message is routed HIGH (high-persuasion model). */
export const HIGH_COMPLEXITY_THRESHOLD = 3

export interface ComplexityScoreInput {
  userQuery: string
  /** Prior customer messages in this conversation, most recent last. Optional — omit if unavailable (e.g. very first message). */
  recentCustomerMessages?: string[]
  /** From Customer Memory Graph: true if tagged VIP or total_spend exceeds the VIP threshold. */
  isVip?: boolean
}

/**
 * Pure, DB-free complexity scoring (ROADMAP_AI_AGENT.md §4 step 2) — unit
 * testable without touching the database or any AI provider. Replaces the
 * old binary "does this message contain a negotiation keyword" check with a
 * cumulative score, so nuance (message length, price figures, hesitation/objections,
 * negotiation signals earlier in the conversation, VIP status) can push a message over
 * the HIGH threshold even without an exact keyword match.
 */
export function computeComplexityScore({
  userQuery,
  recentCustomerMessages = [],
  isVip = false,
}: ComplexityScoreInput): number {
  const text = userQuery.toLowerCase().trim()
  let score = 0

  const matchedNegotiation = NEGOTIATION_KEYWORDS.filter((k) => containsThaiKeyword(text, k))
  const matchedObjections = HESITATION_AND_OBJECTION_KEYWORDS.filter((k) => containsThaiKeyword(text, k))
  
  // Combine unique matched triggers
  const uniqueMatches = Array.from(new Set([...matchedNegotiation, ...matchedObjections]))
  score += uniqueMatches.length * 2

  if (userQuery.trim().length > 100) score += 1
  if (/\d/.test(userQuery)) score += 1 // mentions a number (likely a price/quantity/size being discussed)

  for (const msg of recentCustomerMessages.slice(-3)) {
    const priorText = msg.toLowerCase()
    if (
      NEGOTIATION_KEYWORDS.some((k) => containsThaiKeyword(priorText, k)) ||
      HESITATION_AND_OBJECTION_KEYWORDS.some((k) => containsThaiKeyword(priorText, k))
    ) {
      score += 1
    }
  }

  if (isVip) score += 2 // VIP customers get the high-persuasion model even for plain-looking messages

  return score
}

export function classifyMessageComplexity(
  userQuery: string,
  options: { recentCustomerMessages?: string[]; isVip?: boolean } = {}
): {
  complexity: ComplexityLevel
  complexityScore: number
  toolSet: typeof MASTER_TOOLS
  reason: string
} {
  const complexityScore = computeComplexityScore({
    userQuery,
    recentCustomerMessages: options.recentCustomerMessages,
    isVip: options.isVip,
  })
  const isHighComplexity = complexityScore >= HIGH_COMPLEXITY_THRESHOLD

  // One tool set for every message: the shop's Gemini prompt cache holds the
  // tools, so a set chosen per message meant a separate cache (and separate
  // storage bill) for each kind of question. Unused declarations ride in the
  // cache at a tenth of the input price.
  const toolSet = filterTools(ROUTED_TOOL_NAMES)

  if (isHighComplexity) {
    return {
      complexity: 'HIGH',
      complexityScore,
      toolSet,
      reason: `Complexity score ${complexityScore} (>= ${HIGH_COMPLEXITY_THRESHOLD}) → High-persuasion routing`,
    }
  }

  return {
    complexity: 'LOW',
    complexityScore,
    toolSet,
    reason: `Complexity score ${complexityScore} (< ${HIGH_COMPLEXITY_THRESHOLD}) → Standard FAQ/product/booking/support query`,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Quota Enforcement (Phase 2 — Billing)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Checks whether a shop has used up its monthly AI messages. The limit comes
 * from the plan the shop is entitled to right now (src/lib/billing/planLimits.ts):
 * a trial's own allowance, Free once a trial or a paid plan has lapsed, and -1
 * (BYOK) for unlimited. Once the plan's allowance is used, each further message
 * takes one unit from a message add-on pack bought from the wallet.
 */
export interface QuotaStatus {
  planKey: string
  messagesUsed: number
  messageLimit: number // -1 = unlimited
  isUnlimited: boolean
  /** Units left in unexpired message add-on packs */
  addonMessagesRemaining: number
  isOverQuota: boolean
}

/**
 * Resolves a shop's current-period usage against its plan's message limit.
 * Shared by the webhook's quota gate and the dashboard/Chat Playground so
 * both always agree on the same numbers.
 */
export async function getQuotaStatus(shop: any): Promise<QuotaStatus> {
  const admin = createAdminClient()
  const { planKey, messages: messageLimit } = await getPlanLimits(shop)
  const isUnlimited = messageLimit === -1

  const period = getCurrentPeriod()
  const [{ data: usageRow }, addonMessagesRemaining] = await Promise.all([
    admin
      .from('usage_logs')
      .select('messages_used')
      .eq('shop_id', shop.id)
      .eq('period', period)
      .maybeSingle(),
    isUnlimited ? Promise.resolve(0) : getAddonRemaining(shop.id, 'messages'),
  ])

  const messagesUsed = usageRow ? Number(usageRow.messages_used) : 0

  return {
    planKey,
    messagesUsed,
    messageLimit,
    isUnlimited,
    addonMessagesRemaining,
    isOverQuota: !isUnlimited && messagesUsed >= messageLimit && addonMessagesRemaining <= 0,
  }
}

/**
 * Quota gate for one incoming message. Past the plan's allowance the message is
 * paid for with an add-on unit here (the playground only checks, it isn't billed).
 */
async function isOverQuota(shop: any, isPlayground?: boolean): Promise<boolean> {
  try {
    const status = await getQuotaStatus(shop)
    if (status.isUnlimited || status.messagesUsed < status.messageLimit) return false
    if (isPlayground) return status.isOverQuota
    return !(await consumeAddonCredit(shop.id, 'messages'))
  } catch (err) {
    // A Free shop's cost is only capped by this check, so when it breaks the customer gets the
    // holding reply; trials, paid plans and BYOK keep answering rather than lose sales to our bug.
    const failClosed = quotaCheckFailsClosed(shop)
    console.error(`[isOverQuota] Exception (${failClosed ? 'fail-closed free' : 'fail-open'}):`, err)
    return failClosed
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Agent Orchestrator
// ─────────────────────────────────────────────────────────────────────────────

function quotaExceededResult(language: CustomerLanguage): AgentResult {
  return {
    text: t('quotaExceeded', language),
    quotaExceeded: true,
    immediateMessages: [],
    toolCallsExecuted: [],
    scheduledMessages: [],
  }
}

/**
 * Setup phase shared by both the single-call `processSalesAgentChat` and the
 * two-phase `startSalesAgentPlanning`/`continueSalesAgentPlanning` pair:
 * quota check, context gathering (KB/products/history/customer profile),
 * prompt construction, routing, and the initial turn — everything needed
 * before the first AI call, produced once so it's never duplicated between
 * the two call styles.
 */

/**
 * Starts work now and hands back a function that waits for it. A rejection is held, not
 * left unhandled, and rethrown where the result is awaited, as if the call happened there.
 */
function startEarly<T>(work: () => Promise<T>): () => Promise<T> {
  const settled = work().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  return async () => {
    const result = await settled
    if (!result.ok) throw result.error
    return result.value
  }
}

async function preparePlanningState({
  shop,
  userQuery: rawUserQuery,
  userId,
  conversationId,
  conversationHistory,
  toolExecutor,
  supabaseClient,
  isPlayground,
  modelCaller,
  shadowReplay,
  attachments,
}: SalesAgentRequest): Promise<
  { quotaExceeded: true; language: CustomerLanguage } | { quotaExceeded: false; state: PlanningState }
> {
  const userQuery = shadowReplay ? redactPii(rawUserQuery || '', REPLAY_REDACTION) : (rawUserQuery || '')
  // A shadow replay is not a customer message: it must not spend quota.
  // Idle Free shops (see inactivityStage) are paused by the cron: same holding reply as a spent quota,
  // no model call. The playground still works so an owner who comes back can test the bot.
  const pausedForInactivity = !isPlayground && botPausedForInactivity(shop)
  if (!shadowReplay && (pausedForInactivity || await isOverQuota(shop, isPlayground))) {
    // Language still matters on this path: the quota notice is the one
    // message a customer gets, and the model never runs to set the tone.
    const recentCustomerTexts = conversationHistory?.filter((message) => message.sender === 'user').map((message) => message.text)
    return { quotaExceeded: true, language: detectCustomerLanguage(userQuery, recentCustomerTexts) }
  }

  const db = supabaseClient || engineSupabase()

  // A shop that brings its own key (BYOK) uses only that key: it pays for its own AI,
  // so when the key fails the conversation goes to the shop's admin rather than
  // quietly running on the platform's keys. Other shops use the platform's keys
  // (admin page → Vercel → legacy settings rows), Gemini first.
  // The BYOK plan's key comes from shop_ai_keys (set on the bot settings page). A BYOK
  // shop with no key saved yet gets no AI rather than the platform's keys: its
  // quota is unlimited, so those messages would be paid for by the platform.
  const onByokPlan = effectivePlanKey(shop) === 'byok'
  const ownKey = onByokPlan && shop?.id ? await getShopAiKey(shop.id) : null
  const shopKey = ownKey?.key || String(shop?.custom_ai_key || shop?.ai_key || '').trim()
  const shopProvider = (ownKey?.provider || String(shop?.custom_ai_provider || shop?.ai_provider || '')).toLowerCase() as ShopAiProvider
  const byok = onByokPlan || (Boolean(shopKey) && (SHOP_AI_PROVIDERS as readonly string[]).includes(shopProvider))
  const [geminiKey, claudeKey, openAiKey] = byok
    ? [shopProvider === 'gemini' ? shopKey : '', shopProvider === 'claude' ? shopKey : '', shopProvider === 'openai' ? shopKey : '']
    : await Promise.all([platformSecret('GEMINI_API_KEY'), platformSecret('CLAUDE_API_KEY'), platformSecret('OPENAI_API_KEY')])

  const modelName = shop.custom_ai_model || shop.ai_model || (await platformSecret('GEMINI_MODEL')) || 'gemini-3.8-flash'

  // Lookups that need only the shop, the customer and the message start together here and
  // are each awaited where the result was used before, so a failure surfaces at the same
  // point. 4 Dec 2026: run one after another they took most of the 5-6 s before the model.
  const prepStarted = Date.now()
  const profileLater = startEarly(() => getCustomerProfileSummary(shop.id, userId))
  const conversationLater = startEarly(async () => {
    if (!conversationId) return null
    const { data } = await db.from('conversations').select('sales_stage, last_message_at').eq('id', conversationId).single()
    return data
  })
  // Its own query: until the sales_checklist column exists, the error only drops the checklist
  const useFinishCheck = finishCheckEnabled(shop.features) && !shadowReplay
  const checklistLater = startEarly(async (): Promise<SalesChecklist | null> => {
    if (!useFinishCheck || !conversationId) return null
    const { data, error } = await db.from('conversations').select('sales_checklist').eq('id', conversationId).maybeSingle()
    if (error) return null
    return parseChecklist((data as { sales_checklist?: unknown } | null)?.sales_checklist)
  })
  const goldenLater = startEarly(() => retrieveWinningTrajectories({ shopId: shop.id, userQuery, limit: 2 }))
  const skillsLater = startEarly(() => shopSkillsRetrievalEnabled(shop.features)
    ? retrieveActiveShopSkills(shop.id, userQuery, 3)
    : Promise.resolve([] as Awaited<ReturnType<typeof retrieveActiveShopSkills>>))
  const memoriesLater = startEarly(async () => {
    const memory = await import('@/lib/ai/agentMemory')
    return { memory, memories: await memory.retrieveAgentMemories(shop.id, userQuery, 5) }
  })

  // Knowledge is filled in after chat history, from hybrid retrieval
  // (vector + keyword over chunks). A shop with no chunks yet still uses the
  // legacy in-memory selector so this deploy does not blank the bot.
  let knowledgeContext = ''

  // 2. Products
  const features = (shop.features as Record<string, boolean>) || {}
  const qaOnly = features.assistant_qa_only === true
  let productsContext = ''
  const valueThreshold = highValueThreshold(features)
  let catalogEmpty = false
  let hasHighValue = false
  let catalogProducts: any[] = []
  if (features.product_recommend !== false) {
    const { data: products } = await db
      .from('products')
      .select('id, name, price, stock, category, description, image_url')
      .eq('shop_id', shop.id)
      .limit(30)

    catalogProducts = products || []
    catalogEmpty = !products || products.length === 0
    if (products && products.length > 0) {
      productsContext =
        `\n\n[แคตตาล็อกสินค้าของร้าน]\n` +
        products.map((p) => {
          const stockStr = p.stock !== null && p.stock !== undefined ? `${p.stock} ชิ้น` : 'มีพร้อมส่ง'
          const descStr = p.description ? ` (${clipForPrompt(p.description, PRODUCT_DESCRIPTION_MAX_CHARS)})` : ''
          const highValue = isHighValue(p.price, valueThreshold)
          if (highValue) hasHighValue = true
          return `- ${p.name}${descStr} [หมวดหมู่: ${p.category || 'ทั่วไป'}]: ${Number(p.price || 0).toLocaleString()} บาท (คงเหลือ: ${stockStr})${highValue ? ` ${HIGH_VALUE_TAG}` : ''}`
        }).join('\n')
    }
  } else {
    // The catalog isn't shown to the model, but whether one exists still decides the mode
    const { count } = await db.from('products').select('id', { count: 'exact', head: true }).eq('shop_id', shop.id)
    catalogEmpty = !count
  }

  // 3. Booking Templates
  let bookingContext = ''
  let bookingPromptTemplates: any[] = []
  // Same default as the dashboard: on for booking/service shops unless switched off, off for others unless switched on
  const bookingOn = features.booking_system ?? ['booking', 'service'].includes(String(shop.business_type || ''))
  // Q&A-only assistants list services as reference even without the booking
  // system; the booking instructions built below are not sent in that mode.
  if (bookingOn || qaOnly) {
    const { data: bookingTemplates } = await db
      .from('services')
      .select('name, booking_type, resource_label, staff_name, duration_minutes, available_days, start_time, end_time, buffer_minutes, capacity_per_slot, required_fields, deposit_amount, description')
      .eq('shop_id', shop.id)
      .neq('status', 'inactive')
      .order('created_at', { ascending: false })
      .limit(12)

    bookingPromptTemplates = bookingTemplates || []
    if (bookingTemplates && bookingTemplates.length > 0) {
      const typeLabel: Record<string, string> = {
        table: 'ร้านอาหาร/จองโต๊ะ',
        service: 'บริการ/นัดหมาย',
        queue: 'จองคิว',
        class: 'คลาส/กิจกรรม',
        consultation: 'นัดปรึกษา',
      }
      const primaryType = bookingTemplates.find((item: any) => item.booking_type === 'table')?.booking_type || bookingTemplates[0].booking_type || 'service'
      bookingContext =
        `

[แม่แบบการจองของร้าน]
บริบทหลักของร้านจากระบบจอง: ${typeLabel[primaryType] || primaryType}
` +
        bookingTemplates.map((item: any) => {
          const resource = item.resource_label || item.staff_name || '-'
          const fields = Array.isArray(item.required_fields) ? item.required_fields.join(', ') : '-'
          const slotInterval = Math.max((Number(item.duration_minutes) || 60) + (Number(item.buffer_minutes) || 0), 15)
          return `- ${item.name} (${typeLabel[item.booking_type] || item.booking_type || 'บริการ'}): ทรัพยากร ${resource}, ระยะเวลา ${item.duration_minutes || 60} นาที, รอบจองทุก ${slotInterval} นาที, ความจุต่อรอบ ${item.capacity_per_slot || 1}, เวลา ${String(item.start_time || '').slice(0, 5)}-${String(item.end_time || '').slice(0, 5)}, ข้อมูลที่ต้องถาม: ${fields}${Number(item.deposit_amount || 0) > 0 ? `, มัดจำ ${Number(item.deposit_amount).toLocaleString()} บาท` : ''}`
        }).join('\n') +
        `

[แนวทางการตอบตามระบบจอง]
- ถ้าบริบทหลักเป็นร้านอาหาร/จองโต๊ะ ให้ทักทายแบบร้านอาหาร เช่น สอบถามการจองโต๊ะ จำนวนท่าน วันที่ และเวลา ไม่ควรเริ่มด้วยการขายสินค้า
- ถ้าลูกค้าทักทายเฉยๆ ให้ตอบโดยอิงบริการจองหลักของร้าน และเสนอช่วยจอง/เช็กเวลาว่าง
- ถ้าลูกค้าต้องการจอง ให้ถามเฉพาะข้อมูลที่ยังขาดตาม required_fields ของแม่แบบนั้น แล้วใช้ check_available_slots ก่อน book_appointment
- ถ้าลูกค้าพูดแค่จำนวนคน/วัน/เวลา แต่ไม่ได้ระบุบริการ ให้ใช้แม่แบบจองหลักจาก [แม่แบบการจองของร้าน] เอง ห้ามปล่อย service ว่างโดยตั้งใจ; สำหรับร้านอาหารให้ใช้จองโต๊ะ และถ้าลูกค้าระบุโซน/ห้อง เช่น ริมน้ำ หรือ ห้องแอร์ ให้ส่งค่า resource ให้ตรงกับแม่แบบนั้น
- เวลาเรียก check_available_slots ต้องส่ง time ที่ลูกค้าถามเข้าไปด้วยเสมอถ้ามี เพื่อให้เครื่องมือตรวจว่าเวลานั้นตรงกับรอบจริงหรือไม่
- เวลาเปิดจองต้องยึดตามผล check_available_slots เท่านั้น ถ้าเครื่องมือบอกว่ารอบเปิดทุก 120 นาที ให้เสนอเฉพาะรอบในรายการ เช่น 11:00, 13:00, 15:00, 17:00 ห้ามเสนอ 14:00 เองถ้าไม่อยู่ในรายการ
- ถ้าลูกค้าขอเวลาที่ไม่อยู่ในสล็อต ให้บอกว่าระบบเปิดเป็นรอบตามเวลาที่ร้านตั้งไว้ และเสนอรอบว่างที่ใกล้ที่สุดจากผลเครื่องมือ
- สำหรับจองโต๊ะ ให้เก็บจำนวนคนใน guest_count และบอกจำนวนท่านในการสรุปการจอง
- งานจองทั่วไปให้ AI จัดการเองเหมือนถือสมุดจองอยู่: เปิดดูด้วย check_booking, เช็กเวลาว่างด้วย check_available_slots, บันทึกด้วย book_appointment, เลื่อนด้วย reschedule_booking, ยกเลิกด้วย cancel_booking
- ห้ามใช้ transfer_to_agent หรือบอกว่าจะส่งให้ BookingAgent สำหรับการจอง/เลื่อน/ยกเลิก/เช็กคิวปกติ เว้นแต่ลูกค้าขอคุยกับคนจริง หรือเครื่องมือคืน error ที่แก้เองไม่ได้
- ห้ามบอกว่าเจ้าหน้าที่จะติดต่อกลับแทนการจอง ให้บันทึกเองด้วย book_appointment ตาม [Booking Pipeline]
- ถ้ายังไม่มีเลขที่การจอง ให้ใช้ชื่อ เบอร์โทร วัน/เวลาเดิม หรือรายการล่าสุดในบทสนทนาเพื่อ check_booking/ดำเนินการต่อ ถ้าพบหลายรายการค่อยถามให้ลูกค้าเลือกเลขที่การจอง
- ถ้าลูกค้าขอเปลี่ยนเวลา ให้เช็กเวลาว่างใหม่ แล้วเรียก reschedule_booking พร้อมข้อมูลระบุรายการเดิมและ new_date, new_time`
    }
  }
  // 3. Chat History
  let historyContext = ''
  // Prior customer messages only (not bot replies), most recent last — fed
  // into the Model Router's complexity scoring below so negotiation signals
  // earlier in the conversation still count even if the current message is
  // just "ok" or "yes". Populated from whichever history source is in use.
  let recentCustomerMessages: string[] = []

  if (conversationHistory && conversationHistory.length > 0) {
    const recent = conversationHistory.slice(-10).map((m) => ({
      sender: m.sender,
      text: shadowReplay ? redactPii(m.text, REPLAY_REDACTION) : m.text,
    }))
    historyContext =
      `\n\n[ประวัติบทสนทนาล่าสุด]\n` +
      recent.map((m) => `${m.sender === 'user' ? 'ลูกค้า' : 'AI'}: ${clipForPrompt(m.text, HISTORY_LINE_MAX_CHARS)}`).join('\n')
    recentCustomerMessages = recent.filter((m) => m.sender === 'user').map((m) => m.text)
  } else if (!shadowReplay) {
    const { data: recentMessages } = await db
      .from('chat_messages')
      .select('sender_type, message, created_at')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(10)

    if (recentMessages && recentMessages.length > 0) {
      const ordered = [...recentMessages].reverse()
      historyContext =
        `\n\n[ประวัติบทสนทนาล่าสุด]\n` +
        ordered.map((m) => `${m.sender_type === 'user' ? 'ลูกค้า' : 'AI'}: ${clipForPrompt(m.message, HISTORY_LINE_MAX_CHARS)}`).join('\n')
      recentCustomerMessages = ordered.filter((m) => m.sender_type === 'user').map((m) => m.message)
    }
  }

  // Hybrid retrieval: merchant Q&A outranks document chunks, and a miss tells
  // the model to search once more and then hand off instead of guessing.
  const loadedKnowledge = await loadKnowledgeContext({
    supabase: db,
    shopId: String(shop.id || ''),
    query: buildKnowledgeQuery(userQuery, { catalogEmpty }),
    recentMessages: recentCustomerMessages,
    byok,
    shopProvider: byok ? shopProvider : null,
    shopKey: byok ? shopKey : null,
    platformGeminiKey: byok ? undefined : geminiKey,
    platformOpenaiKey: byok ? undefined : openAiKey,
  })
  knowledgeContext = loadedKnowledge.text

  // 4. Payment Info
  const promptpayId = shop.promptpay_id || shop.promptpay_number
  const paymentLines: string[] = []
  if (promptpayId || shop.bank_account_number) {
    paymentLines.push(
      `- พร้อมเพย์: ${promptpayId || 'ไม่ระบุ'} (${shop.promptpay_name || shop.name})`,
      `- ธนาคาร: ${shop.bank_name || '-'} เลขบัญชี: ${shop.bank_account_number || '-'} ชื่อ: ${shop.bank_account_name || shop.name}`,
    )
  }
  // Whether the shop takes COD, and its fee, from the settings switch. It is grounding evidence too.
  paymentLines.push(codPaymentInfoLine(shop))
  const paymentInfo = `\n\n[ช่องทางชำระเงิน]\n${paymentLines.join('\n')}`

  // 5. Customer Profile (Customer Memory Graph) — auto-injected, no tool call
  // needed. Fetched once and reused both for the prompt context text below
  // and for the Model Router's VIP check, to avoid querying customer_profiles twice.
  const customerProfileSummary = await profileLater()
  const customerProfileContext = shadowReplay
    ? redactPii(formatCustomerProfileContext(customerProfileSummary))
    : formatCustomerProfileContext(customerProfileSummary)
  const isVipCustomer = isVipProfile(customerProfileSummary)

  // 5b. This customer's real bookings. Without this the model has no way to
  // tell a booking it actually saved from one it merely described, and it
  // has been observed announcing "จองเรียบร้อยแล้ว" for a booking that was
  // never written. Stating the truth up front makes that claim contradict
  // its own context instead of being unconstrained.
  let bookingStateContext = ''
  if (features.booking_system !== false) {
    const { data: myBookings } = await db
      .from('bookings')
      .select('booking_no, service_name, booking_date, booking_time, guest_count, customer_name, phone, status')
      .eq('shop_id', shop.id)
      .neq('status', 'cancelled')
      .contains('metadata', { line_user_id: userId })
      .order('created_at', { ascending: false })
      .limit(5)

    bookingStateContext = myBookings?.length
      ? `\n\n[การจองที่บันทึกจริงแล้วของลูกค้ารายนี้]\n` +
        myBookings.map((b: any) =>
          `- ${b.booking_no}: ${b.service_name || '-'} ${b.booking_date} ${String(b.booking_time || '').slice(0, 5)} น.` +
          `${b.guest_count ? ` ${b.guest_count} ท่าน` : ''} ${shadowReplay ? '' : `(${b.customer_name || '-'} ${b.phone || '-'}) `}สถานะ ${b.status}`
        ).join('\n') +
        `\n(ใช้เลขที่จองจากรายการนี้เท่านั้น ห้ามแต่งเลขใหม่)`
      : `\n\n[การจองที่บันทึกจริงแล้วของลูกค้ารายนี้]\nยังไม่มีการจองที่บันทึกจริงเลย — ถ้ายังไม่ได้เรียก book_appointment สำเร็จในเทิร์นนี้ ห้ามบอกลูกค้าว่าจองเรียบร้อยแล้วเด็ดขาด และไม่มีรายการให้ยกเลิก/เลื่อน`
  }

  // 5c. Same grounding for the retail side: the model was equally free to
  // announce an order it had never created, and now has real order numbers
  // to quote instead of inventing one.
  const { data: myOrders } = await db
    .from('orders')
    .select('order_no, product_name, quantity, total_amount, status')
    .eq('shop_id', shop.id)
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(5)

  let orderStateContext = myOrders?.length
    ? `\n\n[ออเดอร์ที่บันทึกจริงแล้วของลูกค้ารายนี้]\n` +
      myOrders.map((o: any) =>
        `- ${o.order_no}: ${o.product_name || '-'}${o.quantity ? ` x${o.quantity}` : ''} ` +
        `${Number(o.total_amount || 0).toLocaleString()} บาท (สถานะ ${o.status}, ชำระเงิน ${orderPaymentLabel(o.status)})`
      ).join('\n') +
      `\n(ใช้เลขที่ออเดอร์จากรายการนี้เท่านั้น ห้ามแต่งเลขใหม่)`
    : `\n\n[ออเดอร์ที่บันทึกจริงแล้วของลูกค้ารายนี้]\nยังไม่มีออเดอร์ที่บันทึกจริงเลย — ถ้ายังไม่ได้เรียก take_order สำเร็จในเทิร์นนี้ ห้ามบอกลูกค้าว่ารับออเดอร์แล้วเด็ดขาด`

  // 5d. Grounding for Quotations & Invoices: allows AI to answer queries about
  // active quotations, items, pricing, discounts, and payment details
  let documentStateContext = ''
  try {
    const { data: myDocuments } = await db
      .from('documents')
      .select('doc_number, doc_no, doc_type, customer_name, customer_phone, total_amount, status, items, notes, created_at')
      .eq('shop_id', shop.id)
      // Only this conversation's documents: listing the shop's latest documents put other
      // customers' names, phone numbers and totals into every customer's prompt.
      .eq('customer_info->>conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(6)

    if (myDocuments && myDocuments.length > 0) {
      documentStateContext =
        `\n\n[ใบเสนอราคาและใบแจ้งหนี้ของลูกค้ารายนี้]\n` +
        myDocuments.map((d: any) => {
          const no = d.doc_number || d.doc_no || 'DOC'
          const typeStr = d.doc_type === 'invoice' ? 'ใบแจ้งหนี้ (Invoice)' : d.doc_type === 'sales_order' ? 'ใบสั่งขาย (Sales Order)' : 'ใบเสนอราคา (Quotation)'
          const statusStr = d.status === 'accepted' ? 'อนุมัติแล้ว (Accepted)' : d.status === 'pending_payment' ? 'รอชำระเงิน' : 'รออนุมัติ'
          const itemsList = Array.isArray(d.items)
            ? d.items.map((it: any) => `${it.name || 'สินค้า'} (x${it.qty || 1} @ ฿${Number(it.price || 0).toLocaleString()})`).join(', ')
            : '-'
          return `- ${typeStr} ${no} (ลูกค้า: ${shadowReplay ? '[ชื่อ]' : (d.customer_name || '-')}) ยอด: ฿${Number(d.total_amount || 0).toLocaleString()} บ. [สถานะ: ${statusStr}] รายการ: [${itemsList}]`
        }).join('\n') +
        `\n(ถ้าลูกค้าถามเกี่ยวกับใบเสนอราคา, ยอดเงินในใบแจ้งหนี้, รายการสินค้า, หรือการชำระเงินตามบิล ให้ตอบตามข้อมูลเอกสารข้างต้นอย่างสุภาพและถูกต้อง)`
    }
  } catch (docErr) {
    console.warn('[salesAgentEngine] Could not load documents context:', docErr)
  }

  if (shadowReplay) {
    bookingStateContext = redactPii(bookingStateContext, REPLAY_REDACTION)
    orderStateContext = redactPii(orderStateContext, REPLAY_REDACTION)
    documentStateContext = redactPii(documentStateContext, REPLAY_REDACTION)
  }

  // 5. System Instruction — split into a static block (stable per shop:
  // identity, knowledge base, products, payment info) and a dynamic block
  // (customer profile, chat history — changes per customer/message). This
  // split only matters for Claude's explicit prompt caching (callClaudeApi
  // tags the static block cache_control so it's billed once per window
  // instead of every message); Gemini/OpenAI keep receiving them combined
  // since Gemini's caching is automatic regardless of structure and OpenAI
  // isn't currently reachable by the routing below.
  const activeBotName = (shop.bot_name && !/botify/i.test(shop.bot_name)) ? shop.bot_name : 'น้อง DealMee'
  const codOn = shopCodEnabled(shop)
  const staticSystemPrompt = qaOnly ? `${QA_ONLY_PROMPT}
ชื่อผู้ช่วย: ${activeBotName}
${formatPersona(shop.personality)}
หน่วยงาน: ${shop.name}${formatQaCatalogContext({ description: shop.description, products: catalogProducts, services: bookingPromptTemplates })}
${formatShopRules(shop.system_prompt)}
${CONSULTANT_THINKING}
${GROUNDING_RULES}` : `คุณคือ "${activeBotName}" พนักงานขายและดูแลลูกค้าประจำร้าน "${shop.name}"
${formatPersona(shop.personality)}
คำอธิบายร้าน: ${shop.description || 'ร้านค้าออนไลน์'}
${formatShopRules(shop.system_prompt)}
${CONSULTANT_THINKING}

${salesRules(codOn)}

${GROUNDING_RULES}
${productsContext}
${buildBusinessPromptContext(shop, bookingPromptTemplates)}${bookingContext}
${paymentInfo}`

  // 5d. Sales Workflow Stage Context
  let initialSalesStage: SalesStage = 'greeting'
  let lastMessageAt: string | null = null
  const convData = await conversationLater()
  if (convData) {
    initialSalesStage = (convData.sales_stage as SalesStage) || 'greeting'
    lastMessageAt = convData.last_message_at
  }

  const hoursContext = businessHoursPromptContext(shop.features)
  const salesStageContext = formatSalesStagePromptContext(initialSalesStage) + STAGE_TAG_INSTRUCTION

  // 5e. Golden Closers (Few-Shot Winning Sales Trajectories)
  const goldenTrajectories = await goldenLater()
  const goldenClosersContext = formatGoldenClosersPromptContext(goldenTrajectories)

  const loadedSkills = await skillsLater()
  const skillView = shadowReplay ? shadowSkillContext(loadedSkills, shadowReplay, String(shop.id || '')) : null
  const activeShopSkills = skillView ? skillView.skills : loadedSkills
  const shopSkillsContext = skillView ? skillView.prompt : formatShopSkillsPromptContext(activeShopSkills)
  const shopSkillsEvidence = skillView ? skillView.evidence : formatShopSkillsEvidence(activeShopSkills)
  if (activeShopSkills.length > 0 && !shadowReplay) {
    import('@/lib/ai/skillExposure').then(({ logSkillExposures }) => {
      logSkillExposures({
        shopId: shop.id,
        conversationId,
        skills: activeShopSkills.map((s) => ({ id: s.id, version: s.version })),
      }).catch(() => {})
    }).catch(() => {})
  }

  let agentMemoryContext = ''
  let memoryEvidence = ''
  try {
    const { memory, memories } = await memoriesLater()
    agentMemoryContext = memory.formatAgentMemoryContext(memories)
    memoryEvidence = memory.formatGroundingMemory(memories)
  } catch {
    // Memory is extra context. A lookup failure still lets the turn answer from the catalog and knowledge.
  }

  let salesChecklist: SalesChecklist | null = null
  try {
    salesChecklist = await checklistLater()
  } catch {
    // The checklist is a hint; a failed read answers without it
  }
  const checklistContext = formatChecklistPromptContext(
    salesChecklist,
    detectCustomerLanguage(userQuery, recentCustomerMessages) === 'en' ? 'en' : 'th',
  )

  const kiwmeeActive = isKiwmeeBridgeActive(shop)
  const hrBridgeActive = isHrBridgeActive(shop)
  const [kiwmeeContext, hrBridgeContext] = await Promise.all([
    kiwmeeActive ? fetchKiwmeeAiContext(getKiwmeeConfig(shop)!).then(formatKiwmeeContextForPrompt) : Promise.resolve(''),
    hrBridgeActive ? fetchHrBridgeContext(getHrBridgeConfig(shop)!).then(formatHrBridgeContextForPrompt) : Promise.resolve(''),
  ])
  const externalIntegrationsContext = [kiwmeeContext, hrBridgeContext].filter(Boolean).join('\n\n')

  // Phase 1.1 (callCenterSupport.ts): judge the customer\'s mood from this message plus
  // their earlier turns, before the prompt is frozen. Zero extra model calls: the levels
  // are rule-based; the existing TypeSafe "upset" check stays separate (alerting/model choice).
  const frustration = detectFrustration({ message: userQuery, recentCustomerMessages })
  if (frustration.level > 0) {
    console.log(
      `[Frustration] Level ${frustration.level} (${frustration.signals.join(',')}) in ${conversationId}`
    )
  }
  // 1.2: support-issue turns get one-question-at-a-time troubleshooting rules.
  const supportContext = troubleshootingPromptContext(frustration.supportIssue, frustration.level)
  const frustrationContext = frustrationPromptContext(frustration.level)

  const dynamicSystemPrompt = qaOnly
    ? `${shopSkillsContext}
${knowledgeContext}${hoursContext}${externalIntegrationsContext ? `\n\n${externalIntegrationsContext}` : ''}
${historyContext}`
    : `${salesStageContext}${checklistContext}${goldenClosersContext ? `\n\n${goldenClosersContext}` : ''}
${shopSkillsContext ? `\n\n${shopSkillsContext}` : ''}${agentMemoryContext ? `\n\n${agentMemoryContext}` : ''}${knowledgeContext}${customerProfileContext}${bookingStateContext}${orderStateContext}${documentStateContext}${hoursContext}${supportContext ? `\n\n${supportContext}` : ''}${frustrationContext ? `\n\n${frustrationContext}` : ''}${externalIntegrationsContext ? `\n\n${externalIntegrationsContext}` : ''}
${historyContext}`

  // Free plan (incl. ended trials): sales automation is locked and orders go to the admin.
  // An empty catalog (service / info page) works the same way: the bot answers from the
  // knowledge base and hands interested customers to the admin with their contact details.
  const salesLocked = !salesAutomationEnabled(shop) || catalogEmpty
  const modePrompt = qaOnly ? QA_ONLY_PROMPT : !salesAutomationEnabled(shop)
    ? SALES_LOCKED_PROMPT
    : catalogEmpty && !kiwmeeActive && !hrBridgeActive
      ? INFO_ONLY_PROMPT
      : hasHighValue
        ? highValuePrompt(valueThreshold)
        : ''
  const systemInstruction = `${staticSystemPrompt}\n${dynamicSystemPrompt}${modePrompt}`

  // 6. Route
  const routing = classifyMessageComplexity(userQuery, {
    recentCustomerMessages,
    isVip: isVipCustomer,
  })
  routing.toolSet = toolsOfferedForShop(shop, { catalogEmpty })
  console.log(
    `[DealMee Brain™] "${userQuery}" | ${routing.complexity} (score ${routing.complexityScore}) | Tools: ${routing.toolSet.length}${isVipCustomer ? ' | VIP customer' : ''} | Stage: ${initialSalesStage}`
  )

  // Lite model for plain turns, the main model for upset customers, knowledge misses, VIPs
  // and complex turns (modelRouter.ts). Off until GEMINI_MODEL_LITE is set; never for a
  // shop's own key or model, or a shadow replay.
  const liteModel = byok || shadowReplay ? '' : (await platformSecret('GEMINI_MODEL_LITE')).trim()
  const shopPinnedModel = Boolean(shop.custom_ai_model || shop.ai_model)
  const knowledgeMiss = loadedKnowledge.chunks.length === 0 && loadedKnowledge.text.trim() !== ''
  const upset = liteModel && !shopPinnedModel ? await upsetForRouting(userQuery, shop.name) : false
  const modelChoice = chooseReplyModel({
    mainModel: modelName, liteModel, byok, shopPinnedModel,
    complexity: routing.complexity, isVip: isVipCustomer, knowledgeMiss, upset,
  })
  if (liteModel) console.log(`[ModelRouter] ${modelChoice.model} (${modelChoice.reason})`)
  console.log(`[Prep time] ${Date.now() - prepStarted}ms before the first model call`)

  // Prompt size by section, to see what each planning step resends (staticTotal includes products and booking)
  const sectionSizes: Record<string, number> = {
    staticTotal: staticSystemPrompt.length, products: productsContext.length, booking: bookingContext.length,
    knowledge: knowledgeContext.length, skills: shopSkillsContext.length, history: historyContext.length, golden: goldenClosersContext.length,
    customer: customerProfileContext.length, state: bookingStateContext.length + orderStateContext.length + documentStateContext.length,
  }
  console.log(`[Prompt size] ${systemInstruction.length} chars: ` + Object.entries(sectionSizes).map(([k, v]) => `${k} ${v}`).join(', '))

  const language = detectCustomerLanguage(userQuery, recentCustomerMessages)

  const baseExecutor = toolExecutor || realExecuteTool
  const guardedExecutor = guardQaOnlyExecutor(qaOnly, shadowReplay ? createShadowExecutor(baseExecutor) : baseExecutor)
  // A model-initiated handoff and the engine's fallback must carry the same
  // priority and case context; otherwise an urgent ticket can miss its SLA.
  const executor: ToolExecutor = (tool, args, ctx) => {
    if (tool !== 'request_human_agent' || shop.features?.helpdesk_tickets !== true) return guardedExecutor(tool, args, ctx)
    return guardedExecutor(tool, { ...args,
      urgency: frustration.level === 3 ? 'urgent' : args.urgency,
      case_summary: args.case_summary || buildHandoverSummary({level: frustration.level, message: userQuery,
        recentCustomerMessages, customerName: args.customer_name, phone: args.phone}),
    }, ctx)
  }
  const toolCtx: ToolExecutionContext = {
    shopId: shop.id,
    catalogEmpty,
    userId,
    conversationId,
    language,
    shop,
    supabase: db,
    supabaseAdmin: createAdminClient(),
    dryRun: Boolean(shadowReplay),
  }

  return {
    quotaExceeded: false,
    state: {
      shop,
      conversationId,
      salesStage: initialSalesStage,
      isFirstCustomerTurn: recentCustomerMessages.length <= 1,
      language,
      turns: [{ role: 'user', text: userQuery, attachments }],
      step: 0,
      routing,
      executor,
      toolCtx,
      staticSystemPrompt,
      dynamicSystemPrompt: `${dynamicSystemPrompt}${modePrompt}`,
      systemInstruction,
      modelName: modelChoice.model,
      liteActive: modelChoice.lite,
      mainModelName: modelName,
      initialTurns: [{ role: 'user', text: userQuery, attachments }],
      geminiKey,
      claudeKey,
      openAiKey,
      byok,
      byokProvider: byok ? shopProvider : undefined,
      byokKey: byok ? shopKey : undefined,
      byokModel: byok ? ownKey?.model : undefined,
      byokBaseUrl: byok ? ownKey?.baseUrl : undefined,
      allUsage: [],
      immediateMessages: [],
      toolCallsExecuted: [],
      scheduledMessages: [],
      isPlayground: isPlayground || Boolean(shadowReplay),
      modelCaller,
      shadowReplay: Boolean(shadowReplay),
      maxSteps: shadowReplay ? (shadowReplay.maxSteps ?? 3) : undefined,
      finishCheck: useFinishCheck,
      frustration,
      frustrationHistory: recentCustomerMessages.slice(-6),
      salesChecklist,
      historyText: historyContext,
      groundingChunks: loadedKnowledge.chunks.map((chunk) => ({ id: chunk.id, content: chunk.content })),
      cardCatalog: catalogProducts,
      groundingCatalog: catalogProducts
        .filter(({ name, price }) => typeof name === 'string' && price != null && Number.isFinite(Number(price)))
        .map(({ id, name, price }) => ({ id, name, price: Number(price) })),
      groundingHoursText: [hoursContext, externalIntegrationsContext].filter(Boolean).join('\n\n'),
      groundingRecentCustomerText: recentCustomerMessages.slice(-6).join('\n'),
      groundingTexts: [
        productsContext,
        paymentInfo,
        bookingContext,
        bookingStateContext,
        orderStateContext,
        documentStateContext,
        hoursContext,
        knowledgeContext,
        shopSkillsEvidence,
        memoryEvidence,
        externalIntegrationsContext,
      ].filter((part) => part.trim()),
    },
  }
}

/** How long a provider may take before the next one is tried */
const GEMINI_TIMEOUT_MS = 12_000
const FALLBACK_TIMEOUT_MS = 15_000
const REPLY_CORRECTION_TIMEOUT_MS = 5_000

function isTimeout(err: any): boolean {
  return err?.name === 'TimeoutError' || err?.name === 'AbortError'
}

async function callCurrentStep(state: PlanningState): Promise<ProviderStepResult | null> {
  const { routing, staticSystemPrompt, dynamicSystemPrompt, systemInstruction, turns, claudeKey, openAiKey, geminiKey, modelName } = state
  if (state.replyCorrectionDeadline?.aborted) return null

  // On the final step, disable tools so the model synthesizes a customer-facing text answer
  const activeToolSet = state.step >= planningStepLimit(state) - 1 ? [] : routing.toolSet

  if (state.modelCaller) {
    return state.modelCaller({
      systemInstruction,
      turns,
      toolNames: activeToolSet.map((tool) => tool.name),
      step: state.step,
    })
  }

  // 0. BYOK Universal Providers:
  if (state.byok && state.byokProvider && state.byokKey) {
    if (state.byokProvider === 'groq') {
      const candidateModels = [state.byokModel, 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'].filter(Boolean) as string[]
      return await callOpenAiCompatibleApi({
        providerName: 'groq',
        baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
        apiKey: state.byokKey,
        candidateModels,
        systemInstruction,
        turns,
        toolSet: activeToolSet,
        state,
      })
    }
    if (state.byokProvider === 'deepseek') {
      const candidateModels = [state.byokModel, 'deepseek-chat'].filter(Boolean) as string[]
      return await callOpenAiCompatibleApi({
        providerName: 'deepseek',
        baseUrl: 'https://api.deepseek.com/chat/completions',
        apiKey: state.byokKey,
        candidateModels,
        systemInstruction,
        turns,
        toolSet: activeToolSet,
        state,
      })
    }
    if (state.byokProvider === 'openrouter') {
      const candidateModels = [state.byokModel, 'deepseek/deepseek-chat', 'meta-llama/llama-3.3-70b-instruct'].filter(Boolean) as string[]
      return await callOpenAiCompatibleApi({
        providerName: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
        apiKey: state.byokKey,
        candidateModels,
        extraHeaders: { 'HTTP-Referer': 'https://dealmee.app', 'X-Title': 'DealMee AI' },
        systemInstruction,
        turns,
        toolSet: activeToolSet,
        state,
      })
    }
    if (state.byokProvider === 'ollama') {
      const defaultEndpoint = (state.byokBaseUrl || 'http://localhost:11434/v1').replace(/\/+$/, '') + '/chat/completions'
      const candidateModels = [state.byokModel, 'llama3.2', 'deepseek-r1'].filter(Boolean) as string[]
      return await callOpenAiCompatibleApi({
        providerName: 'ollama',
        baseUrl: defaultEndpoint,
        apiKey: state.byokKey || 'ollama',
        candidateModels,
        systemInstruction,
        turns,
        toolSet: activeToolSet,
        state,
      })
    }
    if (state.byokProvider === 'custom_openai') {
      const defaultEndpoint = (state.byokBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '') + '/chat/completions'
      const candidateModels = [state.byokModel, 'gpt-4o-mini'].filter(Boolean) as string[]
      return await callOpenAiCompatibleApi({
        providerName: 'custom_openai',
        baseUrl: defaultEndpoint,
        apiKey: state.byokKey,
        candidateModels,
        systemInstruction,
        turns,
        toolSet: activeToolSet,
        state,
      })
    }
    if (state.byokProvider === 'gemini') {
      return await callGeminiApi(systemInstruction, turns, state.byokModel || modelName, state.byokKey, activeToolSet, state)
    }
    if (state.byokProvider === 'claude') {
      return await callClaudeApi(staticSystemPrompt, dynamicSystemPrompt, turns, state.byokKey, activeToolSet, state)
    }
    if (state.byokProvider === 'openai') {
      const candidateModels = [state.byokModel, 'gpt-4o-mini'].filter(Boolean) as string[]
      return await callOpenAiCompatibleApi({
        providerName: 'openai',
        baseUrl: 'https://api.openai.com/v1/chat/completions',
        apiKey: state.byokKey,
        candidateModels,
        systemInstruction,
        turns,
        toolSet: activeToolSet,
        state,
      })
    }
  }

  // 1. Primary Engine: Gemini 3.8 Flash (High Speed & Accurate Tool Calling)
  if (geminiKey) {
    const result = await callGeminiApi(systemInstruction, turns, modelName, geminiKey, activeToolSet, state)
    if (result) return result
  }

  // 2. Disaster Recovery Failover: ChatGPT (OpenAI) if Gemini fails
  if (openAiKey && !state.replyCorrectionDeadline?.aborted) {
    console.warn(`[Failover] Gemini unavailable or failed for shop "${state.shop.name}", failing over to ChatGPT (OpenAI)...`)
    const result = await callOpenAiApi(systemInstruction, turns, openAiKey, activeToolSet, state)
    if (result) return result
  }

  // 3. Fallback: Anthropic Claude (if configured)
  if (claudeKey && !state.replyCorrectionDeadline?.aborted) {
    const result = await callClaudeApi(staticSystemPrompt, dynamicSystemPrompt, turns, claudeKey, activeToolSet, state)
    if (result) return result
  }

  return null
}

/**
 * Runs exactly one planning-loop step (one AI call, plus the tool it asks
 * for if any), mutating `state` in place. Split out from the loop itself so
 * the webhook route can run just step 0, decide sync-vs-async based on
 * whether it's done, and hand the same state to `continueSalesAgentPlanning`
 * for the remaining steps if not.
 */
async function runPlanningStep(state: PlanningState): Promise<{ done: true; finalText: string } | { done: false }> {
  const response = await callCurrentStep(state)

  if (state.softFail && (!response || response.truncated)) {
    if (response?.usage) state.allUsage.push(response.usage)
    return { done: true, finalText: '' }
  }

  if (!response) {
    // All configured providers failed this step
    const hasAnyKey = !!(state.geminiKey || state.claudeKey || state.openAiKey || state.byokKey)
    const noKeyDetail = state.byok
      ? 'ยังไม่ได้ใส่ API Key ของร้าน (แพ็กเกจ BYOK) ที่หน้าตั้งค่าบอท'
      : 'ยังไม่ได้ตั้งค่า API Key ของ AI ในระบบ (กรุณาตั้งค่า GEMINI_API_KEY)'
    const errDetail = state.lastProviderError || (!hasAnyKey ? noKeyDetail : 'AI Provider ขัดข้องชั่วคราว')

    console.error(`[DealMee Planning Loop] All providers failed for shop "${state.shop.name}":`, errDetail)

    // The playground is the owner testing: show what went wrong
    if (state.isPlayground) {
      return { done: true, finalText: `ขออภัยค่ะ ระบบ AI ไม่สามารถตอบกลับได้ในขณะนี้ (${errDetail})` }
    }

    // A customer never sees provider errors. The chat goes to the shop's admin
    // (human mode + LINE alert, same as request_human_agent) and the customer is told so.
    const reason = state.byok
      ? `AI key ของร้าน (${(state.byokProvider || 'BYOK').toUpperCase()}) ใช้งานไม่ได้ (${state.lastProviderError || 'เกิดข้อผิดพลาด'}) บอทจึงตอบลูกค้าไม่ได้ กรุณาตรวจสอบสถานะ key หรือยอดเงินคงเหลือ`
      : 'ระบบ AI ตอบกลับไม่ได้ชั่วคราว บอทจึงส่งลูกค้าคนนี้ให้แอดมินดูแล'
    try {
      await state.executor('request_human_agent', { reason }, state.toolCtx)
      if (state.byok && state.shop) {
        notifyByokKeyFailure(state.shop, state.byokProvider || 'BYOK', state.lastProviderError || 'Key ขัดข้องหรือโควต้าหมด').catch((err) => {
          console.error('[DealMee Planning Loop] notifyByokKeyFailure error:', err)
        })
      }
    } catch (handoffErr) {
      console.error('[DealMee Planning Loop] handoff after provider failure failed:', handoffErr)
    }
    const finalText = state.language === 'en'
      ? 'Sorry, our automatic replies are having a problem right now. An admin will get back to you shortly 🙏'
      : 'ขออภัยค่ะ ตอนนี้ระบบตอบกลับอัตโนมัติขัดข้องชั่วคราว แอดมินจะรีบตอบกลับนะคะ 🙏'
    return { done: true, finalText }
  }

  if (response.usage) state.allUsage.push(response.usage)

  if (!response.toolCall) {
    // A truncated reply is a half-written sentence, not an answer — sending
    // it would show the customer something like "ขอสรุปรายละเอียดดังนี้: - **".
    // Salvage only whole lines and require enough of them to stand alone;
    // otherwise apologise rather than deliver a fragment.
    if (response.truncated) {
      const salvaged = salvageTruncatedText(response.text)
      return {
        done: true,
        finalText: salvaged || t('replyCutOff', state.language),
      }
    }
    return { done: true, finalText: await withoutReasoningLeak(state, response.text) }
  }

  const firstUserTurn = state.turns.find((turn) => turn.role === 'user')
  const currentUserMessage = firstUserTurn && 'text' in firstUserTurn ? firstUserTurn.text : ''
  if (shouldBlockGreetingHandoff({
    message: currentUserMessage,
    isFirstCustomerTurn: state.isFirstCustomerTurn,
    toolName: response.toolCall.name,
  })) {
    console.warn(`[DealMee Guard] Blocked request_human_agent for greeting-only first turn in ${state.conversationId}`)
    return { done: true, finalText: greetingOnlyReply(state.language) }
  }

  state.turns.push({ role: 'assistant', text: response.text, toolCall: response.toolCall })

  // Guard against repeated identical tool calls leading to dead loops
  const isDuplicateToolCall = state.toolCallsExecuted.some(
    (executed) =>
      executed.name === response.toolCall!.name &&
      JSON.stringify(executed.args) === JSON.stringify(response.toolCall!.args)
  )

  const toolStart = Date.now()
    const toolResult = isDuplicateToolCall
      ? {
          resultForAi: 'เครื่องมือนี้ถูกเรียกไปแล้วด้วยข้อมูลเดียวกัน กรุณาสรุปคำตอบให้ลูกค้าจากข้อมูลที่มีอยู่ตอนนี้ โดยไม่ต้องเรียกเครื่องมือซ้ำ',
          immediateMessages: [],
          scheduledMessage: undefined,
          productsData: undefined,
        }
      : await state.executor(response.toolCall.name, response.toolCall.args, state.toolCtx)
    // Phase 5: log tool usage (fire-and-forget). Skipped for the eval model
    // seam so a scripted run cannot write tool rows into the product database.
    if (!state.modelCaller && !state.shadowReplay) {
      import('@/lib/ai/agentMemory').then(({ logToolUsage }) => {
        logToolUsage({
          shopId: state.toolCtx.shopId,
          conversationId: state.conversationId,
          toolName: response.toolCall!.name,
          argsSummary: JSON.stringify(response.toolCall!.args).slice(0, 200),
          success: true,
          durationMs: Date.now() - toolStart,
        }).catch(() => {})
      }).catch(() => {})
    }

  if (toolResult.productsData && toolResult.productsData.length > 0) {
    // A later tool in the same turn (search, then stock) adds cards. Same catalog id is kept once.
    state.productsData = mergeProductCards(state.productsData, toolResult.productsData)
  }
  state.toolCallsExecuted.push({ name: response.toolCall.name, args: response.toolCall.args })
  state.groundingTexts = state.groundingTexts || []
  state.groundingChunks = state.groundingChunks || []
  if (toolResult.resultForAi) state.groundingTexts.push(toolResult.resultForAi)
  const catalog = toolResult.catalogSnapshot
  if (catalog?.shopId === state.toolCtx.shopId && catalog.products.length) {
    const latestProducts = new Map((state.groundingCatalog || []).map((product) => [product.id, product]))
    for (const product of catalog.products) latestProducts.set(product.id, product)
    state.groundingCatalog = [...latestProducts.values()]
  }
  for (const chunk of chunksFromRetrievedText(toolResult.resultForAi || '')) {
    if (!state.groundingChunks.some((existing) => existing.id === chunk.id)) state.groundingChunks.push(chunk)
  }
  state.immediateMessages.push(...toolResult.immediateMessages)
  if (toolResult.scheduledMessage) state.scheduledMessages.push(toolResult.scheduledMessage)
  state.turns.push({
    role: 'tool_result',
    toolCallId: response.toolCall.id,
    toolName: response.toolCall.name,
    result: toolResult.resultForAi,
  })

  if (state.step === planningStepLimit(state) - 1) {
    if (state.softFail) return { done: true, finalText: '' }
    // Reached maximum allowed planning steps without generating final text.
    // Transfer conversation to human handoff rather than leaking internal raw tool results to the customer.
    // Through request_human_agent, so the pause carries its one-hour timer and the shop's
    // admin gets a LINE alert: flipping the row to 'human' on its own left the bot silent
    // with nobody told, until the owner happened to open the inbox (23 Oct 2026).
    try {
      await state.executor(
        'request_human_agent',
        { reason: 'บอทตอบคำถามนี้เองไม่ได้ (ใช้ขั้นตอนวางแผนครบแล้ว) จึงส่งต่อให้แอดมิน' },
        state.toolCtx
      )
    } catch (err) {
      console.error('[Planning Layer] Failed to flip conversation to human handoff:', err)
    }
    return { done: true, finalText: t('handoffTooComplex', state.language) }
  }

  return { done: false }
}

/**
 * Makes sure a text reply is only the message to the customer, not the
 * model's notes about its instructions (plan, draft, rule checklist) — that
 * reached a CheckMee customer on LINE on 25 Nov 2026. A clean reply passes
 * through untouched. A leaked one is cut back to its final draft; when no
 * draft can be told apart, the model is asked once more for the reply alone,
 * and if that leaks too the customer gets a short holding line instead.
 */
async function withoutReasoningLeak(state: PlanningState, text: string): Promise<string> {
  const cleaned = stripThinkBlocks(text)
  if (!looksLikeReasoningLeak(cleaned)) return cleaned

  const recovered = recoverReplyFromLeak(cleaned)
  console.warn(
    `[DealMee Guard] Reasoning leaked into the reply for ${state.conversationId}` +
    `${recovered ? ' — sending the recovered draft' : ' — asking the model again'}`
  )
  if (recovered) return recovered

  const retry = await callCurrentStep({
    ...state,
    step: planningStepLimit(state) - 1, // no tools: text answer only
    turns: [
      ...state.turns,
      {
        role: 'user',
        text: state.language === 'en'
          ? '[System] Your last answer included your private notes. Send only the message the customer should read, nothing else.'
          : '[ระบบ] คำตอบก่อนหน้ามีโน้ตความคิดภายในปนมา ให้ส่งเฉพาะข้อความที่จะส่งถึงลูกค้าเท่านั้น ห้ามมีคำอธิบายหรือการตรวจกฎ',
      },
    ],
  })
  if (retry?.usage) state.allUsage.push(retry.usage)
  const retryText = retry && !retry.toolCall && !retry.truncated ? stripThinkBlocks(retry.text) : ''
  if (retryText && !looksLikeReasoningLeak(retryText)) return retryText
  return recoverReplyFromLeak(retryText) || t('replyCutOff', state.language)
}

/**
 * Trims a reply that the provider cut off at its token ceiling back to the
 * last line that actually finished, so a customer never sees a dangling
 * fragment. Returns '' when too little survives to be worth sending, letting
 * the caller apologise instead.
 */
function salvageTruncatedText(text: string): string {
  const lines = text.split('\n')
  lines.pop() // the line the provider was still writing when it ran out
  const salvaged = lines.join('\n').trimEnd()
  return salvaged.length >= 60 ? salvaged : ''
}

/**
 * Strips Markdown the model likes to reach for. LINE renders text messages
 * literally, so `**เลขที่จอง:**` reaches the customer with the asterisks
 * still attached. Telling the model not to use Markdown was already in the
 * prompt and it kept doing it anyway, so the guarantee lives here instead.
 *
 * Bullets survive: the italic rule needs a non-space straight after the
 * asterisk, which "* รายการ" doesn't have.
 */
function stripMarkdown(text: string): string {
  return text
    // An internal tag the model wrote in the wrong shape ([[tool:check_order_status]] instead of
    // [[stage:...]]) is never for the customer. 8 Dec 2026 scenario test: one reached the reply.
    .replace(/[ \t]*\[\[[a-z_]+:[^\]\n]*\]\][ \t]*/gi, '')
    .replace(/\*\*([\s\S]+?)\*\*/g, '$1')
    .replace(/(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g, '$1')
    .replace(/__([\s\S]+?)__/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^#{1,6}[ \t]+/gm, '')
}

const NUMBERED_ITEM = /^(\d+[.)])\s*(.+)$/u

/**
 * Numbered steps arrive as "1. บันทึก OT: กดเมนู..." with single line breaks (CheckMee on LINE,
 * 11 Dec 2026). Give each step a heading line, its detail underneath, and a blank line between
 * steps and around the intro and closing lines. Steps the model already spaced are left alone.
 */
function structureNumberedSteps(text: string): string {
  // The model often spaces the intro and the closing line itself but leaves the steps tight
  // (CheckMee, 11 Dec 2026), so each blank-line block is looked at on its own.
  return text
    .split(/\n[ \t]*\n/)
    .map(structureStepBlock)
    .join('\n\n')
}

function structureStepBlock(block: string): string {
  const text = block
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  const steps = lines.filter((l) => NUMBERED_ITEM.test(l))
  if (steps.length < 2) return text
  const out: string[] = []
  lines.forEach((line, i) => {
    const m = NUMBERED_ITEM.exec(line)
    if (m) {
      const colon = m[2].search(/[:：]/)
      const heading = colon > 0 && colon <= 40 ? `${m[1]} ${m[2].slice(0, colon).trim()}` : line
      const detail = colon > 0 && colon <= 40 ? m[2].slice(colon + 1).trim() : ''
      if (out.length) out.push('')
      out.push(heading)
      if (detail) out.push(detail)
      return
    }
    const afterSteps = i > lines.findIndex((l) => NUMBERED_ITEM.test(l))
    const closing = i === lines.length - 1 && /ไหม|หรือเปล่า|\?|ให้ช่วย|แจ้ง/.test(line)
    if (out.length && (!afterSteps || closing)) out.push('')
    out.push(line)
  })
  return out.join('\n')
}

/**
 * Thai has no full stop, so a long reply written on one line (QCut on LINE, 11 Dec 2026: the
 * sick-leave answer from the HR bridge) is one wall of text. Sentences end at a closing particle
 * followed by a space, so cut there and put a blank line between them. A sentence under 20
 * characters ("ได้ค่ะ") stays with the one after it.
 */
function splitSingleParagraph(text: string): string | null {
  const body = text.trim()
  if (body.length < 90 || body.includes('\n')) return null
  const parts = body.split(/(?<=(?:นะคะ|นะครับ|ค่ะ|ค่า|คะ|ครับ|จ้า|จ้ะ))[ \t]+/u).filter(Boolean)
  if (parts.length < 2) return null
  const merged: string[] = []
  let carry = ''
  for (const part of parts) {
    const piece = carry ? `${carry} ${part}` : part
    if (piece.length < 20) carry = piece
    else {
      merged.push(piece)
      carry = ''
    }
  }
  if (carry) merged.length ? (merged[merged.length - 1] += ` ${carry}`) : merged.push(carry)
  return merged.length < 2 ? null : merged.join('\n\n')
}

/**
 * A long reply with no blank line reaches LINE as one dense block (CheckMee, 11 Dec 2026).
 * When the model wrote only single line breaks, put a blank line between prose lines.
 * Lists and "label: value" summaries keep their tight spacing.
 */
export function addParagraphBreaks(text: string): string {
  const stepped = structureNumberedSteps(text)
  if (stepped !== text) return stepped
  const sentences = splitSingleParagraph(text)
  if (sentences) return sentences
  if (text.length < 140 || /\n[ \t]*\n/.test(text)) return text
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines.length < 3) return text
  const listLike = /^(?:[-•·*▪️✅☑️]|\d+[.)]|[^\s:：]{1,20}[:：])/u
  const prose = lines.filter((l) => !listLike.test(l)).length
  if (prose < lines.length * 0.6) return text
  return lines.join('\n\n')
}

function toPlainText(text: string): string {
  return addParagraphBreaks(stripMarkdown(text))
}

async function correctGroundingReply(
  state: PlanningState,
  input: GroundingInput,
  original: GroundingVerdict,
): Promise<{ verdict: GroundingVerdict; complete: boolean } | null> {
  if (!original.unsupported?.length) return null
  if (!input.chunks.length && !input.evidenceTexts.some((text) => text.trim())) return null
  if (state.toolCallsExecuted.some(({ name }) => name !== 'request_human_agent' && !SHADOW_READ_TOOLS.has(name))) return null
  const catalog = state.groundingCatalog || []
  const checkRevision = (draft: string) => {
    const verdict = checkGrounding({ ...input, draft })
    if (verdict.reason !== 'grounded' || !verdict.supported?.length || verdict.text.includes('[[')) return null
    if (original.supported?.some((sentence) => !verdict.supported?.includes(sentence))) return null
    if (!catalogPriceClaimsSupported(verdict.supported, input.customerMessage, catalog)) return null
    return { ...verdict, supported: verdict.supported }
  }

  const catalogDraft = correctCatalogPriceDraft(input.draft, original.unsupported, catalog)
  const catalogVerdict = catalogDraft && checkRevision(catalogDraft)
  if (catalogVerdict) return { verdict: catalogVerdict, complete: true }
  const knownPrices = verifiedCatalogPriceReply(original.supported || [], catalog)
  const knownVerdict = knownPrices && checkRevision(knownPrices)
  const partialFallback = knownVerdict ? { verdict: knownVerdict, complete: false } : null

  const instruction = input.language === 'en'
    ? 'Revise the previous draft for the customer. Keep the sentences that passed the check verbatim. Correct rejected facts using only the shop documents or tool results already provided. If only a number is wrong, change just the number. If an answer is missing, omit that part. Do not claim to have taken any action or to have contacted an admin. End with a new line containing only [[review:complete]] if every question was answered, otherwise [[review:partial]].'
    : 'แก้ร่างก่อนหน้าเพื่อส่งให้ลูกค้า คงประโยคที่ตรวจผ่านไว้ตามเดิม แก้ข้อเท็จจริงจากเอกสารร้านหรือผลเครื่องมือที่มี ถ้าผิดเฉพาะตัวเลขให้เปลี่ยนเฉพาะตัวเลข ถ้าตอบได้บางส่วน ให้ตัดส่วนที่ยืนยันไม่ได้ออก ส่งเฉพาะคำตอบลูกค้าและอย่าอ้างว่าได้ลงมือทำหรือแจ้งแอดมินแล้ว ขึ้นบรรทัดใหม่ใส่ [[review:complete]] เมื่อตอบครบทุกข้อ หรือ [[review:partial]] เมื่อตอบได้บางส่วน'
  const deadline = AbortSignal.timeout(REPLY_CORRECTION_TIMEOUT_MS)
  const review = await callCurrentStep({
    ...state,
    step: planningStepLimit(state) - 1,
    replyCorrectionDeadline: deadline,
    turns: [
      ...state.turns,
      { role: 'assistant', text: input.draft },
      {
        role: 'user',
        text: [
          instruction,
          JSON.stringify({ keep: original.supported, revise: original.unsupported }),
        ].join('\n'),
      },
    ],
  }).catch(() => null)
  if (review?.usage) state.allUsage.push(review.usage)
  if (!review || deadline.aborted || review.truncated || review.toolCall) return partialFallback

  const cleaned = stripThinkBlocks(review.text)
  const marker = /\r?\n[ \t]*\[\[review:(complete|partial)\]\]\s*$/.exec(cleaned)
  if (!marker || looksLikeReasoningLeak(cleaned)) return partialFallback
  const draft = extractStageTag(cleaned.slice(0, marker.index)).text
  const verdict = checkRevision(draft)
  if (!verdict) return partialFallback

  const complete = marker[1] === 'complete' && coversRejectedFacts(original.unsupported, verdict.supported, original.supported || [])
  return { verdict, complete }
}

function groundingInputFor(state: PlanningState, draft: string): GroundingInput {
  const texts = state.groundingTexts || []
  const firstUserTurn = state.turns.find((turn) => turn.role === 'user')
  const customerMessage = firstUserTurn && 'text' in firstUserTurn ? firstUserTurn.text : ''
  return {
    draft,
    customerMessage,
    language: state.language === 'en' ? 'en' : 'th',
    chunks: state.groundingChunks || [],
    evidenceTexts: texts,
    knowledgeMiss: texts.some((text) => text.includes('ไม่พบข้อมูลเรื่อง')),
    codEnabled: shopCodEnabled(state.shop),
    catalog: state.groundingCatalog || [],
    hoursEvidence: [state.groundingHoursText || '', ...(state.groundingChunks || []).map((chunk) => chunk.content)],
    recentCustomerText: state.groundingRecentCustomerText,
  }
}

async function applyGrounding(state: PlanningState, finalText: string): Promise<string> {
  const input = groundingInputFor(state, finalText)
  const customerMessage = input.customerMessage
  const original = checkGrounding(input)
  if (original.unsupported?.length) {
    // Log what triggered the check, with personal data removed.
    console.warn(
      `[grounding] ${original.reason} in ${state.conversationId}: ` +
      original.unsupported.map((sentence) => JSON.stringify(redactPii(sentence).slice(0, 160))).join(' | ')
    )
  }
  const correction = await correctGroundingReply(state, input, original)
  const verdict = correction?.complete ? correction.verdict : original
  let handedOff = state.toolCallsExecuted.some((call) => call.name === 'request_human_agent')
  if (verdict.shouldHandoff && !handedOff) {
    try {
      await state.executor('request_human_agent', {
        reason: `ลูกค้าถามเรื่องที่ยังไม่มีในข้อมูลร้าน: ${verdict.question.slice(0, 180)}`,
        urgency: 'normal',
      }, state.toolCtx)
      state.toolCallsExecuted.push({ name: 'request_human_agent', args: { reason: verdict.reason } })
      handedOff = true
    } catch (err) {
      console.error('[grounding] handoff failed:', err instanceof Error ? err.message : err)
    }
  }
  if (verdict.shouldLog && !state.isPlayground && verdict.question && verdict.reason !== 'small_talk' && verdict.reason !== 'grounded') {
    const conversationId = /^[0-9a-f-]{36}$/i.test(state.conversationId || '') ? state.conversationId : null
    await recordKnowledgeGap(state.toolCtx.supabase, {
      shopId: String(state.shop?.id || ''),
      conversationId,
      question: verdict.question,
      reason: verdict.reason,
    })
  }
  let reply = verdict.text
  if (correction && !correction.complete) {
    const followUp = input.language === 'en'
      ? handedOff ? 'The team will help check the remaining details.' : 'I can only confirm the details above for now.'
      : handedOff ? 'ส่วนที่เหลือส่งให้แอดมินช่วยตรวจสอบแล้วค่ะ' : 'ตอนนี้ยืนยันได้เฉพาะรายละเอียดข้างต้นค่ะ'
    reply = [correction.verdict.text, followUp].join('\n\n')
  }
  // The reply told the customer a person will follow up but no tool told a person.
  // 3 Dec 2026: upset customers were promised "แอดมินจะตรวจสอบให้" and nobody was alerted.
  if (!handedOff && promisesHumanFollowUp(reply)) {
    try {
      await state.executor('request_human_agent', {
        reason: `บอทแจ้งลูกค้าว่าแอดมินจะช่วยดูต่อ: ${customerMessage.slice(0, 180)}`,
        urgency: 'normal',
      }, state.toolCtx)
      state.toolCallsExecuted.push({ name: 'request_human_agent', args: { reason: 'promised_follow_up' } })
      handedOff = true
    } catch (err) {
      console.error('[handoff] promised follow-up handoff failed:', err instanceof Error ? err.message : err)
    }
  }
  // Phase 1.1: a Level-3 turn (rage words / threats — callCenterSupport.ts) must reach a
  // human no matter what the draft says. If the model didn't hand off, do it now with the
  // 4-line case summary so the admin reads the case, not the shouting.
  const frustrationLevel = state.frustration?.level ?? 0
  if (!handedOff && frustrationLevel >= 3) {
    const firstUserTurn = state.turns.find((turn) => turn.role === 'user')
    const latestText = firstUserTurn && 'text' in firstUserTurn ? firstUserTurn.text : customerMessage
    const caseSummary = buildHandoverSummary({
      level: frustrationLevel,
      message: latestText,
      recentCustomerMessages: state.frustrationHistory || [],
    })
    try {
      await state.executor('request_human_agent', {
        reason: 'ลูกค้าโกรธจัด (Level 3) ส่งต่อแอดมินทันที',
        urgency: 'urgent',
        case_summary: caseSummary,
      }, state.toolCtx)
      state.toolCallsExecuted.push({ name: 'request_human_agent', args: { reason: 'frustration_level_3' } })
      handedOff = true
    } catch (err) {
      console.error('[frustration] Level-3 handoff failed:', err instanceof Error ? err.message : err)
    }
  }
  return reply
}

async function finalizeAgentResult(state: PlanningState, finalText: string): Promise<AgentResult> {
  // Take off the private stage tag before grounding and any text-only correction.
  const tagged = extractStageTag(finalText)
  const customerText = toPlainText(await applyGrounding(state, tagged.text)).trim()
  // Sum usage across every step into one AgentUsage — quota/cost accounting
  // counts this as ONE customer message regardless of how many AI calls the
  // plan took internally.
  const usage: AgentUsage | undefined = state.allUsage.length > 0
    ? state.allUsage.reduce((acc, u) => ({
        promptTokens: acc.promptTokens + u.promptTokens,
        completionTokens: acc.completionTokens + u.completionTokens,
        totalTokens: acc.totalTokens + u.totalTokens,
        provider: u.provider,
        cacheReadTokens: (acc.cacheReadTokens || 0) + (u.cacheReadTokens || 0),
        cacheWriteTokens: (acc.cacheWriteTokens || 0) + (u.cacheWriteTokens || 0),
      }))
    : undefined

  const firstUserTurn = state.turns.find((t) => t.role === 'user')
  const userQueryText = firstUserTurn && 'text' in firstUserTurn ? firstUserTurn.text : ''

  const shadowTrace = state.shadowReplay
    ? {
        draft: tagged.text,
        evidenceTexts: [...(state.groundingTexts || [])],
        chunks: [...(state.groundingChunks || [])],
        toolCalls: state.toolCallsExecuted.map((call) => ({ name: call.name, args: call.args })),
      }
    : undefined
  const nextStage = determineNextSalesStage({
    currentStage: state.salesStage,
    modelStage: tagged.stage,
    userQuery: userQueryText,
    executedToolNames: state.toolCallsExecuted.map((t) => t.name),
    hasPendingOrder: state.toolCallsExecuted.some((t) => t.name === 'send_payment_qr'),
    hasCompletedOrder: state.toolCallsExecuted.some((t) => t.name === 'take_order' || t.name === 'book_appointment'),
  })

  // A reply written from the catalog in the prompt still gets the cards of the products it
  // names. Not for a hand-off: a complaint about an item is not a sales carousel.
  if (!state.productsData?.length && state.cardCatalog?.length &&
      !state.toolCallsExecuted.some((call) => call.name === 'request_human_agent')) {
    const named = productsNamedInReply(customerText, state.cardCatalog)
    if (named.length) state.productsData = named
  }

  return {
    text: customerText,
    usage,
    immediateMessages: state.immediateMessages,
    toolCallsExecuted: state.toolCallsExecuted,
    scheduledMessages: state.scheduledMessages,
    productsData: state.productsData,
    salesStage: nextStage,
    ai_confidence: computeConfidence({ text: customerText, toolCallsExecuted: state.toolCallsExecuted, usage, scheduledMessages: state.scheduledMessages }),
    intent: detectIntent(userQueryText, state.toolCallsExecuted.map((t) => t.name)),
    ...(shadowTrace ? { shadowTrace } : {}),
  }
}

// ─── Phase 0 heuristics: confidence + intent (no extra LLM cost) ─────────────

const LOW_CONFIDENCE_PATTERNS = /ไม่แน่ใจ|ขอโทษ|ไม่ทราบ|ยังไม่มีข้อมูล|ไม่สามารถ|ไม่มีข้อมูล/iu;

/** Simple heuristic confidence (0–1) avoiding an extra provider call. */
function computeConfidence(opts: {
  text: string
  toolCallsExecuted: { name: string }[]
  usage?: AgentUsage
  scheduledMessages: { delayMs: number; productName?: string; reason?: string }[]
}): number {
  let confidence = 0.8 // baseline: model gave an answer
  // no tools ran and the reply hedges → lower
  if (opts.toolCallsExecuted.length === 0 && LOW_CONFIDENCE_PATTERNS.test(opts.text)) {
    confidence -= 0.3
  }
  const hasOrder = opts.toolCallsExecuted.some((t) => t.name === 'take_order' || t.name === 'send_payment_qr')
  const hasBooking = opts.toolCallsExecuted.some((t) => t.name === 'book_appointment')
  if (hasOrder || hasBooking) confidence += 0.15 // decisive action → confident closing
  if (opts.toolCallsExecuted.some((t) => t.name === 'escalate_to_human')) confidence -= 0.2
  return Math.max(0.05, Math.min(0.99, Math.round(confidence * 100) / 100))
}

/** Lightweight intent classifier using tool names + keywords already in the codebase. */
export function detectIntent(query: string, executedTools: string[]): string {
  if (executedTools.includes('take_order') || executedTools.includes('send_payment_qr')) return 'purchase'
  if (executedTools.includes('book_appointment')) return 'booking'
  if (executedTools.includes('request_human_agent') || executedTools.includes('escalate_to_human')) return 'handoff'
  if (isKeywordProductQuery(query)) return 'product_query'
  if (/ราคา|ถูก|แพง|ส่วนลด|โปรโม/iu.test(query)) return 'price_inquiry'
  if (/จอง|นัด|เวลา|เปิด-ปิด/iu.test(query)) return 'booking_inquiry'
  if (/สลิป|เงิน|ชำระ|โอน|พร้อมเพย์/iu.test(query)) return 'payment_inquiry'
  if (/ขอคืน|ยกเลิก|เปลี่ยน|คืนเงิน|ปัญหา|ชำรุด|สินค้าเสีย/iu.test(query)) return 'objection'
  return 'info_request'
}

/**
 * Single-call entry point — runs the whole planning loop to completion and
 * returns the final AgentResult. Used by the Chat Playground (which has no
 * need for the ack/push split, since it's already a synchronous UI) and by
 * anything else that just wants "give me the final answer".
 */
export async function processSalesAgentChat(rawRequest: SalesAgentRequest): Promise<AgentResult> {
  const request: SalesAgentRequest = rawRequest.shadowReplay
    ? { ...rawRequest, isPlayground: true, userQuery: redactPii(rawRequest.userQuery || '', REPLAY_REDACTION) }
    : rawRequest
  // Response cache: shop-scoped, first-turn only, never price/stock/order answers.
  const shopId = request.shop?.id
  const userQuery = request.userQuery?.trim()
  const hasHistory = (request.conversationHistory?.length || 0) > 0
  const { isCacheableCustomerQuery, mayStoreResponseCache } = await import('@/lib/ai/responseCache')
  let priorMessageCount = 0
  if (shopId && userQuery && request.conversationId && !hasHistory && !request.isPlayground && isCacheableCustomerQuery(userQuery)) {
    try {
      const db = request.supabaseClient || createAdminClient()
      const { count, error } = await db
        .from('chat_messages')
        .select('id', { count: 'exact', head: true })
        .eq('conversation_id', request.conversationId)
        .eq('shop_id', shopId)
      priorMessageCount = error ? Number.POSITIVE_INFINITY : (count ?? 0)
    } catch {
      priorMessageCount = Number.POSITIVE_INFINITY
    }
  }
  // A reply about the customer's images depends on the images, which the cache key does not see
  const hasImages = (request.attachments?.length || 0) > 0
  const cacheOk = Boolean(shopId && userQuery && !hasImages && mayStoreResponseCache({
    features: request.shop?.features,
    query: userQuery || '',
    hasExplicitHistory: hasHistory,
    isPlayground: request.isPlayground,
    priorMessageCount,
  }))

  if (cacheOk && shopId && userQuery) {
    try {
      const { getCachedResponse } = await import('@/lib/ai/responseCache')
      const cached = await getCachedResponse(shopId, userQuery)
      if (cached) {
        return {
          text: cached,
          immediateMessages: [],
          toolCallsExecuted: [],
          scheduledMessages: [],
          productsData: [],
          ai_confidence: 0.9,
          intent: 'cached_response',
          usage: undefined,
          allUsage: [],
        } as AgentResult
      }
    } catch (err) {
      console.warn('[ResponseCache] lookup failed:', err)
    }
  }

  const prep = await preparePlanningState(request)
  if (prep.quotaExceeded) return quotaExceededResult(prep.language)

  const state = prep.state
  let finalText = ''
  for (; state.step < planningStepLimit(state); state.step++) {
    const outcome = await runPlanningStep(state)
    if (outcome.done) {
      finalText = outcome.finalText
      break
    }
  }
  const result = await finishPlanning(state, finalText)

  // Store in cache if no tools were called (simple text response)
  if (cacheOk && shopId && userQuery && result.text && (!result.toolCallsExecuted || result.toolCallsExecuted.length === 0)) {
    try {
      const { setCachedResponse } = await import('@/lib/ai/responseCache')
      await setCachedResponse(shopId, userQuery, result.text)
    } catch (err) {
      console.warn('[ResponseCache] store failed:', err)
    }
  }

  return result
}

/**
 * Two-phase entry point #1 — runs only the first planning step. If the AI
 * answered directly (no tool call), behaves exactly like
 * `processSalesAgentChat` and returns the final result. If the AI asked for
 * a tool (meaning at least one more AI call is needed), returns the
 * continuation state instead of running it — this is the signal the webhook
 * route uses to send a LINE ack ("กำลังตรวจสอบให้สักครู่นะคะ...") right
 * away, before handing the state to `continueSalesAgentPlanning` to finish
 * in the background (matching the reply-then-push-later shape
 * `verifySlipAndNotify` already uses for slip verification).
 */
export async function startSalesAgentPlanning(request: SalesAgentRequest): Promise<PlanningStart> {
  const prep = await preparePlanningState(request)
  if (prep.quotaExceeded) return { done: true, result: quotaExceededResult(prep.language) }

  const state = prep.state
  const outcome = await runPlanningStep(state)
  state.step += 1

  if (outcome.done) {
    return { done: true, result: await finishPlanning(state, outcome.finalText) }
  }
  return { done: false, state }
}

/** The customer's message this turn answers. */
function customerQuestion(state: PlanningState): string {
  const turns = state.initialTurns || state.turns
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    if (turn.role === 'user' && turn.text) return turn.text
  }
  return ''
}

/**
 * A Lite draft the main model should redo: empty, not answering the question, promising
 * an admin, or failing the grounding check. Only when Lite ran read-only tools, so
 * nothing it did is repeated.
 */
export function liteDraftNeedsMainModel(state: PlanningState, finalText: string): boolean {
  if (!state.liteActive || state.escalated || !state.mainModelName) return false
  if (!state.toolCallsExecuted.every(({ name }) => SHADOW_READ_TOOLS.has(name) || name === 'search_knowledge_base')) return false
  const draft = extractStageTag(finalText).text.trim()
  if (!draft || promisesHumanFollowUp(draft)) return true
  if (replyIgnoresQuestion(draft, customerQuestion(state))) return true
  const verdict = checkGrounding(groundingInputFor(state, draft))
  return verdict.shouldHandoff || Boolean(verdict.unsupported?.length)
}

async function runPlanningLoop(state: PlanningState): Promise<string> {
  for (; state.step < planningStepLimit(state); state.step++) {
    const outcome = await runPlanningStep(state)
    if (outcome.done) return outcome.finalText
  }
  return ''
}

/**
 * Two-phase entry point #2 — resumes a `PlanningState` returned by
 * `startSalesAgentPlanning` (with `done: false`) and runs the remaining
 * steps to completion.
 */
export async function continueSalesAgentPlanning(state: PlanningState): Promise<AgentResult> {
  return finishPlanning(state, await runPlanningLoop(state))
}

/**
 * Every finished plan ends here, whether the first step answered directly or tools ran:
 * a failed Lite draft is redone on the main model, then the reply is finalized.
 * 5 Dec 2026: direct answers skipped the Lite check, so a reply that only repeated the
 * customer's question reached them.
 */
export async function finishPlanning(state: PlanningState, draftText: string): Promise<AgentResult> {
  let finalText = draftText
  if (liteDraftNeedsMainModel(state, finalText)) {
    console.log(`[ModelRouter] Lite draft failed checks; retrying on ${state.mainModelName}`)
    state.escalated = true
    state.modelName = state.mainModelName as string
    state.turns = [...(state.initialTurns || state.turns.slice(0, 1))]
    state.step = 0
    state.toolCallsExecuted = []
    state.productsData = undefined
    finalText = await runPlanningLoop(state)
  }
  finalText = await checkFinishedReply(state, finalText)
  return finalizeAgentResult(state, stripEchoedQuestion(finalText, customerQuestion(state)))
}

const FINISH_CHECK_TIMEOUT_MS = 6_000

/** Tools the finish check's extra pass may use: they look things up and change nothing. */
function finishPassToolAllowed(name: string): boolean {
  return SHADOW_READ_TOOLS.has(name as AgentToolName) || name === 'search_knowledge_base'
}

/**
 * The finish check (finishCheck.ts), for shops that turned it on. One model call judges
 * the draft and updates the customer's checklist. When the bot can still do more itself
 * and nothing it did this turn changed anything, it gets one more pass with read-only
 * tools and rewrites the reply; if that pass fails, the draft is sent as it was.
 * The checklist is saved either way, so the next message starts from it.
 */
async function checkFinishedReply(state: PlanningState, draftText: string): Promise<string> {
  if (!state.finishCheck) return draftText
  const draft = extractStageTag(draftText).text.trim()
  if (!draft) return draftText
  // The chat went to the admin this turn: there is nothing left for the bot to finish
  if (state.toolCallsExecuted.some(({ name }) => name === 'request_human_agent' || name === 'transfer_to_agent')) return draftText

  // Nothing was looked up and no checklist is running: a greeting or a short question
  if (shouldSkipFinishCheck({
    toolCalls: state.toolCallsExecuted.length,
    hasChecklist: Boolean(state.salesChecklist),
    isFirstCustomerTurn: state.isFirstCustomerTurn,
    stage: state.salesStage,
  })) return draftText

  // Each result with what was asked, so the judge can tell a search that used the
  // customer's own words from one that has not tried other words yet
  const askedWith = new Map<string, Record<string, unknown>>()
  for (const turn of state.turns) {
    if (turn.role === 'assistant' && turn.toolCall?.id) askedWith.set(turn.toolCall.id, turn.toolCall.args)
  }
  const toolSteps = state.turns.flatMap((turn) =>
    turn.role === 'tool_result'
      ? [{ name: turn.toolName, args: turn.toolCallId ? askedWith.get(turn.toolCallId) : undefined, result: String(turn.result || '') }]
      : [])
  const prompt = finishCheckPrompt({
    language: state.language === 'en' ? 'en' : 'th',
    customerMessage: customerQuestion(state),
    history: state.historyText || '',
    draft,
    toolSteps,
    previous: state.salesChecklist || null,
  })
  const response = await callCurrentStep({
    ...state,
    step: planningStepLimit(state) - 1, // no tools: the judge only answers
    systemInstruction: prompt,
    staticSystemPrompt: prompt,
    dynamicSystemPrompt: '',
    turns: [{ role: 'user', text: state.language === 'en' ? 'Check the draft.' : 'ตรวจร่างนี้' }],
    replyCorrectionDeadline: AbortSignal.timeout(FINISH_CHECK_TIMEOUT_MS),
  }).catch(() => null)
  if (response?.usage) state.allUsage.push(response.usage)
  const result = response && !response.toolCall ? parseFinishCheck(response.text) : null
  if (!result) return draftText

  if (result.checklist) saveSalesChecklist(state, result.checklist)
  console.log(`[FinishCheck] ${state.conversationId}: ${result.verdict}${result.missing.length ? ` — ${result.missing.join('; ')}` : ''}`)

  if (result.verdict !== 'continue') return draftText
  // An order, booking, payment or note was written this turn: a second pass could repeat it
  if (!state.toolCallsExecuted.every(({ name }) => finishPassToolAllowed(name))) return draftText

  const routing = state.routing
  const turns = state.turns
  state.routing = { ...routing, toolSet: routing.toolSet.filter((tool) => finishPassToolAllowed(tool.name)) }
  state.turns = [
    ...turns,
    { role: 'assistant', text: draftText },
    { role: 'user', text: continuationNote(result.missing, state.language === 'en' ? 'en' : 'th') },
  ]
  state.step = Math.min(state.step + 1, planningStepLimit(state) - 1)
  state.softFail = true
  let revised = ''
  try {
    revised = await runPlanningLoop(state)
  } catch (err) {
    console.error('[FinishCheck] extra pass failed; sending the draft:', err)
  } finally {
    state.routing = routing
    state.softFail = false
  }
  if (!extractStageTag(revised).text.trim()) {
    state.turns = turns
    return draftText
  }
  return revised
}

/** Stores the checklist on the conversation. Live chats only; a failure costs only the hint. */
function saveSalesChecklist(state: PlanningState, checklist: SalesChecklist): void {
  state.salesChecklist = checklist
  if (state.modelCaller || state.isPlayground || state.shadowReplay || !state.conversationId) return
  Promise.resolve(
    state.toolCtx.supabase
      .from('conversations')
      .update({ sales_checklist: checklist })
      .eq('id', state.conversationId)
      .eq('shop_id', state.toolCtx.shopId)
  ).then(({ error }) => {
    if (error) console.warn('[FinishCheck] checklist not saved:', error.message)
  }).catch((err: unknown) => console.warn('[FinishCheck] checklist not saved:', err))
}

// ─────────────────────────────────────────────────────────────────────────────
// Provider: Google Gemini
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Converts the provider-agnostic PlanningTurn[] into Gemini's `contents`
 * array. Verified live (28 กรกฎาคม 2026, Chat Playground) that Gemini's
 * current generateContent API rejects `role: 'function'` for tool results
 * — `400 INVALID_ARGUMENT: "Role 'function' is not supported... USER,
 * ASSISTANT, ..., MODEL, USER"` — so functionResponse parts go on a
 * 'user' turn instead, matching MODEL/USER from that accepted list.
 */
/** Puts the per-customer context ahead of the conversation, for requests whose system prompt is cached. */
function withLeadingContext(contents: any[], context: string): any[] {
  if (!context.trim() || contents.length === 0) return contents
  const [first, ...rest] = contents
  const note = { text: `[ข้อมูลประกอบจากระบบสำหรับลูกค้ารายนี้ — ไม่ใช่ข้อความของลูกค้า]\n${context}` }
  return [{ ...first, parts: [note, ...(first.parts || [])] }, ...rest]
}

export function buildGeminiContents(turns: PlanningTurn[]): any[] {
  return turns.map((turn) => {
    if (turn.role === 'user') {
      const parts: any[] = []
      if (turn.attachments?.length) {
        for (const att of turn.attachments) {
          if (att.type === 'image' && att.base64) {
            parts.push({
              inlineData: {
                mimeType: att.mimeType || 'image/jpeg',
                data: att.base64,
              },
            })
          }
        }
      }
      if (turn.text || parts.length === 0) {
        parts.push({ text: turn.text || '' })
      }
      return { role: 'user', parts }
    }
    if (turn.role === 'assistant') {
      const parts: any[] = []
      if (turn.text) parts.push({ text: turn.text })
      if (turn.toolCall) {
        const fcPart: any = {
          functionCall: {
            id: turn.toolCall.id,
            name: turn.toolCall.name,
            args: turn.toolCall.args,
          },
        }
        // Gemini 3 requires the thought signature on the same Part as the
        // functionCall when we echo model history back after tool execution.
        if (turn.toolCall.thoughtSignature) {
          fcPart.thoughtSignature = turn.toolCall.thoughtSignature
        }
        parts.push(fcPart)
      }
      return { role: 'model', parts }
    }
    // tool_result — Gemini's current API rejects role: 'function' (confirmed
    // live: "Role 'function' is not supported... USER, ASSISTANT, ...
    // MODEL, USER"), unlike the role this used to take in older versions.
    // functionResponse parts go on a 'user' turn instead.
    return {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: turn.toolCallId,
            name: turn.toolName,
            response: { result: turn.result },
          },
        },
      ],
    }
  })
}

async function callGeminiApi(
  systemInstruction: string,
  turns: PlanningTurn[],
  modelName: string,
  apiKey: string,
  toolSet: typeof MASTER_TOOLS,
  state?: PlanningState
): Promise<ProviderStepResult | null> {
  const candidateModels = Array.from(
    new Set([
      modelName,
      'gemini-3.8-flash',
      'gemini-2.5-flash',
      'gemini-3-flash-preview',
    ].filter(Boolean))
  )

  // Gemini 3 thinks before answering and bills it as output; left unset it defaults
  // to a high level, which was most of a turn's tokens and latency for routine sales
  // chat. GEMINI_THINKING_LEVEL (admin page or Vercel) overrides it; 'default' sends none.
  const thinkingLevel = (await platformSecret('GEMINI_THINKING_LEVEL')) || 'low'
  // One budget for every model this provider tries: a provider that hangs (Gemini
  // once took 32s to answer 503) should hand over to the next one, not hold the customer
  const deadline = state?.replyCorrectionDeadline ?? AbortSignal.timeout(GEMINI_TIMEOUT_MS)
  for (const model of candidateModels) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`
      const generationConfig = {
        temperature: 0.7,
        // Gemini 3.x reasons before answering and those thinking tokens are
        // billed against maxOutputTokens too.
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        ...(thinkingLevel !== 'default' ? { thinkingConfig: { thinkingLevel } } : {}),
      }
      const geminiTools = toGeminiTools(toolSet)
      const plainBody = {
        system_instruction: { parts: [{ text: systemInstruction }] },
        contents: buildGeminiContents(turns),
        tools: geminiTools,
        generationConfig,
      }

      // The shop's static prompt and the tools sit in an explicit cache; a request
      // using it may not also carry a system instruction or tools, so this
      // customer's context (history, orders, knowledge) moves to the first turn.
      const cacheName = state && toolSet.length > 0
        ? await getGeminiPromptCache({ apiKey, model, systemText: state.staticSystemPrompt, tools: geminiTools })
        : null
      const post = (body: unknown) => fetch(endpoint, {
        method: 'POST',
        signal: deadline,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      let usedCache = Boolean(cacheName && state)
      let response = usedCache && state
        ? await post({
            cachedContent: cacheName,
            contents: withLeadingContext(plainBody.contents, state.dynamicSystemPrompt),
            generationConfig,
          })
        : await post(plainBody)
      if (!response.ok && cacheName) {
        console.warn(`[Gemini cache] request with ${cacheName} failed ${response.status}:`, (await response.text()).slice(0, 300), '— retrying uncached')
        dropGeminiPromptCache(cacheName)
        usedCache = false
        response = await post(plainBody)
      }

      if (!response.ok) {
        const errBody = await response.text()
        console.error(`[Gemini Error] ${response.status} model=${model}:`, errBody.slice(0, 500))
        if (state) {
          state.lastProviderError = `Gemini (${model}) ${response.status}: ${errBody.slice(0, 150)}`
        }
        if (response.status === 404 || response.status === 400) {
          continue
        }
        return null
      }

      const data = await response.json()
      const candidate = data.candidates?.[0]
      const parts: any[] = candidate?.content?.parts || []
      const truncated = candidate?.finishReason === 'MAX_TOKENS'

      let replyText = ''
      let toolCall: IdentifiedToolCall | undefined

      // Gemini thinking signatures are part-level metadata. Depending on the
      // REST/SDK surface they can be exposed as thoughtSignature or
      // thought_signature, and in some responses they appear on the part before
      // the functionCall. Capture either spelling and echo it back unchanged.
      let pendingThoughtSig: string | undefined

      for (const part of parts) {
        const partThoughtSignature = part.thoughtSignature || part.thought_signature
        if (partThoughtSignature) {
          pendingThoughtSig = partThoughtSignature
        }

        // Skip thought content but capture its signature
        if (part.thought) {
          continue
        }
        if (part.text) replyText += part.text
        if (part.functionCall) {
          toolCall = {
            name: part.functionCall.name as AgentToolName,
            args: part.functionCall.args || {},
            id: part.functionCall.id,
            // thought_signature can be on the functionCall part itself or
            // from a preceding thought part — accept either.
            thoughtSignature:
              partThoughtSignature ||
              part.functionCall.thoughtSignature ||
              part.functionCall.thought_signature ||
              pendingThoughtSig,
          }
        }
      }

      if (!replyText && !toolCall) {
        if (state) state.lastProviderError = `Gemini (${model}): ตอบกลับเป็นข้อความว่าง`
        continue
      }

      const usageMeta = data.usageMetadata
      const usage: AgentUsage | undefined = usageMeta
        ? {
            promptTokens: usageMeta.promptTokenCount || 0,
            // Thinking tokens are billed as output, so they belong in the cost
            completionTokens: (usageMeta.candidatesTokenCount || 0) + (usageMeta.thoughtsTokenCount || 0),
            totalTokens: usageMeta.totalTokenCount || 0,
            provider: 'gemini',
            cacheReadTokens: usageMeta.cachedContentTokenCount || 0,
          }
        : undefined
      if (usageMeta) {
        console.log(
          `[Gemini usage] step ${state?.step ?? '?'} ${model}${usedCache ? ' (explicit cache)' : ''}: prompt ${usageMeta.promptTokenCount || 0}` +
          ` (cached ${usageMeta.cachedContentTokenCount || 0}), thinking ${usageMeta.thoughtsTokenCount || 0},` +
          ` output ${usageMeta.candidatesTokenCount || 0}, tools ${toolSet.length}`
        )
      }

      if (truncated) {
        console.warn(
          `[Gemini] Response hit MAX_TOKENS (thinking ${usageMeta?.thoughtsTokenCount ?? '?'} + output ${usageMeta?.candidatesTokenCount ?? '?'} of ${MAX_OUTPUT_TOKENS}) — reply was cut off mid-sentence.`
        )
      }

      return { text: replyText.trim(), toolCall, usage, truncated }
    } catch (err: any) {
      if (isTimeout(err)) {
        console.error(`[Gemini Timeout] model=${model} after ${GEMINI_TIMEOUT_MS}ms`)
        if (state) state.lastProviderError = `Gemini timeout`
        return null
      }
      console.error(`[Gemini Exception] model=${model}:`, err)
      if (state) {
        state.lastProviderError = `Gemini (${model}) exception: ${err?.message || String(err)}`
      }
    }
  }

  return null
}

// ─────────────────────────────────────────────────────────────────────────────
// Provider: Anthropic Claude
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Converts PlanningTurn[] into Claude's `messages` array. Per Claude's
 * documented multi-turn format: the assistant's content (including the
 * tool_use block) is echoed back exactly as received, then a new user
 * message carries ONLY a tool_result block referencing that tool_use's id.
 */
/**
 * Thinking off (or as low as the model allows) for a chat reply: on Claude 5.x models it is on
 * by default, billed as output and adds latency. Each model accepts a different setting and
 * the wrong one is a 400 - Haiku 5.5, Sonnet 5 and Opus 5 take "disabled", Sonnet 5.5 takes
 * "between_tools", Opus 5.5 and Fable cannot turn it off, so they get low effort. Older
 * models do not think unless asked.
 */
export function claudeThinkingParams(model: string): Record<string, unknown> {
  if (/^claude-sonnet-5-5/.test(model)) return { thinking: { type: 'between_tools' } }
  if (/^claude-(?:opus-5-5|fable-|mythos-)/.test(model)) return { output_config: { effort: 'low' } }
  if (/^claude-(?:haiku-5-5|sonnet-5|opus-5)(?:$|[^-\d])/.test(model)) return { thinking: { type: 'disabled' } }
  return {}
}

/** The Messages API body: the per-shop prompt cached, the per-customer part after it. */
export function claudeRequestBody(input: {
  model: string
  staticSystemPrompt: string
  dynamicSystemPrompt: string
  turns: PlanningTurn[]
  toolSet: typeof MASTER_TOOLS
  maxTokens: number
}): Record<string, unknown> {
  return {
    model: input.model,
    max_tokens: input.maxTokens,
    ...claudeThinkingParams(input.model),
    system: [
      { type: 'text', text: input.staticSystemPrompt, cache_control: { type: 'ephemeral' } },
      ...(input.dynamicSystemPrompt.trim() ? [{ type: 'text', text: input.dynamicSystemPrompt }] : []),
    ],
    tools: toClaudeTools(input.toolSet),
    messages: buildClaudeMessages(input.turns),
  }
}

export function buildClaudeMessages(turns: PlanningTurn[]): any[] {
  const messages: any[] = []
  for (const turn of turns) {
    if (turn.role === 'user') {
      if (turn.attachments?.length) {
        const content: any[] = []
        for (const att of turn.attachments) {
          if (att.type === 'image' && att.base64) {
            content.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: att.mimeType || 'image/jpeg',
                data: att.base64,
              },
            })
          }
        }
        if (turn.text || content.length === 0) {
          content.push({ type: 'text', text: turn.text || '' })
        }
        messages.push({ role: 'user', content })
      } else {
        messages.push({ role: 'user', content: turn.text })
      }
    } else if (turn.role === 'assistant') {
      const content: any[] = []
      if (turn.text) content.push({ type: 'text', text: turn.text })
      if (turn.toolCall) {
        content.push({ type: 'tool_use', id: turn.toolCall.id, name: turn.toolCall.name, input: turn.toolCall.args })
      }
      messages.push({ role: 'assistant', content })
    } else {
      // tool_result — must be its own user message containing only tool_result blocks
      messages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: turn.toolCallId, content: turn.result }],
      })
    }
  }
  return messages
}

async function callClaudeApi(
  staticSystemPrompt: string,
  dynamicSystemPrompt: string,
  turns: PlanningTurn[],
  apiKey: string,
  toolSet: typeof MASTER_TOOLS,
  state?: PlanningState
): Promise<ProviderStepResult | null> {
  const candidateModels = Array.from(
    new Set(
      [
        await platformSecret('CLAUDE_MODEL'),
        'claude-sonnet-5-5',
        'claude-haiku-5-5',
      ].filter(Boolean)
    )
  ) as string[]

  // One budget for every model this provider tries: a provider that hangs (Gemini
  // once took 32s to answer 503) should hand over to the next one, not hold the customer
  const deadline = state?.replyCorrectionDeadline ?? AbortSignal.timeout(FALLBACK_TIMEOUT_MS)
  for (const model of candidateModels) {
    try {
      // Prompt caching: the static block (bot identity, knowledge base,
      // products, payment info — stable per shop) is tagged cache_control so
      // Claude only bills full price for it once per 5-minute/1-hour window;
      // the dynamic block (customer profile, chat history) is never cached
      // since it changes per customer/message. Below Claude's 1024-token
      // cacheable minimum this just silently doesn't activate — no error.
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: deadline,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(claudeRequestBody({
          model, staticSystemPrompt, dynamicSystemPrompt, turns, toolSet, maxTokens: MAX_OUTPUT_TOKENS,
        })),
      })

      if (!response.ok) {
        const errText = await response.text()
        console.error(`[Claude Error] ${response.status} model=${model}:`, errText.slice(0, 500))
        if (state) {
          state.lastProviderError = `Claude (${model}) ${response.status}: ${errText.slice(0, 150)}`
        }
        if (response.status === 404 || (response.status === 400 && errText.includes('not_found_error'))) {
          continue
        }
        return null
      }

      const data = await response.json()
      const blocks: any[] = data.content || []

      let replyText = ''
      let toolCall: IdentifiedToolCall | undefined

      for (const block of blocks) {
        if (block.type === 'text') replyText += block.text
        if (block.type === 'tool_use') {
          toolCall = { name: block.name as AgentToolName, args: block.input || {}, id: block.id }
        }
      }

      if (!replyText && !toolCall) {
        if (state) state.lastProviderError = `Claude (${model}): ตอบกลับเป็นข้อความว่าง`
        continue
      }

      const usageData = data.usage
      const usage: AgentUsage | undefined = usageData
        ? {
            promptTokens: usageData.input_tokens || 0,
            completionTokens: usageData.output_tokens || 0,
            totalTokens:
              (usageData.input_tokens || 0) +
              (usageData.output_tokens || 0) +
              (usageData.cache_creation_input_tokens || 0) +
              (usageData.cache_read_input_tokens || 0),
            provider: 'claude',
            cacheReadTokens: usageData.cache_read_input_tokens || 0,
            cacheWriteTokens: usageData.cache_creation_input_tokens || 0,
          }
        : undefined

      const truncated = data.stop_reason === 'max_tokens'
      if (truncated) {
        console.warn(`[Claude] Response hit max_tokens (${MAX_OUTPUT_TOKENS}) — reply was cut off mid-sentence.`)
      }

      return { text: replyText.trim(), toolCall, usage, truncated }
    } catch (err: any) {
      if (isTimeout(err)) {
        console.error(`[Claude Timeout] model=${model} after ${FALLBACK_TIMEOUT_MS}ms`)
        if (state) state.lastProviderError = `Claude timeout`
        return null
      }
      console.error(`[Claude Exception] model=${model}:`, err)
      if (state) {
        state.lastProviderError = `Claude (${model}) exception: ${err?.message || String(err)}`
      }
    }
  }

  return null
}

// ─────────────────────────────────────────────────────────────────────────────
// Provider: OpenAI
// ─────────────────────────────────────────────────────────────────────────────

/** Converts PlanningTurn[] into OpenAI's `messages` array (stable, long-standing format — assistant message with tool_calls, then a role:'tool' message per result). */
export function buildOpenAiMessages(systemInstruction: string, turns: PlanningTurn[]): any[] {
  const messages: any[] = [{ role: 'system', content: systemInstruction }]
  for (const turn of turns) {
    if (turn.role === 'user') {
      if (turn.attachments?.length) {
        const content: any[] = []
        if (turn.text) {
          content.push({ type: 'text', text: turn.text })
        }
        for (const att of turn.attachments) {
          if (att.type === 'image') {
            if (att.base64) {
              content.push({
                type: 'image_url',
                image_url: { url: `data:${att.mimeType || 'image/jpeg'};base64,${att.base64}` },
              })
            } else if (att.url) {
              content.push({
                type: 'image_url',
                image_url: { url: att.url },
              })
            }
          }
        }
        messages.push({ role: 'user', content: content.length > 0 ? content : turn.text })
      } else {
        messages.push({ role: 'user', content: turn.text })
      }
    } else if (turn.role === 'assistant') {
      const msg: any = { role: 'assistant', content: turn.text || null }
      if (turn.toolCall) {
        msg.tool_calls = [{
          id: turn.toolCall.id,
          type: 'function',
          function: { name: turn.toolCall.name, arguments: JSON.stringify(turn.toolCall.args) },
        }]
      }
      messages.push(msg)
    } else {
      messages.push({ role: 'tool', tool_call_id: turn.toolCallId, content: turn.result })
    }
  }
  return messages
}

export interface CallOpenAiCompatibleParams {
  providerName: string
  baseUrl: string
  apiKey: string
  candidateModels: string[]
  systemInstruction: string
  turns: PlanningTurn[]
  toolSet: typeof MASTER_TOOLS
  extraHeaders?: Record<string, string>
  state?: PlanningState
}

/**
 * Output-length parameters by model. gpt-5 and later reject max_tokens with a 400 and want
 * max_completion_tokens; reasoning is off for chat replies. 4 Dec 2026: gpt-6-luna failed
 * every call because only gpt-5* got the new parameters.
 */
export function openAiTokenParams(model: string, maxTokens: number): Record<string, unknown> {
  return /^gpt-(?:[5-9]|\d{2,})/.test(model)
    ? { max_completion_tokens: maxTokens, reasoning_effort: 'none' }
    : { max_tokens: maxTokens }
}

/** Token usage from an OpenAI-compatible response, with the cached share of the prompt. */
export function openAiUsage(usageData: any): AgentUsage | undefined {
  if (!usageData) return undefined
  const cached = Number(usageData.prompt_tokens_details?.cached_tokens || 0)
  return {
    promptTokens: usageData.prompt_tokens || 0,
    completionTokens: usageData.completion_tokens || 0,
    totalTokens: usageData.total_tokens || 0,
    provider: 'openai',
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
  }
}

export async function callOpenAiCompatibleApi(params: CallOpenAiCompatibleParams): Promise<ProviderStepResult | null> {
  const { providerName, baseUrl, apiKey, candidateModels, systemInstruction, turns, toolSet, extraHeaders, state } = params
  const deadline = state?.replyCorrectionDeadline ?? AbortSignal.timeout(FALLBACK_TIMEOUT_MS)

  for (const model of candidateModels) {
    try {
      const response = await fetch(baseUrl, {
        method: 'POST',
        signal: deadline,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...(extraHeaders || {}),
        },
        body: JSON.stringify({
          model,
          messages: buildOpenAiMessages(systemInstruction, turns),
          ...(toolSet.length > 0 ? { tools: toOpenAITools(toolSet), tool_choice: 'auto' } : {}),
          ...openAiTokenParams(model, MAX_OUTPUT_TOKENS),
        }),
      })

      if (!response.ok) {
        const errText = await response.text()
        console.error(`[${providerName} Error] ${response.status} model=${model}:`, errText.slice(0, 500))
        if (state) {
          state.lastProviderError = `${providerName} (${model}) ${response.status}: ${errText.slice(0, 150)}`
        }
        if (response.status === 404 || response.status === 400) {
          continue
        }
        return null
      }

      const data = await response.json()
      const message = data.choices?.[0]?.message
      if (!message) continue

      const replyText = message.content || ''
      let toolCall: IdentifiedToolCall | undefined

      if (message.tool_calls?.length > 0) {
        const tc = message.tool_calls[0]
        if (tc.function?.name) {
          try {
            toolCall = {
              name: tc.function.name as AgentToolName,
              args: JSON.parse(tc.function.arguments || '{}'),
              id: tc.id,
            }
          } catch {
            console.error(`[${providerName}] tool_call parse error`)
          }
        }
      }

      if (!replyText && !toolCall) {
        if (state) state.lastProviderError = `${providerName} (${model}): ตอบกลับเป็นข้อความว่าง`
        continue
      }

      const usage = openAiUsage(data.usage)

      const truncated = data.choices?.[0]?.finish_reason === 'length'
      if (truncated) {
        console.warn(`[${providerName}] Response hit max_tokens (${MAX_OUTPUT_TOKENS}) — reply was cut off mid-sentence.`)
      }

      return { text: replyText.trim(), toolCall, usage, truncated }
    } catch (err: any) {
      if (isTimeout(err)) {
        console.error(`[${providerName} Timeout] model=${model} after ${FALLBACK_TIMEOUT_MS}ms`)
        if (state) state.lastProviderError = `${providerName} timeout`
        return null
      }
      console.error(`[${providerName} Exception] model=${model}:`, err)
      if (state) {
        state.lastProviderError = `${providerName} (${model}) exception: ${err?.message || String(err)}`
      }
    }
  }

  return null
}

async function callOpenAiApi(
  systemInstruction: string,
  turns: PlanningTurn[],
  apiKey: string,
  toolSet: typeof MASTER_TOOLS,
  state?: PlanningState
): Promise<ProviderStepResult | null> {
  const candidateModels = Array.from(
    new Set(
      [
        await platformSecret('OPENAI_MODEL'),
        'gpt-5.6-luna',
        'gpt-4o-mini',
      ].filter(Boolean)
    )
  ) as string[]

  return callOpenAiCompatibleApi({
    providerName: 'openai',
    baseUrl: 'https://api.openai.com/v1/chat/completions',
    apiKey,
    candidateModels,
    systemInstruction,
    turns,
    toolSet,
    state,
  })
}
