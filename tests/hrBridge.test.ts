import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildLineFlexHrCheckinMessage,
  clearHrBridgeCache,
  fetchHrAttendance,
  fetchHrBridgeContext,
  fetchHrLeaveQuota,
  formatHrBridgeContextForPrompt,
  getHrBridgeConfig,
  isHrBridgeActive,
  parseHrBridgeUrl,
} from '@/lib/hrBridge/client'
import { toolsOfferedForShop } from '@/lib/ai/salesAgentEngine'
import { checkGrounding } from '@/lib/ai/grounding'

test('parseHrBridgeUrl parses valid ai-bridge URL and rejects invalid URLs', () => {
  const ok = parseHrBridgeUrl('https://demo.supabase.co/functions/v1/ai-bridge?company_id=comp-123')
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.companyId, 'comp-123')
    assert.equal(ok.endpointUrl, 'https://demo.supabase.co/functions/v1/ai-bridge')
  }

  assert.equal(parseHrBridgeUrl('https://example.com/other').ok, false)
  assert.equal(parseHrBridgeUrl('https://example.com/functions/v1/ai-bridge').ok, false)
})

test('getHrBridgeConfig and isHrBridgeActive require enabled + bridgeUrl + apiKey', () => {
  assert.equal(isHrBridgeActive({ features: {} }), false)
  assert.equal(
    isHrBridgeActive({
      features: {
        hr_bridge_integration: {
          enabled: true,
          bridgeUrl: 'https://demo.supabase.co/functions/v1/ai-bridge?company_id=c1',
          apiKey: '',
        },
      },
    }),
    false
  )

  const shop = {
    features: {
      hr_bridge_integration: {
        enabled: true,
        bridgeUrl: 'https://demo.supabase.co/functions/v1/ai-bridge?company_id=c1',
        apiKey: 'cm_ai_secret123',
      },
    },
  }
  assert.equal(isHrBridgeActive(shop), true)
  assert.equal(getHrBridgeConfig(shop)?.companyId, 'c1')
})

test('fetchHrBridgeContext caches results and sends x-api-key header', async () => {
  clearHrBridgeCache()
  let calls = 0
  let sentKey = ''
  const mockFetch: typeof fetch = async (_url, init) => {
    calls++
    sentKey = String((init?.headers as Record<string, string>)?.['x-api-key'] || '')
    return new Response(
      JSON.stringify({
        company: { id: 'c1', name: 'บริษัท ตัวอย่าง จำกัด', checkinLiffUrl: 'https://liff.line.me/999' },
        locations: [{ id: 'l1', name: 'สำนักงานใหญ่', workStartTime: '09:00', workEndTime: '18:00' }],
        leaveDefaults: { sickDays: 30, personalDays: 10, vacationDays: 15 },
      }),
      { status: 200 }
    )
  }

  const cfg = {
    enabled: true,
    bridgeUrl: 'https://demo.supabase.co/functions/v1/ai-bridge?company_id=c1',
    apiKey: 'cm_ai_key_abc',
  }
  const first = await fetchHrBridgeContext(cfg, { fetchFn: mockFetch })
  const second = await fetchHrBridgeContext(cfg, { fetchFn: mockFetch })
  assert.equal(calls, 1)
  assert.equal(sentKey, 'cm_ai_key_abc')
  assert.equal(first?.company.name, 'บริษัท ตัวอย่าง จำกัด')
  assert.equal(second?.locations[0]?.name, 'สำนักงานใหญ่')
})

test('fetchHrAttendance & fetchHrLeaveQuota send line_user_id and normalize Thai dates', async () => {
  let seenBody: any = null
  const mockAttendanceFetch: typeof fetch = async (_url, init) => {
    seenBody = JSON.parse(String(init?.body || '{}'))
    return new Response(
      JSON.stringify({
        found: true,
        employeeName: 'สมชาย ใจดี',
        date: '2026-12-10',
        records: [{ date: '2026-12-10', status: 'present', check_in_time: '08:55', check_out_time: null }],
      }),
      { status: 200 }
    )
  }

  const cfg = {
    enabled: true,
    bridgeUrl: 'https://demo.supabase.co/functions/v1/ai-bridge?company_id=c1',
    apiKey: 'cm_ai_key_abc',
  }
  const att = await fetchHrAttendance(cfg, { lineUserId: 'U123', date: '10/12/2569' }, { fetchFn: mockAttendanceFetch })
  assert.equal(att.ok, true)
  assert.equal(seenBody.action, 'employee_attendance')
  assert.equal(seenBody.line_user_id, 'U123')
  assert.equal(seenBody.date, '2026-12-10')

  const mockQuotaFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        found: true,
        employeeName: 'สมชาย ใจดี',
        year: '2026',
        quotas: {
          sick: { total: 30, used: 2, remaining: 28 },
          personal: { total: 10, used: 1, remaining: 9 },
          vacation: { total: 15, used: 5, remaining: 10 },
        },
      }),
      { status: 200 }
    )
  const quota = await fetchHrLeaveQuota(cfg, { lineUserId: 'U123' }, { fetchFn: mockQuotaFetch })
  assert.equal(quota.ok, true)
  if (quota.ok) {
    assert.equal(quota.data.quotas?.vacation.remaining, 10)
  }
})

test('formatHrBridgeContextForPrompt, Flex card, and toolsOfferedForShop work as expected', () => {
  const prompt = formatHrBridgeContextForPrompt({
    company: { id: 'c1', name: 'บริษัท ตัวอย่าง จำกัด', checkinLiffUrl: 'https://liff.line.me/999' },
    locations: [{ id: 'l1', name: 'สำนักงานใหญ่', workStartTime: '09:00', workEndTime: '18:00' }],
    leaveDefaults: { sickDays: 30, personalDays: 10, vacationDays: 15 },
  })
  assert.match(prompt, /check_hr_attendance/)
  assert.match(prompt, /check_hr_leave_quota/)
  assert.match(prompt, /send_hr_checkin_link/)

  const flex = buildLineFlexHrCheckinMessage({
    companyName: 'บริษัท ตัวอย่าง จำกัด',
    checkinUrl: 'https://liff.line.me/999',
  })
  assert.equal(flex.type, 'flex')
  assert.equal(flex.contents.footer.contents[0].action.uri, 'https://liff.line.me/999')

  const withoutHr = toolsOfferedForShop({ plan: 'pro', features: {} }).map((t) => t.name)
  assert.ok(!withoutHr.includes('check_hr_attendance'))

  const withHr = toolsOfferedForShop(
    {
      plan: 'pro',
      features: {
        hr_bridge_integration: {
          enabled: true,
          bridgeUrl: 'https://demo.supabase.co/functions/v1/ai-bridge?company_id=c1',
          apiKey: 'cm_ai_key_abc',
        },
      },
    },
    { catalogEmpty: true }
  ).map((t) => t.name)
  assert.ok(withHr.includes('check_hr_attendance'))
  assert.ok(withHr.includes('check_hr_leave_quota'))
  assert.ok(withHr.includes('send_hr_checkin_link'))
})

test('checkGrounding accepts location, work hours, and leave rules when HR bridge context is in evidence', () => {
  const hrContext = formatHrBridgeContextForPrompt({
    company: { id: 'c1', name: 'บริษัท ตัวอย่าง จำกัด', checkinLiffUrl: 'https://liff.line.me/999' },
    workSettings: { workStartTime: '08:30', workEndTime: '17:30', lateThresholdMinutes: 15, workDays: [1, 2, 3, 4, 5] },
    locations: [{ id: 'l1', name: 'สำนักงานใหญ่', address: 'กรุงเทพฯ', workStartTime: '08:30', workEndTime: '17:30' }],
    leaveDefaults: { sickDays: 30, personalDays: 10, vacationDays: 15 },
    leaveRules: { sickDocumentRequiredDays: 3, vacationAdvanceDays: 3, dayOffEnabled: true, monthlyDayOff: 4 },
    upcomingHolidays: [{ date: '2026-12-31', name: 'วันสิ้นปี' }],
    employeeGuides: {
      leaveRequest: ['เปิดเมนู ขอลางาน', 'เลือกประเภทลาป่วยแล้วกดส่งคำขอ'],
    },
  })

  assert.match(hrContext, /แนบใบรับรองแพทย์/)
  assert.match(hrContext, /วันสิ้นปี/)
  assert.match(hrContext, /วิธียื่นใบลา/)

  const verdict = checkGrounding({
    draft: '📍 สถานที่ลงชื่อเข้างาน\n• สำนักงานใหญ่\n• เวลาทำงาน 08:30 - 17:30 น.\n\n📌 เงื่อนไขลาป่วย\n• ลาป่วยตั้งแต่ 3 วันขึ้นไปต้องแนบใบรับรองแพทย์ค่ะ',
    customerMessage: 'สอบถามสถานที่ลงชื่อเข้างานและวิธีลาป่วยครับ',
    language: 'th',
    chunks: [],
    evidenceTexts: [hrContext],
    hoursEvidence: [hrContext],
  })

  assert.equal(verdict.grounded, true)
  assert.equal(verdict.shouldHandoff, false)
})
