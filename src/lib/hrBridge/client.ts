/**
 * External HR / Attendance bridge client for DealMee (e.g. CheckMee or compatible HR apps).
 * Fetches company context (work locations, leave defaults, LIFF check-in URL)
 * and employee-scoped attendance/leave data authenticated by per-company API key
 * + the chatting employee's LINE User ID. Never stores HR records inside DealMee.
 */

import { normalizeKiwmeeDate } from '@/lib/kiwmee/client'

export interface HrBridgeConfig {
  enabled?: boolean
  bridgeUrl?: string
  companyId?: string
  apiKey?: string
  companyName?: string
}

export interface HrWorkLocation {
  id: string
  name: string
  address?: string | null
  workStartTime?: string | null
  workEndTime?: string | null
  workDays?: number[] | null
}

export interface HrCompanyContext {
  company: {
    id: string
    name: string
    checkinLiffUrl?: string | null
  }
  workSettings?: {
    workStartTime?: string | null
    workEndTime?: string | null
    lateThresholdMinutes?: number | null
    workDays?: number[] | null
  } | null
  locations: HrWorkLocation[]
  leaveDefaults: {
    sickDays: number
    personalDays: number
    vacationDays: number
  }
  leaveRules?: {
    sickDocumentRequiredDays?: number
    sickAdvanceDays?: number
    personalAdvanceDays?: number
    vacationAdvanceDays?: number
    sickBackdateDays?: number
    personalBackdateDays?: number
    vacationBackdateDays?: number
    dayOffEnabled?: boolean
    monthlyDayOff?: number
  } | null
  upcomingHolidays?: Array<{ date: string; name: string }>
  employeeGuides?: {
    checkin?: string[]
    leaveRequest?: string[]
    correctionAndOt?: string[]
  } | null
}

export interface HrAttendanceResponse {
  found: boolean
  message?: string
  employeeName?: string
  date?: string
  records?: Array<{
    date: string
    status: string
    check_in_time?: string | null
    check_out_time?: string | null
    check_in_location_name?: string | null
    check_out_location_name?: string | null
    work_hours?: number | null
  }>
}

export interface HrLeaveQuotaResponse {
  found: boolean
  message?: string
  employeeName?: string
  year?: string
  quotas?: {
    sick: { total: number; used: number; remaining: number }
    personal: { total: number; used: number; remaining: number }
    vacation: { total: number; used: number; remaining: number }
  }
}

const CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 100
const contextCache = new Map<string, { data: HrCompanyContext; expiresAt: number }>()

/** Clears the in-memory HR bridge context cache (mainly for tests). */
export function clearHrBridgeCache() {
  contextCache.clear()
}

/**
 * Validates an HR Bridge URL such as
 * `https://<project>.supabase.co/functions/v1/ai-bridge?company_id=<uuid>`.
 */
export function parseHrBridgeUrl(rawUrl: string): {
  ok: true
  bridgeUrl: string
  endpointUrl: string
  companyId: string
} | { ok: false; error: string } {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) {
    return { ok: false, error: 'กรุณากรอก HR Bridge URL' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'รูปแบบ URL ไม่ถูกต้อง (ต้องขึ้นต้นด้วย https://)' }
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { ok: false, error: 'URL ต้องใช้โปรโตคอล http หรือ https เท่านั้น' }
  }
  if (!/\/functions\/v1\/ai-bridge\/?$/i.test(parsed.pathname)) {
    return {
      ok: false,
      error: 'URL ต้องชี้ไปที่ /functions/v1/ai-bridge?company_id=<id> (คัดลอกได้จากหน้าตั้งค่า LINE ของระบบลงเวลา)',
    }
  }
  const companyId = (parsed.searchParams.get('company_id') || '').trim()
  if (!companyId) {
    return { ok: false, error: 'ไม่พบ company_id ใน HR Bridge URL' }
  }
  const endpointUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
  const bridgeUrl = `${endpointUrl}?company_id=${encodeURIComponent(companyId)}`
  return { ok: true, bridgeUrl, endpointUrl, companyId }
}

/** Reads external HR bridge config from `shop.features.hr_bridge_integration`. */
export function getHrBridgeConfig(
  shop: { features?: Record<string, any> | null } | null | undefined
): HrBridgeConfig | null {
  const raw = shop?.features?.hr_bridge_integration
  if (!raw || typeof raw !== 'object') return null
  const enabled = raw.enabled === true
  const bridgeUrl = typeof raw.bridgeUrl === 'string' ? raw.bridgeUrl.trim() : ''
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
  let companyId = typeof raw.companyId === 'string' ? raw.companyId.trim() : ''
  if (!companyId && bridgeUrl) {
    const parsed = parseHrBridgeUrl(bridgeUrl)
    if (parsed.ok) companyId = parsed.companyId
  }
  return {
    enabled,
    bridgeUrl,
    companyId,
    apiKey,
    companyName: typeof raw.companyName === 'string' ? raw.companyName : undefined,
  }
}

/** Returns true when external HR bridge is enabled and has URL + API Key. */
export function isHrBridgeActive(
  shop: { features?: Record<string, any> | null } | null | undefined
): boolean {
  const cfg = getHrBridgeConfig(shop)
  return Boolean(cfg?.enabled && cfg.bridgeUrl && cfg.companyId && cfg.apiKey)
}

/** Fetches and caches company context from the external HR bridge. */
export async function fetchHrBridgeContext(
  config: HrBridgeConfig,
  options?: { bypassCache?: boolean; timeoutMs?: number; fetchFn?: typeof fetch }
): Promise<HrCompanyContext | null> {
  const parsed = parseHrBridgeUrl(config.bridgeUrl || '')
  const apiKey = (config.apiKey || '').trim()
  if (!parsed.ok || !apiKey) return null

  const cacheKey = `${parsed.bridgeUrl}::${apiKey.slice(0, 12)}`
  if (!options?.bypassCache) {
    const cached = contextCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data
    }
  }

  const doFetch = options?.fetchFn || fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 5000)
  try {
    const res = await doFetch(`${parsed.endpointUrl}?company_id=${encodeURIComponent(parsed.companyId)}&action=context`, {
      method: 'GET',
      headers: { Accept: 'application/json', 'x-api-key': apiKey },
      signal: controller.signal,
      cache: 'no-store',
    })
    if (!res.ok) {
      console.warn(`[HrBridge] context fetch failed (${res.status}) for company ${parsed.companyId}`)
      return null
    }
    const data = (await res.json()) as HrCompanyContext
    if (!data?.company?.id) {
      console.warn(`[HrBridge] context response missing company.id for company ${parsed.companyId}`)
      return null
    }

    if (contextCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = contextCache.keys().next().value
      if (oldestKey) contextCache.delete(oldestKey)
    }
    contextCache.set(cacheKey, { data, expiresAt: Date.now() + CONTEXT_CACHE_TTL_MS })
    return data
  } catch (err: any) {
    console.warn(`[HrBridge] context fetch error for company ${parsed.companyId}:`, err?.message || err)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Fetches a single employee's attendance records by their LINE User ID. */
export async function fetchHrAttendance(
  config: HrBridgeConfig,
  params: { lineUserId: string; date?: string },
  options?: { timeoutMs?: number; fetchFn?: typeof fetch }
): Promise<{ ok: true; data: HrAttendanceResponse } | { ok: false; error: string }> {
  const parsed = parseHrBridgeUrl(config.bridgeUrl || '')
  const apiKey = (config.apiKey || '').trim()
  if (!parsed.ok || !apiKey) {
    return { ok: false, error: 'ยังไม่ได้ตั้งค่าการเชื่อมต่อระบบลงเวลา HR' }
  }
  const doFetch = options?.fetchFn || fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 5000)
  try {
    const res = await doFetch(parsed.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        action: 'employee_attendance',
        company_id: parsed.companyId,
        line_user_id: params.lineUserId,
        ...(params.date ? { date: normalizeKiwmeeDate(params.date) } : {}),
      }),
      signal: controller.signal,
      cache: 'no-store',
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      return { ok: false, error: body?.error || `ระบบลงเวลาตอบกลับสถานะ ${res.status}` }
    }
    return { ok: true, data: body as HrAttendanceResponse }
  } catch (err: any) {
    return {
      ok: false,
      error: err?.name === 'AbortError' ? 'เชื่อมต่อระบบลงเวลานานเกินกำหนด' : 'ไม่สามารถเชื่อมต่อระบบลงเวลาได้ในขณะนี้',
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Fetches a single employee's remaining leave quotas by their LINE User ID. */
export async function fetchHrLeaveQuota(
  config: HrBridgeConfig,
  params: { lineUserId: string },
  options?: { timeoutMs?: number; fetchFn?: typeof fetch }
): Promise<{ ok: true; data: HrLeaveQuotaResponse } | { ok: false; error: string }> {
  const parsed = parseHrBridgeUrl(config.bridgeUrl || '')
  const apiKey = (config.apiKey || '').trim()
  if (!parsed.ok || !apiKey) {
    return { ok: false, error: 'ยังไม่ได้ตั้งค่าการเชื่อมต่อระบบลงเวลา HR' }
  }
  const doFetch = options?.fetchFn || fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 5000)
  try {
    const res = await doFetch(parsed.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        action: 'employee_leave_quota',
        company_id: parsed.companyId,
        line_user_id: params.lineUserId,
      }),
      signal: controller.signal,
      cache: 'no-store',
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      return { ok: false, error: body?.error || `ระบบลงเวลาตอบกลับสถานะ ${res.status}` }
    }
    return { ok: true, data: body as HrLeaveQuotaResponse }
  } catch (err: any) {
    return {
      ok: false,
      error: err?.name === 'AbortError' ? 'เชื่อมต่อระบบลงเวลานานเกินกำหนด' : 'ไม่สามารถเชื่อมต่อระบบลงเวลาได้ในขณะนี้',
    }
  } finally {
    clearTimeout(timer)
  }
}

const THAI_DAY_NAMES = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์']

function formatWorkDaysThai(days?: number[] | null): string {
  if (!Array.isArray(days) || days.length === 0) return ''
  return days
    .map((d) => THAI_DAY_NAMES[d])
    .filter(Boolean)
    .join(', ')
}

/** Formats HR company info, locations, leave rules, holidays, and employee guides into AI prompt context. */
export function formatHrBridgeContextForPrompt(ctx: HrCompanyContext | null): string {
  if (!ctx?.company) return ''
  const locs = (ctx.locations || []).slice(0, 15).map((l) => {
    const hrs = l.workStartTime && l.workEndTime ? ` (${l.workStartTime} - ${l.workEndTime})` : ''
    const days = formatWorkDaysThai(l.workDays)
    const daysPart = days ? ` · วันทำงาน: ${days}` : ''
    return `  • ${l.name}${hrs}${l.address ? ` · ${l.address}` : ''}${daysPart}`
  })

  const ws = ctx.workSettings
  const workSettingsLine = ws?.workStartTime && ws?.workEndTime
    ? `- เวลาทำงานมาตรฐานของบริษัท: ${ws.workStartTime} - ${ws.workEndTime}${ws.lateThresholdMinutes != null ? ` (อนุโลมสายได้ ${ws.lateThresholdMinutes} นาที)` : ''}${formatWorkDaysThai(ws.workDays) ? ` · วันทำงาน: ${formatWorkDaysThai(ws.workDays)}` : ''}`
    : ''

  const lr = ctx.leaveRules
  const leaveRuleParts: string[] = []
  if (lr) {
    if ((lr.sickDocumentRequiredDays ?? 0) > 0) {
      leaveRuleParts.push(`ลาป่วยตั้งแต่ ${lr.sickDocumentRequiredDays} วันขึ้นไปต้องแนบใบรับรองแพทย์`)
    }
    if ((lr.sickAdvanceDays ?? 0) > 0) leaveRuleParts.push(`ลาป่วยแจ้งล่วงหน้าอย่างน้อย ${lr.sickAdvanceDays} วัน`)
    if ((lr.personalAdvanceDays ?? 0) > 0) leaveRuleParts.push(`ลากิจแจ้งล่วงหน้าอย่างน้อย ${lr.personalAdvanceDays} วัน`)
    if ((lr.vacationAdvanceDays ?? 0) > 0) leaveRuleParts.push(`ลาพักร้อนแจ้งล่วงหน้าอย่างน้อย ${lr.vacationAdvanceDays} วัน`)
    if ((lr.sickBackdateDays ?? 0) > 0) leaveRuleParts.push(`ลาป่วยย้อนหลังได้ไม่เกิน ${lr.sickBackdateDays} วัน`)
    if ((lr.personalBackdateDays ?? 0) > 0) leaveRuleParts.push(`ลากิจย้อนหลังได้ไม่เกิน ${lr.personalBackdateDays} วัน`)
    if ((lr.vacationBackdateDays ?? 0) > 0) leaveRuleParts.push(`ลาพักร้อนย้อนหลังได้ไม่เกิน ${lr.vacationBackdateDays} วัน`)
    if (lr.dayOffEnabled && (lr.monthlyDayOff ?? 0) > 0) {
      leaveRuleParts.push(`วันหยุดประจำเดือน ${lr.monthlyDayOff} วัน/เดือน`)
    }
  }

  const holidays = (ctx.upcomingHolidays || []).slice(0, 12).map((h) => `  • ${h.date}: ${h.name}`)

  const guides = ctx.employeeGuides
  const guideLines: string[] = []
  if (guides?.checkin?.length) {
    guideLines.push(`- วิธีลงเวลาเข้า-ออกงาน:\n${guides.checkin.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`)
  }
  if (guides?.leaveRequest?.length) {
    guideLines.push(`- วิธียื่นใบลา (ลาป่วย / ลากิจ / ลาพักร้อน):\n${guides.leaveRequest.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`)
  }
  if (guides?.correctionAndOt?.length) {
    guideLines.push(`- วิธีแจ้งลืมลงเวลา แก้ไขเวลา และขอทำ OT:\n${guides.correctionAndOt.map((s) => `  • ${s}`).join('\n')}`)
  }

  return [
    `[EXTERNAL HR & ATTENDANCE SYSTEM — ระบบลงเวลาและ HR ของบริษัท "${ctx.company.name}"]`,
    ctx.company.checkinLiffUrl ? `- ลิงก์ลงเวลาเข้า-ออกงาน (LIFF): ${ctx.company.checkinLiffUrl}` : '',
    workSettingsLine,
    locs.length > 0
      ? `- จุดลงเวลา/สถานที่ลงชื่อเข้างานที่เปิดใช้งาน:\n${locs.join('\n')}`
      : '- จุดลงเวลา/สถานที่ลงชื่อเข้างานที่เปิดใช้งาน: ยังไม่ได้ตั้งค่าจุดลงเวลาในระบบ HR',
    `- สิทธิ์วันลาเริ่มต้นของบริษัท: ลาป่วย ${ctx.leaveDefaults.sickDays} วัน/ปี · ลากิจ ${ctx.leaveDefaults.personalDays} วัน/ปี · ลาพักร้อน ${ctx.leaveDefaults.vacationDays} วัน/ปี`,
    leaveRuleParts.length > 0 ? `- เงื่อนไขการลาของบริษัท: ${leaveRuleParts.join(' · ')}` : '',
    holidays.length > 0 ? `- วันหยุดนักขัตฤกษ์ที่กำลังจะมาถึง:\n${holidays.join('\n')}` : '',
    ...guideLines,
    '',
    'กติกาการตอบเรื่องลงเวลาและ HR (สำคัญมาก):',
    '1. ถ้าพนักงานถามเรื่องสถานที่/จุดลงชื่อเข้างาน ที่อยู่ เวลาเข้า-ออกงาน วันหยุดบริษัท สิทธิ์และเงื่อนไขการลา หรือขั้นตอนการลงเวลา/ลาป่วย/ลากิจ/ลาพักร้อน/แก้ไขเวลา/OT ให้ตอบตรงจากข้อมูลด้านบนนี้ได้ทันที ไม่ต้องค้นคลังความรู้และห้ามส่งต่อแอดมิน',
    '2. ถ้าพนักงานถามเวลาเข้างาน/ออกงานของตัวเอง (เช่น "วันนี้ฉันลงเวลาหรือยัง", "เมื่อวานเข้างานกี่โมง") ให้เรียกเครื่องมือ `check_hr_attendance`',
    '3. ถ้าพนักงานถามวันลาคงเหลือของตัวเอง (เช่น "เหลือวันลาพักร้อนกี่วัน", "วันลาเหลือเท่าไหร่") ให้เรียกเครื่องมือ `check_hr_leave_quota`',
    '4. ถ้าพนักงานอยากลงเวลาเข้า-ออกงาน ยื่นใบลา หรือขอลิงก์ลงเวลา ให้เรียกเครื่องมือ `send_hr_checkin_link` เพื่อส่งการ์ดปุ่มกด',
    '5. ห้ามเดาเวลาเข้างานหรือวันลาคงเหลือของพนักงานเอง ให้ตอบเฉพาะข้อมูลจริงที่เครื่องมือส่งกลับมาเท่านั้น',
    '6. รูปแบบการตอบข้อมูล HR ต้องอ่านง่ายเสมอ: ขึ้นหัวข้อสั้นๆ นำด้วยอีโมจิ 1 ตัว แล้วขึ้นบรรทัดใหม่ใส่รายละเอียดทีละข้อด้วย "• " หรือ "1. 2. 3." และเว้นบรรทัดว่างระหว่างแต่ละหัวข้อ ห้ามเขียนรายละเอียดหลายรายการติดกันเป็นก้อนเดียว',
  ].filter(Boolean).join('\n')
}

/** Builds a LINE Flex card inviting an employee to check in/out via external HR LIFF. */
export function buildLineFlexHrCheckinMessage(params: {
  companyName: string
  checkinUrl: string
  note?: string
}) {
  const bodyContents: any[] = [
    {
      type: 'text',
      text: params.companyName || 'ลงเวลาเข้า-ออกงาน',
      weight: 'bold',
      size: 'md',
      color: '#0F172A',
      wrap: true,
    },
    {
      type: 'text',
      text: params.note || 'กดปุ่มด้านล่างเพื่อเปิดหน้าลงเวลาเข้า-ออกงาน',
      size: 'xs',
      color: '#475569',
      margin: 'sm',
      wrap: true,
    },
  ]

  return {
    type: 'flex',
    altText: `ลงเวลาเข้า-ออกงาน ${params.companyName || ''}`.trim(),
    contents: {
      type: 'bubble',
      size: 'kilo',
      header: {
        type: 'box',
        layout: 'horizontal',
        backgroundColor: '#0D9488',
        paddingAll: 'md',
        contents: [
          {
            type: 'text',
            text: '⏰ ลงเวลาเข้า-ออกงาน',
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
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#0D9488',
            height: 'sm',
            action: {
              type: 'uri',
              label: 'เปิดหน้าลงเวลา',
              uri: params.checkinUrl,
            },
          },
        ],
      },
    },
  }
}
