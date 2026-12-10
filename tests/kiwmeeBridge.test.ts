import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildLineFlexKiwmeeBookingMessage,
  clearKiwmeeCache,
  fetchKiwmeeAiContext,
  fetchKiwmeeSlots,
  formatKiwmeeContextForPrompt,
  getKiwmeeConfig,
  isKiwmeeBridgeActive,
  normalizeKiwmeeDate,
  parseKiwmeeAiContextUrl,
} from '@/lib/kiwmee/client'
import { toolsOfferedForShop } from '@/lib/ai/salesAgentEngine'

test('parseKiwmeeAiContextUrl parses valid URL and rejects invalid paths', () => {
  const ok = parseKiwmeeAiContextUrl('https://kiwmee.up.railway.app/api/b/brand/brand-123/ai-context/')
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.baseUrl, 'https://kiwmee.up.railway.app')
    assert.equal(ok.brandId, 'brand-123')
    assert.equal(ok.aiContextUrl, 'https://kiwmee.up.railway.app/api/b/brand/brand-123/ai-context')
  }

  const badPath = parseKiwmeeAiContextUrl('https://kiwmee.up.railway.app/dashboard')
  assert.equal(badPath.ok, false)

  const badUrl = parseKiwmeeAiContextUrl('not-a-url')
  assert.equal(badUrl.ok, false)
})

test('getKiwmeeConfig and isKiwmeeBridgeActive read shop.features.kiwmee_integration', () => {
  const inactiveShop = { features: {} }
  assert.equal(isKiwmeeBridgeActive(inactiveShop), false)

  const activeShop = {
    features: {
      kiwmee_integration: {
        enabled: true,
        aiContextUrl: 'https://kiwmee.up.railway.app/api/b/brand/b1/ai-context',
      },
    },
  }
  const cfg = getKiwmeeConfig(activeShop)
  assert.equal(cfg?.baseUrl, 'https://kiwmee.up.railway.app')
  assert.equal(cfg?.brandId, 'b1')
  assert.equal(isKiwmeeBridgeActive(activeShop), true)
})

test('fetchKiwmeeAiContext caches results within TTL and respects bypassCache', async () => {
  clearKiwmeeCache()
  let calls = 0
  const mockFetch: typeof fetch = async () => {
    calls++
    return new Response(
      JSON.stringify({
        brand: { id: 'b1', name: 'JackBrand', bookingLiffUrl: 'https://liff.line.me/123/brand/b1' },
        branches: [
          {
            id: 's1',
            slug: 'jackshop',
            name: 'JackShop สาขา 1',
            todayHours: '09:00-18:00',
            bookingLiffUrl: 'https://liff.line.me/123/jackshop',
            offerings: [{ id: 'o1', name: 'ตัดผม', durationMinutes: 45, priceAmount: 350, priceUnit: 'ครั้ง' }],
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  const cfg = { enabled: true, baseUrl: 'https://kiwmee.up.railway.app', brandId: 'b1' }
  const first = await fetchKiwmeeAiContext(cfg, { fetchFn: mockFetch })
  const second = await fetchKiwmeeAiContext(cfg, { fetchFn: mockFetch })
  assert.equal(calls, 1)
  assert.equal(first?.brand.name, 'JackBrand')
  assert.equal(second?.branches[0]?.slug, 'jackshop')

  await fetchKiwmeeAiContext(cfg, { fetchFn: mockFetch, bypassCache: true })
  assert.equal(calls, 2)
})

test('fetchKiwmeeSlots sends query params and handles HTTP error', async () => {
  let seenUrl = ''
  const okFetch: typeof fetch = async (input) => {
    seenUrl = String(input)
    return new Response(
      JSON.stringify({
        shop: { slug: 'jackshop', name: 'JackShop', bookingLiffUrl: 'https://liff.line.me/123/jackshop' },
        date: '2026-12-15',
        availableCount: 2,
        slots: [
          { time: '10:00', label: '10:00', available: true },
          { time: '11:00', label: '11:00', available: false, reason: 'booked' },
          { time: '14:00', label: '14:00', available: true },
        ],
      }),
      { status: 200 }
    )
  }

  const res = await fetchKiwmeeSlots(
    { baseUrl: 'https://kiwmee.up.railway.app', slug: 'jackshop', date: '2026-12-15', offeringId: 'off-1' },
    { fetchFn: okFetch }
  )
  assert.equal(res.ok, true)
  assert.match(seenUrl, /\/api\/b\/jackshop\/ai-slots\?date=2026-12-15&offeringId=off-1$/)

  const errFetch: typeof fetch = async () => new Response(JSON.stringify({ error: 'ปิดทำการ' }), { status: 400 })
  const errRes = await fetchKiwmeeSlots(
    { baseUrl: 'https://kiwmee.up.railway.app', slug: 'jackshop', date: '2026-12-15' },
    { fetchFn: errFetch }
  )
  assert.equal(errRes.ok, false)
})

test('formatKiwmeeContextForPrompt and buildLineFlexKiwmeeBookingMessage produce expected output', () => {
  const prompt = formatKiwmeeContextForPrompt({
    brand: { id: 'b1', name: 'JackBrand', bookingLiffUrl: 'https://liff.line.me/123/brand/b1' },
    branches: [
      {
        id: 's1',
        slug: 'jackshop',
        name: 'JackShop',
        bookingLiffUrl: 'https://liff.line.me/123/jackshop',
        offerings: [{ id: 'o1', name: 'คอร์ดแบดมินตัน', durationMinutes: 60, priceAmount: 200, priceUnit: 'ชั่วโมง' }],
      },
    ],
  })
  assert.match(prompt, /JackBrand/)
  assert.match(prompt, /branch_slug: jackshop/)
  assert.match(prompt, /check_kiwmee_slots/)
  assert.match(prompt, /ห้าม.*บันทึกคิวลงระบบ DealMee/)

  const flex = buildLineFlexKiwmeeBookingMessage({
    brandName: 'JackBrand',
    branchName: 'JackShop',
    dateLabel: '2026-12-15',
    availableTimes: ['10:00', '14:00'],
    bookingUrl: 'https://liff.line.me/123/jackshop',
  })
  assert.equal(flex.type, 'flex')
  assert.equal(flex.contents.footer.contents[0].action.uri, 'https://liff.line.me/123/jackshop')
})

test('toolsOfferedForShop swaps internal booking tools for Kiwmee tools when bridge is active', () => {
  const baseShop = { plan: 'pro', features: {} }
  const defaultTools = toolsOfferedForShop(baseShop).map((t) => t.name)
  assert.ok(defaultTools.includes('book_appointment'))
  assert.ok(!defaultTools.includes('check_kiwmee_slots'))

  const kiwmeeShop = {
    plan: 'pro',
    features: {
      kiwmee_integration: {
        enabled: true,
        aiContextUrl: 'https://kiwmee.up.railway.app/api/b/brand/b1/ai-context',
      },
    },
  }
  const kiwmeeTools = toolsOfferedForShop(kiwmeeShop, { catalogEmpty: true }).map((t) => t.name)
  assert.ok(kiwmeeTools.includes('check_kiwmee_slots'))
  assert.ok(kiwmeeTools.includes('send_kiwmee_booking_link'))
  assert.ok(!kiwmeeTools.includes('book_appointment'))
  assert.ok(!kiwmeeTools.includes('check_available_slots'))
})

test('fetchKiwmeeAiContext and fetchKiwmeeSlots unwrap { data } envelope and normalize Thai BE dates', async () => {
  clearKiwmeeCache()
  assert.equal(normalizeKiwmeeDate('15/12/2569'), '2026-12-15')
  assert.equal(normalizeKiwmeeDate('2569-12-15'), '2026-12-15')
  assert.equal(normalizeKiwmeeDate('2026-12-15'), '2026-12-15')

  const wrappedContextFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        data: {
          brand: { id: 'b-wrap', name: 'WrappedBrand' },
          branches: [{ id: 's1', slug: 'jackshop', name: 'JackShop', offerings: [] }],
        },
      }),
      { status: 200 }
    )
  const ctx = await fetchKiwmeeAiContext(
    { enabled: true, baseUrl: 'https://kiwmee.up.railway.app', brandId: 'b-wrap' },
    { fetchFn: wrappedContextFetch, bypassCache: true }
  )
  assert.equal(ctx?.brand.name, 'WrappedBrand')

  let requestedUrl = ''
  const wrappedSlotsFetch: typeof fetch = async (input) => {
    requestedUrl = String(input)
    return new Response(
      JSON.stringify({
        data: {
          shop: { slug: 'jackshop', name: 'JackShop', bookingLiffUrl: 'https://liff.line.me/123/jackshop' },
          date: '2026-12-15',
          availableCount: 1,
          slots: [{ time: '09:00', label: '09:00', available: true }],
        },
      }),
      { status: 200 }
    )
  }
  const slotsRes = await fetchKiwmeeSlots(
    { baseUrl: 'https://kiwmee.up.railway.app', slug: 'jackshop', date: '15/12/2569' },
    { fetchFn: wrappedSlotsFetch }
  )
  assert.equal(slotsRes.ok, true)
  assert.match(requestedUrl, /date=2026-12-15/)
  if (slotsRes.ok) {
    assert.equal(slotsRes.data.shop.slug, 'jackshop')
    assert.equal(slotsRes.data.availableCount, 1)
  }
})
