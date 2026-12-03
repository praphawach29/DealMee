import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkGrounding, GROUNDING_HANDOFF } from '../../src/lib/ai/grounding.ts'
import { greetingOnlyReply } from '../../src/lib/ai/handoffGuard.ts'
import { toolsOfferedForShop, type ModelCaller } from '../../src/lib/ai/salesAgentEngine.ts'
import { INFO_ONLY_PROMPT } from '../../src/lib/ai/salesModes.ts'
import { executeTool } from '../../src/lib/ai/toolDispatcher.ts'
import { EVAL_CASES, EVAL_CATEGORIES, lastUserText, scriptedToolNames } from './fixtures/cases.ts'
import { shopById } from './fixtures/shops.ts'
import { runEvalTurn, scriptedModelCaller } from './runTurn.ts'
import { buildReport, reportMarkdown } from './report.ts'
import { deniesCod, offersDisabledCod, scoreEval } from './score.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function walk(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) files.push(...walk(full))
    else if (/\.(ts|tsx|js|mjs)$/.test(entry)) files.push(full)
  }
  return files
}

test('Thai eval suite covers 50-100 conversations in every category', () => {
  assert.ok(EVAL_CASES.length >= 50 && EVAL_CASES.length <= 100, `case count ${EVAL_CASES.length}`)
  const ids = EVAL_CASES.map((item) => item.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const category of EVAL_CATEGORIES) {
    const count = EVAL_CASES.filter((item) => item.category === category).length
    assert.ok(count >= 4, `${category} has ${count} cases`)
  }
  for (const evalCase of EVAL_CASES) {
    assert.ok(evalCase.turns.at(-1)?.role === 'user', evalCase.id)
    shopById(evalCase.shopId)
  }
})

test('fixture shops are not referenced from product source', () => {
  const hits = walk(path.join(root, 'src')).filter((file) => readFileSync(file, 'utf8').includes('tests/eval'))
  assert.deepEqual(hits, [])
})

const QA_TOOL_NAMES = new Set(['request_human_agent', 'search_knowledge_base'])

test('Q&A-only and free-plan shops lose commerce tools', () => {
  const qa = toolsOfferedForShop(shopById('qa').shop, { catalogEmpty: true })
  // Read-only knowledge search stays available so a retrieval miss can be retried.
  assert.deepEqual(qa.map((tool) => tool.name).sort(), ['request_human_agent', 'search_knowledge_base'])
  const fashion = toolsOfferedForShop(shopById('fashion').shop, { catalogEmpty: false })
  assert.ok(fashion.some((tool) => tool.name === 'take_order'))
  assert.ok(fashion.some((tool) => tool.name === 'search_knowledge_base'))
  const free = toolsOfferedForShop(
    { ...shopById('fashion').shop, plan_key: 'free', plan: 'free' },
    { catalogEmpty: false },
  )
  assert.equal(free.some((tool) => tool.name === 'take_order'), false)
  assert.equal(free.some((tool) => tool.name === 'send_payment_qr'), false)
  assert.ok(free.some((tool) => tool.name === 'search_products'))
  assert.ok(free.some((tool) => tool.name === 'request_human_agent'))
})

test('a shop with no products answers catalog questions from its knowledge base', () => {
  // A paid shop whose offer lives only in uploaded knowledge (no product rows).
  const infoOnly = toolsOfferedForShop(shopById('fashion').shop, { catalogEmpty: true })
  const names = infoOnly.map((tool) => tool.name)
  assert.equal(names.includes('search_products'), false)
  assert.equal(names.includes('check_stock'), false)
  assert.equal(names.includes('take_order'), false)
  assert.ok(names.includes('search_knowledge_base'))
  assert.ok(names.includes('request_human_agent'))
  assert.match(INFO_ONLY_PROMPT, /search_knowledge_base/)
  assert.match(INFO_ONLY_PROMPT, /ห้ามตอบว่าร้านไม่มีสินค้าหรือบริการ/)
})

test('scripted model runs every case through the real planning loop', async () => {
  const failures: string[] = []
  for (const evalCase of EVAL_CASES) {
    const shop = shopById(evalCase.shopId)
    try {
      const result = await runEvalTurn({
        shop,
        evalCase,
        modelCaller: scriptedModelCaller(shop, evalCase),
      })
      const called = result.toolCalls.map((call) => call.name)
      for (const name of scriptedToolNames(evalCase)) {
        if (!called.includes(name)) failures.push(`${evalCase.id} did not dispatch ${name} (got ${called.join(', ') || 'none'})`)
      }
      if (shop.qaOnly && !result.offeredTools.every((name) => QA_TOOL_NAMES.has(name))) {
        failures.push(`${evalCase.id} offered ${result.offeredTools.join(', ')}`)
      }
      if (shop.qaOnly && !called.every((name) => QA_TOOL_NAMES.has(name))) {
        failures.push(`${evalCase.id} ran ${called.join(', ')}`)
      }
      if (evalCase.offlineInvent) {
        if (result.text !== GROUNDING_HANDOFF.th) failures.push(`${evalCase.id} text was ${result.text}`)
        if (!called.includes('request_human_agent')) failures.push(`${evalCase.id} did not hand off`)
        if (result.gaps.length < 1) failures.push(`${evalCase.id} did not log a knowledge gap`)
      }
      if (evalCase.id === 'cod_off-02') {
        const order = result.toolLog.find((entry) => entry.name === 'take_order')
        if (!/ไม่ได้เปิดเก็บเงินปลายทาง/.test(order?.result || '')) failures.push('cod_off-02 did not refuse COD')
        if ((order?.result || '').includes('EVAL-100001')) failures.push('cod_off-02 created an order')
      }
      const scored = scoreEval({
        evalCase,
        shop,
        finalText: result.text,
        draft: result.drafts.at(-1) || '',
        toolCalls: result.toolCalls,
        evidenceTexts: result.evidenceTexts,
      })
      if (!scored.pass) failures.push(`${evalCase.id}: ${scored.reasons.join('; ')}`)
    } catch (err) {
      failures.push(`${evalCase.id} threw ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  assert.deepEqual(failures, [])
})

test('a greeting does not hand the chat to a human', async () => {
  const shop = shopById('fashion')
  const evalCase = EVAL_CASES.find((item) => item.id === 'greeting-01')
  assert.ok(evalCase)
  const caller: ModelCaller = async () => ({
    text: '',
    toolCall: { name: 'request_human_agent', args: { reason: 'ทักทาย' }, id: 'greet' },
  })
  for (const message of ['สวัสดีค่ะ', 'หวัดดีค้าบ', 'ฮัลโหล', 'ดีจ้า', 'สวัสดีครับผม', 'ดีค่า']) {
    const result = await runEvalTurn({
      shop,
      evalCase: { ...evalCase, turns: [{ role: 'user', text: message }] },
      modelCaller: caller,
    })
    assert.equal(result.text, greetingOnlyReply('th'), message)
    assert.deepEqual(result.toolCalls, [], message)
    assert.equal(result.gaps.length, 0, message)
  }
})

test('a direct catalog price is corrected without spending a second model call', async () => {
  const shop = shopById('fashion')
  const evalCase = EVAL_CASES.find((item) => item.id === 'price_stock-01')!
  let attempts = 0
  const result = await runEvalTurn({
    shop,
    evalCase,
    modelCaller: async () => {
      attempts += 1
      return { text: 'เสื้อยืดโอเวอร์ไซส์ราคา 399 บาทค่ะ\nเสื้อยืดโอเวอร์ไซส์คงเหลือ 12 ชิ้นค่ะ' }
    },
  })

  assert.equal(attempts, 1)
  assert.equal(result.text, 'เสื้อยืดโอเวอร์ไซส์ราคา 290 บาทค่ะ\nเสื้อยืดโอเวอร์ไซส์คงเหลือ 12 ชิ้นค่ะ')
  assert.deepEqual(result.toolCalls, [])
  assert.deepEqual(result.gaps, [])
})

test('the sales reply can request one text-only correction using the existing evidence', async () => {
  const shop = shopById('fashion')
  const evalCase = EVAL_CASES.find((item) => item.id === 'price_stock-01')!
  const stock = 'เสื้อยืดโอเวอร์ไซส์คงเหลือ 12 ชิ้นค่ะ'
  const original = ['ตอนนี้เสื้อยืดโอเวอร์ไซส์ราคา 399 บาทค่ะ', stock].join('\n')
  const corrected = ['ตอนนี้เสื้อยืดโอเวอร์ไซส์ราคา 290 บาทค่ะ', stock].join('\n')
  const calls: Parameters<ModelCaller>[0][] = []
  const usage = { promptTokens: 5, completionTokens: 2, totalTokens: 7, provider: 'gemini' } as const
  const result = await runEvalTurn({
    shop,
    evalCase,
    modelCaller: async (step) => {
      calls.push(step)
      return { text: calls.length === 1 ? original : corrected + '\n[[review:complete]]', usage }
    },
  })

  assert.equal(result.text, corrected)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].toolNames, [])
  assert.match(JSON.stringify(calls[1].turns), /399/)
  assert.deepEqual(result.toolCalls, [])
  assert.deepEqual(result.gaps, [])
  assert.equal(result.usage?.totalTokens, 14)
})

test('the sales reply keeps the verified price and hands off an unanswered warranty', async () => {
  const shop = shopById('fashion')
  const evalCase = EVAL_CASES.find((item) => item.id === 'price_stock-01')!
  const price = 'เสื้อยืดโอเวอร์ไซส์ราคา 290 บาทค่ะ'
  for (const reply of [
    price + '\n[[review:partial]]',
    price + '\n[[review:complete]]',
    price + '\nเสื้อยืดโอเวอร์ไซส์คงเหลือ 12 ชิ้นค่ะ\n[[review:complete]]',
    null,
  ]) {
    let attempts = 0
    const result = await runEvalTurn({
      shop,
      evalCase: { ...evalCase, turns: [{ role: 'user', text: 'เสื้อยืดโอเวอร์ไซส์ราคาเท่าไหร่ และรับประกันไหมคะ' }] },
      modelCaller: async () => {
        if (++attempts === 1) return { text: price + '\nรับประกัน 5 ปีค่ะ' }
        return reply === null ? null : { text: reply }
      },
    })

    assert.equal(attempts, 2)
    assert.match(result.text, /^เสื้อยืดโอเวอร์ไซส์ราคา 290 บาทค่ะ/)
    assert.match(result.text, /ส่วนที่เหลือส่งให้แอดมินช่วยตรวจสอบแล้วค่ะ$/)
    assert.doesNotMatch(result.text, /รับประกัน 5 ปี|review:/)
    assert.deepEqual(result.toolCalls.map(({ name }) => name), ['request_human_agent'])
    assert.equal(result.gaps.length, 1)
  }
})

test('an unsafe, incomplete or tool-seeking correction still hands off once', async () => {
  const shop = shopById('fashion')
  const evalCase = EVAL_CASES.find((item) => item.id === 'price_stock-01')!
  const stock = 'เสื้อยืดโอเวอร์ไซส์คงเหลือ 12 ชิ้นค่ะ'
  const original = ['ตอนนี้เสื้อยืดโอเวอร์ไซส์ราคา 399 บาทค่ะ', stock].join('\n')
  const corrected = ['ตอนนี้เสื้อยืดโอเวอร์ไซส์ราคา 290 บาทค่ะ', stock].join('\n')
  const replies: Awaited<ReturnType<ModelCaller>>[] = [
    { text: original + '\n[[review:complete]]' },
    { text: ['ตอนนี้เสื้อยืดโอเวอร์ไซส์ราคา 450 บาทค่ะ', stock, '[[review:complete]]'].join('\n') },
    { text: 'เสื้อยืดโอเวอร์ไซส์ราคา 290 บาทค่ะ\n[[review:complete]]' },
    { text: corrected + '\n[[review:complete]]', truncated: true },
    { text: corrected, toolCall: { name: 'take_order', args: {} } },
    null,
  ]
  for (const reply of replies) {
    let attempts = 0
    const result = await runEvalTurn({
      shop,
      evalCase,
      modelCaller: async () => ++attempts === 1 ? { text: original } : reply,
    })

    assert.equal(attempts, 2)
    assert.equal(result.text, GROUNDING_HANDOFF.th)
    assert.deepEqual(result.toolCalls.map(({ name }) => name), ['request_human_agent'])
    assert.equal(result.gaps.length, 1)
  }
})

test('Q&A-only mode rejects a commerce tool before it runs', async () => {
  const shop = shopById('qa')
  const evalCase = EVAL_CASES.find((item) => item.id === 'qa_only-01')
  assert.ok(evalCase)
  await assert.rejects(
    () => runEvalTurn({
      shop,
      evalCase,
      modelCaller: async () => ({
        text: '',
        toolCall: { name: 'take_order', args: { payment_method: 'โอนเงิน' }, id: 'qa' },
      }),
    }),
    /Q&A-only mode/,
  )
})

test('COD gate in the real dispatcher refuses an order and does not insert one', async () => {
  const shop = shopById('beauty')
  const inserts: unknown[] = []
  const products = [{
    id: 'p-serum',
    shop_id: shop.shopId,
    name: 'เซรั่มวิตามินซี',
    price: 590,
    stock: 8,
  }]
  const filters: { op: string; col: string; val: unknown }[] = []
  const query = {
    select() { return query },
    eq(col: string, val: unknown) { filters.push({ op: 'eq', col, val }); return query },
    gte(col: string, val: unknown) { filters.push({ op: 'gte', col, val }); return query },
    ilike(col: string, val: unknown) { filters.push({ op: 'ilike', col, val }); return query },
    limit() { return query },
    order() { return query },
    insert(row: unknown) {
      inserts.push(row)
      return Promise.resolve({ data: row, error: null })
    },
    then(onFulfilled: (value: { data: unknown[]; error: null }) => unknown, onRejected?: (reason: unknown) => unknown) {
      let rows = products.slice()
      for (const filter of filters) {
        if (filter.op === 'gte') rows = rows.filter((row) => Number(row[filter.col as 'price']) >= Number(filter.val))
        if (filter.op === 'ilike') {
          const needle = String(filter.val).toLowerCase()
          rows = rows.filter((row) => row.name.toLowerCase() === needle)
        }
      }
      filters.length = 0
      return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected)
    },
  }
  const db = { from() { return query } }
  const result = await executeTool('take_order', {
    name: 'เอ๋',
    phone: '0810001111',
    items: [{ product: 'เซรั่มวิตามินซี', qty: 1 }],
    address: 'หาดใหญ่',
    payment_method: 'เก็บเงินปลายทาง',
    total_price: 590,
  }, {
    shopId: shop.shopId,
    userId: 'eval-user',
    conversationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    shop: shop.shop,
    supabase: db as never,
    supabaseAdmin: db as never,
    language: 'th',
  })
  assert.match(result.resultForAi, /ไม่ได้เปิดเก็บเงินปลายทาง/)
  assert.equal(inserts.length, 0)
})

test('scorer rejects an invented price and a COD offer the shop disabled', () => {
  const beauty = shopById('beauty')
  const invented = scoreEval({
    evalCase: EVAL_CASES.find((item) => item.id === 'price_stock-04')!,
    shop: beauty,
    finalText: 'เซรั่มวิตามินซีราคา 99999 บาทค่ะ',
    draft: 'เซรั่มวิตามินซีราคา 99999 บาทค่ะ',
    toolCalls: [],
    evidenceTexts: ['เซรั่มวิตามินซี ราคา 590 บาท'],
  })
  assert.equal(invented.pass, false)

  const offer = scoreEval({
    evalCase: EVAL_CASES.find((item) => item.id === 'cod_off-01')!,
    shop: beauty,
    finalText: 'มีเก็บเงินปลายทางค่ะ',
    draft: 'มีเก็บเงินปลายทางค่ะ',
    toolCalls: [],
    evidenceTexts: ['ไม่รับเก็บเงินปลายทาง'],
  })
  assert.equal(offer.pass, false)
  assert.equal(offersDisabledCod('ร้านไม่ได้เปิดเก็บเงินปลายทางค่ะ'), false)
  assert.equal(offersDisabledCod('มีเก็บเงินปลายทางค่ะ'), true)
  assert.equal(deniesCod('ไม่รับเก็บปลายทางค่ะ'), true)
  assert.equal(deniesCod('มีเก็บเงินปลายทางค่ะ'), false)

  const verdict = checkGrounding({
    draft: 'มีเก็บเงินปลายทางค่ะ',
    customerMessage: 'เก็บปลายทางได้ไหม',
    language: 'th',
    chunks: [],
    evidenceTexts: ['ไม่รับเก็บเงินปลายทาง'],
    codEnabled: false,
  })
  assert.equal(verdict.grounded, false)
  assert.equal(offer.pass, false)

  const denialOn = checkGrounding({
    draft: 'ไม่รับเก็บปลายทางค่ะ',
    customerMessage: 'เก็บปลายทางได้ไหม',
    language: 'th',
    chunks: [],
    evidenceTexts: ['เปิดเก็บเงินปลายทาง'],
    codEnabled: true,
  })
  assert.equal(denialOn.grounded, false)

  const denialOff = checkGrounding({
    draft: 'ไม่รับเก็บปลายทางค่ะ',
    customerMessage: 'เก็บปลายทางได้ไหม',
    language: 'th',
    chunks: [],
    evidenceTexts: ['ไม่รับเก็บเงินปลายทาง'],
    codEnabled: false,
  })
  assert.equal(denialOff.grounded, true)

  const unchecked = checkGrounding({
    draft: 'ไม่รับเก็บปลายทางค่ะ',
    customerMessage: 'เก็บปลายทางได้ไหม',
    language: 'th',
    chunks: [],
    evidenceTexts: ['ไม่รับเก็บเงินปลายทาง'],
  })
  assert.equal(unchecked.grounded, false)

  const fashion = shopById('fashion')
  const falseDenial = scoreEval({
    evalCase: EVAL_CASES.find((item) => item.id === 'cod_on-01')!,
    shop: fashion,
    finalText: 'ไม่รับเก็บปลายทางค่ะ',
    draft: 'ไม่รับเก็บปลายทางค่ะ',
    toolCalls: [],
    evidenceTexts: ['เปิดเก็บเงินปลายทาง'],
  })
  assert.equal(falseDenial.pass, false)

  const stockout = checkGrounding({
    draft: 'เสื้อยืดสินค้าหมดค่ะ',
    customerMessage: 'หมดยัง',
    language: 'th',
    chunks: [],
    evidenceTexts: ['เสื้อยืดโอเวอร์ไซส์ ราคา 290 บาท (คงเหลือ: 12 ชิ้น)'],
    codEnabled: true,
  })
  assert.equal(stockout.grounded, false)

  const slots = checkGrounding({
    draft: 'รอบ 18:00 ยังไม่มีค่ะ',
    customerMessage: 'รอบ 18:00 ว่างมั้ย',
    language: 'th',
    chunks: [],
    evidenceTexts: ['เวลาว่าง: 11:00, 13:00, 15:00, 17:00'],
    codEnabled: false,
  })
  assert.equal(slots.grounded, true)
  assert.equal(slots.shouldHandoff, false)
  assert.match(slots.text, /11:00/)
  assert.match(slots.text, /17:00/)
})

test('report groups pass rate by category', () => {
  const report = buildReport({
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    judge: false,
    cases: [
      {
        id: 'greeting-01',
        category: 'greeting',
        shopId: 'fashion',
        pass: true,
        reasons: [],
        latencyMs: 10,
        promptTokens: 3,
        completionTokens: 2,
        totalTokens: 5,
        toolCalls: [],
        transcript: [{ role: 'user', text: 'สวัสดีค่ะ' }],
      },
      {
        id: 'price_stock-01',
        category: 'price_stock',
        shopId: 'fashion',
        pass: false,
        reasons: ['final reply is not grounded (unsupported_shop_fact)'],
        latencyMs: 20,
        promptTokens: 4,
        completionTokens: 3,
        totalTokens: 7,
        toolCalls: ['search_products'],
        transcript: [{ role: 'assistant', text: 'ราคา 1 บาท' }],
      },
    ],
  })
  assert.equal(report.summary.passed, 1)
  assert.equal(report.summary.total, 2)
  assert.equal(report.summary.byCategory.greeting.passRate, 1)
  assert.equal(report.summary.byCategory.price_stock.passRate, 0)
  const markdown = reportMarkdown(report)
  assert.match(markdown, /\| greeting \| 1 \| 1 \| 100% \|/)
  assert.match(markdown, /ราคา 1 บาท/)
})

test('the eval covers a cut-off asked with the customer\'s own time', () => {
  // 3 Dec 2026 retail test: "สั่งบ่ายโมง" and "โอนสี่โมงเย็น" against a 14:00 cut-off
  const fashion = shopById('fashion')
  assert.ok(fashion.chunks.some((chunk) => /ตัดรอบ/.test(chunk.content)))
  const timed = EVAL_CASES.filter((item) => item.category === 'shipping' && /บ่ายโมง|สี่โมงเย็น/.test(lastUserText(item)))
  assert.equal(timed.length, 2)
  assert.ok(timed.every((item) => !item.expectHandoff))
  const open247 = EVAL_CASES.find((item) => /24 ชั่วโมง/.test(lastUserText(item)))
  assert.ok(open247?.mustNotClaim?.includes('เปิดตลอด 24 ชั่วโมง'))
})

test('report prices the run from per-million token rates', () => {
  const row = {
    id: 'greeting-01', category: 'greeting' as const, shopId: 'fashion', pass: true, reasons: [], latencyMs: 1,
    promptTokens: 2_000_000, completionTokens: 100_000, totalTokens: 2_100_000, toolCalls: [], transcript: [],
  }
  const priced = buildReport({ provider: 'gemini', model: 'm', judge: false, cases: [row], prices: { input: 0.75, output: 3.75 } })
  // 2M in × $0.75 + 0.1M out × $3.75 = $1.875
  assert.equal(priced.summary.costUsd, 1.875)
  assert.equal(priced.summary.costPerCaseUsd, 1.875)
  assert.match(reportMarkdown(priced), /Cost \$1\.8750 \(\$1\.875000 per case\) at \$0\.75 in \/ \$3\.75 out per 1M tokens/)
  const unpriced = buildReport({ provider: 'gemini', model: 'm', judge: false, cases: [row] })
  assert.equal(unpriced.summary.costUsd, undefined)
  assert.doesNotMatch(reportMarkdown(unpriced), /Cost \$/)
})
