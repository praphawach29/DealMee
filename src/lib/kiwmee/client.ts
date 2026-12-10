/**
 * Kiwmee booking bridge client for DealMee.
 * Fetches public brand/branch/offering context and live slot availability
 * from Kiwmee without storing any Kiwmee booking records inside DealMee.
 */

export interface KiwmeeIntegrationConfig {
  enabled?: boolean
  aiContextUrl?: string
  baseUrl?: string
  brandId?: string
  brandName?: string
}

export interface KiwmeeOffering {
  id: string
  category?: string | null
  name: string
  description?: string | null
  durationMinutes?: number | null
  priceAmount?: number | null
  priceUnit?: string | null
}

export interface KiwmeeBranch {
  id: string
  slug: string
  name: string
  kind?: string | null
  address?: string | null
  mapUrl?: string | null
  todayHours?: string | null
  bookingUrl?: string | null
  bookingLiffUrl?: string | null
  servicesUrl?: string | null
  myBookingsUrl?: string | null
  offerings?: KiwmeeOffering[]
}

export interface KiwmeeBrandContext {
  brand: {
    id: string
    name: string
    logoUrl?: string | null
    liffId?: string | null
    directoryUrl?: string | null
    bookingLiffUrl?: string | null
  }
  branches: KiwmeeBranch[]
}

export interface KiwmeeSlotItem {
  time: string
  label?: string
  available: boolean
  reason?: string | null
}

export interface KiwmeeSlotsResponse {
  shop: {
    slug: string
    name: string
    bookingUrl?: string | null
    bookingLiffUrl?: string | null
  }
  date: string
  offeringId?: string | null
  availableCount: number
  slots: KiwmeeSlotItem[]
}

const CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 100
const contextCache = new Map<string, { data: KiwmeeBrandContext; expiresAt: number }>()

/** Clears the in-memory Kiwmee context cache (mainly for tests). */
export function clearKiwmeeCache() {
  contextCache.clear()
}

/**
 * Extracts `baseUrl` and `brandId` from a Kiwmee AI Context URL such as
 * `https://kiwmee.up.railway.app/api/b/brand/<brandId>/ai-context`.
 */
export function parseKiwmeeAiContextUrl(rawUrl: string): {
  ok: true
  aiContextUrl: string
  baseUrl: string
  brandId: string
} | { ok: false; error: string } {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) {
    return { ok: false, error: 'กรุณากรอก AI Context URL จาก Kiwmee' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'รูปแบบ URL ไม่ถูกต้อง (ต้องขึ้นต้นด้วย https:// หรือ http://)' }
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { ok: false, error: 'URL ต้องใช้โปรโตคอล http หรือ https เท่านั้น' }
  }
  const match = parsed.pathname.match(/^(.*)\/api\/b\/brand\/([^/]+)\/ai-context\/?$/i)
  if (!match) {
    return {
      ok: false,
      error: 'URL ต้องลงท้ายด้วย /api/b/brand/<brandId>/ai-context (คัดลอกได้จากหน้าตั้งค่า LINE OA แบรนด์ใน Kiwmee)',
    }
  }
  const prefix = match[1].replace(/\/+$/, '')
  const brandId = decodeURIComponent(match[2]).trim()
  if (!brandId) {
    return { ok: false, error: 'ไม่พบ Brand ID ใน URL' }
  }
  const baseUrl = `${parsed.origin}${prefix}`
  const aiContextUrl = `${baseUrl}/api/b/brand/${encodeURIComponent(brandId)}/ai-context`
  return { ok: true, aiContextUrl, baseUrl, brandId }
}

/** Reads Kiwmee integration config from `shop.features.kiwmee_integration`. */
export function getKiwmeeConfig(shop: { features?: Record<string, any> | null } | null | undefined): KiwmeeIntegrationConfig | null {
  const raw = shop?.features?.kiwmee_integration
  if (!raw || typeof raw !== 'object') return null
  const enabled = raw.enabled === true
  const aiContextUrl = typeof raw.aiContextUrl === 'string' ? raw.aiContextUrl.trim() : ''
  let baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim().replace(/\/+$/, '') : ''
  let brandId = typeof raw.brandId === 'string' ? raw.brandId.trim() : ''

  if ((!baseUrl || !brandId) && aiContextUrl) {
    const parsed = parseKiwmeeAiContextUrl(aiContextUrl)
    if (parsed.ok) {
      baseUrl = parsed.baseUrl
      brandId = parsed.brandId
    }
  }

  return {
    enabled,
    aiContextUrl,
    baseUrl,
    brandId,
    brandName: typeof raw.brandName === 'string' ? raw.brandName : undefined,
  }
}

/** Returns true when Kiwmee booking bridge is enabled and has a valid target. */
export function isKiwmeeBridgeActive(shop: { features?: Record<string, any> | null } | null | undefined): boolean {
  const cfg = getKiwmeeConfig(shop)
  return Boolean(cfg?.enabled && cfg.baseUrl && cfg.brandId)
}

/** Fetches and caches brand + branches + offerings from Kiwmee. */
export async function fetchKiwmeeAiContext(
  config: KiwmeeIntegrationConfig,
  options?: { bypassCache?: boolean; timeoutMs?: number; fetchFn?: typeof fetch }
): Promise<KiwmeeBrandContext | null> {
  const baseUrl = (config.baseUrl || '').replace(/\/+$/, '')
  const brandId = (config.brandId || '').trim()
  const url = config.aiContextUrl || (baseUrl && brandId ? `${baseUrl}/api/b/brand/${encodeURIComponent(brandId)}/ai-context` : '')
  if (!url) return null

  if (!options?.bypassCache) {
    const cached = contextCache.get(url)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data
    }
  }

  const doFetch = options?.fetchFn || fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 4500)
  try {
    const res = await doFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
      cache: 'no-store',
    })
    if (!res.ok) return null
    const raw = await res.json()
    const data = (raw?.data && typeof raw.data === 'object' ? raw.data : raw) as KiwmeeBrandContext
    if (!data?.brand?.id || !Array.isArray(data.branches)) return null

    if (contextCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = contextCache.keys().next().value
      if (oldestKey) contextCache.delete(oldestKey)
    }
    contextCache.set(url, { data, expiresAt: Date.now() + CONTEXT_CACHE_TTL_MS })
    return data
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Normalizes YYYY-MM-DD or DD/MM/YYYY (including Thai Buddhist Era years) into YYYY-MM-DD. */
export function normalizeKiwmeeDate(rawDate: string): string {
  const s = String(rawDate || '').trim()
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (iso) {
    let year = Number(iso[1])
    if (year >= 2400) year -= 543
    return `${String(year).padStart(4, '0')}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`
  }
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  if (dmy) {
    let year = Number(dmy[3])
    if (year >= 2400) year -= 543
    return `${String(year).padStart(4, '0')}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`
  }
  return s
}

/** Fetches live available slots for a Kiwmee branch slug and date (YYYY-MM-DD). */
export async function fetchKiwmeeSlots(
  params: { baseUrl: string; slug: string; date: string; offeringId?: string },
  options?: { timeoutMs?: number; fetchFn?: typeof fetch }
): Promise<{ ok: true; data: KiwmeeSlotsResponse } | { ok: false; error: string }> {
  const baseUrl = (params.baseUrl || '').replace(/\/+$/, '')
  const slug = (params.slug || '').trim()
  const date = normalizeKiwmeeDate(params.date || '')
  if (!baseUrl || !slug || !date) {
    return { ok: false, error: 'ข้อมูลสำหรับเช็กคิวไม่ครบ (baseUrl, slug, date)' }
  }

  const qs = new URLSearchParams({ date })
  if (params.offeringId?.trim()) {
    qs.set('offeringId', params.offeringId.trim())
  }
  const url = `${baseUrl}/api/b/${encodeURIComponent(slug)}/ai-slots?${qs.toString()}`
  const doFetch = options?.fetchFn || fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 5000)

  try {
    const res = await doFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
      cache: 'no-store',
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      const errMsg = typeof body?.error === 'string'
        ? body.error
        : body?.error?.message || `Kiwmee ตอบกลับสถานะ ${res.status}`
      return {
        ok: false,
        error: errMsg,
      }
    }
    const payload = (body?.data && typeof body.data === 'object' ? body.data : body) as KiwmeeSlotsResponse
    if (!payload?.shop?.slug || !Array.isArray(payload.slots)) {
      return { ok: false, error: 'ข้อมูลเวลาว่างจาก Kiwmee ไม่สมบูรณ์' }
    }
    return { ok: true, data: payload }
  } catch (err: any) {
    return {
      ok: false,
      error: err?.name === 'AbortError' ? 'เชื่อมต่อระบบ Kiwmee นานเกินกำหนด' : 'ไม่สามารถเชื่อมต่อระบบ Kiwmee ได้ในขณะนี้',
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Formats Kiwmee brand, branches, and offerings into concise AI prompt context. */
export function formatKiwmeeContextForPrompt(ctx: KiwmeeBrandContext | null): string {
  if (!ctx?.brand) return ''
  const branches = Array.isArray(ctx.branches) ? ctx.branches : []
  const branchLines = branches.slice(0, 12).map((b) => {
    const offerings = (b.offerings || []).slice(0, 20).map((o) => {
      const price = o.priceAmount != null ? `${Number(o.priceAmount).toLocaleString('th-TH')} บาท${o.priceUnit ? `/${o.priceUnit}` : ''}` : 'สอบถามราคา'
      const dur = o.durationMinutes ? ` (${o.durationMinutes} นาที)` : ''
      return `    - ${o.name}${dur}: ${price} [offeringId: ${o.id}]`
    })
    const liff = b.bookingLiffUrl || b.bookingUrl || ''
    return [
      `  • สาขา "${b.name}" [branch_slug: ${b.slug}]${b.todayHours ? ` · เวลาวันนี้: ${b.todayHours}` : ''}`,
      b.address ? `    ที่อยู่: ${b.address}` : '',
      liff ? `    ลิงก์จองคิว: ${liff}` : '',
      offerings.length > 0 ? `    บริการ/แพ็กเกจ:\n${offerings.join('\n')}` : '    บริการ: (ดูทั้งหมดในหน้าจองคิว)',
    ].filter(Boolean).join('\n')
  })

  const brandBookingUrl = ctx.brand.bookingLiffUrl || ctx.brand.directoryUrl || ''
  return [
    `[KIWMEE BOOKING SYSTEM — ระบบจองคิวของแบรนด์ "${ctx.brand.name}"]`,
    brandBookingUrl ? `- ลิงก์รวมทุกสาขา: ${brandBookingUrl}` : '',
    branchLines.length > 0 ? `- รายชื่อสาขาและบริการ:\n${branchLines.join('\n')}` : '- ยังไม่มีสาขาที่เปิดใช้งาน',
    '',
    'กติกาการตอบเรื่องจองคิว (สำคัญมาก):',
    '1. คุณเป็นพนักงานขายที่คอยให้คำแนะนำบริการและช่วยเช็กคิวให้ลูกค้า แต่ "ห้าม" รับจองหรือบันทึกคิวลงระบบ DealMee เองเด็ดขาด',
    '2. ถ้าลูกค้าถามเวลาว่างของวันใดวันหนึ่ง ให้เรียกเครื่องมือ `check_kiwmee_slots` โดยส่ง `branch_slug` และ `date` (รูปแบบ YYYY-MM-DD เช่น 2026-12-15) เพื่อเช็กคิวสดจาก Kiwmee',
    '3. เมื่อลูกค้าต้องการจองคิวหรือสนใจทำรายการ ให้เรียกเครื่องมือ `send_kiwmee_booking_link` (หรือใช้ลิงก์ที่ `check_kiwmee_slots` ส่งกลับ) เพื่อส่งการ์ดปุ่มกดจองคิว Kiwmee ให้ลูกค้ากดเข้าไปจองด้วยตัวเอง',
    '4. ห้ามแต่งเวลาว่างหรือราคาบริการขึ้นเอง ให้ตอบเฉพาะข้อมูลจริงจากรายการด้านบนและผลลัพธ์ของ `check_kiwmee_slots` เท่านั้น',
  ].filter(Boolean).join('\n')
}

/** Builds a LINE Flex bubble inviting the customer to book via Kiwmee LIFF/Web. */
export function buildLineFlexKiwmeeBookingMessage(params: {
  brandName?: string
  branchName: string
  todayHours?: string | null
  dateLabel?: string
  availableTimes?: string[]
  note?: string
  bookingUrl: string
  myBookingsUrl?: string | null
}) {
  const title = params.branchName || params.brandName || 'จองคิวออนไลน์'
  const timesPreview = (params.availableTimes || []).slice(0, 8).join(', ')
  const bodyContents: any[] = [
    {
      type: 'text',
      text: title,
      weight: 'bold',
      size: 'md',
      color: '#1E1B4B',
      wrap: true,
    },
  ]

  if (params.brandName && params.brandName !== params.branchName) {
    bodyContents.push({
      type: 'text',
      text: params.brandName,
      size: 'xs',
      color: '#64748B',
      margin: 'xs',
      wrap: true,
    })
  }

  if (params.todayHours) {
    bodyContents.push({
      type: 'text',
      text: `เวลาทำการ: ${params.todayHours}`,
      size: 'xs',
      color: '#475569',
      margin: 'sm',
      wrap: true,
    })
  }

  if (params.dateLabel && timesPreview) {
    bodyContents.push({
      type: 'box',
      layout: 'vertical',
      margin: 'md',
      paddingAll: 'sm',
      backgroundColor: '#F5F3FF',
      cornerRadius: 'md',
      contents: [
        {
          type: 'text',
          text: `เวลาว่างวันที่ ${params.dateLabel}`,
          size: 'xs',
          weight: 'bold',
          color: '#5B21B6',
        },
        {
          type: 'text',
          text: timesPreview + ((params.availableTimes?.length || 0) > 8 ? ' ...' : ''),
          size: 'xs',
          color: '#334155',
          margin: 'xs',
          wrap: true,
        },
      ],
    })
  }

  if (params.note) {
    bodyContents.push({
      type: 'text',
      text: params.note,
      size: 'xs',
      color: '#475569',
      margin: 'sm',
      wrap: true,
    })
  }

  const footerButtons: any[] = [
    {
      type: 'button',
      style: 'primary',
      color: '#6D28D9',
      height: 'sm',
      action: {
        type: 'uri',
        label: 'จองคิวเลย',
        uri: params.bookingUrl,
      },
    },
  ]

  if (params.myBookingsUrl) {
    footerButtons.push({
      type: 'button',
      style: 'secondary',
      height: 'sm',
      margin: 'sm',
      action: {
        type: 'uri',
        label: 'ดูคิวของฉัน',
        uri: params.myBookingsUrl,
      },
    })
  }

  return {
    type: 'flex',
    altText: `จองคิว ${title} ผ่าน Kiwmee`,
    contents: {
      type: 'bubble',
      size: 'kilo',
      header: {
        type: 'box',
        layout: 'horizontal',
        backgroundColor: '#6D28D9',
        paddingAll: 'md',
        contents: [
          {
            type: 'text',
            text: '📅 จองคิวออนไลน์ Kiwmee',
            color: '#FFFFFF',
            weight: 'bold',
            size: 'sm',
          },
        ],
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'xs',
        contents: bodyContents,
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'xs',
        contents: footerButtons,
      },
    },
  }
}
