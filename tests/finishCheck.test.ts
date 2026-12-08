import assert from 'node:assert/strict'
import test from 'node:test'
import {
  continuationNote,
  finishCheckEnabled,
  finishCheckPrompt,
  FINISH_CHECK_MARKER,
  formatChecklistPromptContext,
  parseChecklist,
  parseFinishCheck,
  shouldSkipFinishCheck,
} from '../src/lib/ai/finishCheck.ts'

test('the check is off unless the shop turns it on', () => {
  assert.equal(finishCheckEnabled(undefined), false)
  assert.equal(finishCheckEnabled({}), false)
  assert.equal(finishCheckEnabled({ finish_check: 'true' }), false)
  assert.equal(finishCheckEnabled({ finish_check: true }), true)
})

test('a verdict with its checklist is read from the judge answer', () => {
  const result = parseFinishCheck('```json\n{"verdict":"ask_customer","missing":["ignored"],"checklist":{"goal":"ซื้อเสื้อยืดสีดำ","done":["เลือกสินค้าแล้ว","ได้ไซส์แล้ว"],"todo":["ยังไม่ได้ที่อยู่จัดส่ง"]}}\n```')
  assert.deepEqual(result, {
    verdict: 'ask_customer',
    missing: [],
    checklist: { goal: 'ซื้อเสื้อยืดสีดำ', done: ['เลือกสินค้าแล้ว', 'ได้ไซส์แล้ว'], todo: ['ยังไม่ได้ที่อยู่จัดส่ง'] },
  })
})

test('continue keeps at most three things to do, and continue with nothing to do counts as done', () => {
  const result = parseFinishCheck('{"verdict":"continue","missing":["ค้นด้วยคำว่า ยีนส์","ตอบเรื่องค่าส่ง","เช็กสต็อกไซส์ L","ข้อที่สี่"]}')
  assert.equal(result?.verdict, 'continue')
  assert.deepEqual(result?.missing, ['ค้นด้วยคำว่า ยีนส์', 'ตอบเรื่องค่าส่ง', 'เช็กสต็อกไซส์ L'])
  assert.equal(parseFinishCheck('{"verdict":"continue","missing":[]}')?.verdict, 'done')
  assert.equal(parseFinishCheck('{"verdict":"continue"}')?.verdict, 'done')
})

test('an unknown verdict or broken JSON gives no result, so the draft goes out as it is', () => {
  assert.equal(parseFinishCheck('{"verdict":"maybe"}'), null)
  assert.equal(parseFinishCheck('{"verdict":'), null)
  assert.equal(parseFinishCheck(''), null)
  assert.equal(parseFinishCheck('done'), null)
})

test('values that slip into the checklist are masked', () => {
  const checklist = parseChecklist({
    goal: 'สั่งเสื้อ ส่งให้ a@b.co',
    done: ['ได้เบอร์ 081-234-5678 แล้ว', 'บัญชี 123 456 7890 12'],
    todo: [],
  })
  assert.ok(checklist)
  assert.ok(!checklist.goal.includes('a@b.co'))
  assert.ok(!checklist.done.join(' ').includes('5678'))
  assert.ok(!checklist.done.join(' ').includes('7890'))
})

test('a checklist is trimmed, deduplicated and capped', () => {
  const many = Array.from({ length: 12 }, (_, i) => `ข้อ ${i}`)
  const checklist = parseChecklist({ goal: '  ซื้อ   รองเท้า ', done: ['ได้ไซส์แล้ว', 'ได้ไซส์แล้ว', 3, ''], todo: many })
  assert.equal(checklist?.goal, 'ซื้อ รองเท้า')
  assert.deepEqual(checklist?.done, ['ได้ไซส์แล้ว'])
  assert.equal(checklist?.todo.length, 8)
  assert.equal(parseChecklist({ goal: '', done: [], todo: [] }), null)
  assert.equal(parseChecklist('ซื้อเสื้อ'), null)
  assert.equal(parseChecklist(null), null)
})

test('the checklist is shown to the reply model as ticked and open items', () => {
  const text = formatChecklistPromptContext({ goal: 'ซื้อเสื้อ', done: ['ได้ไซส์แล้ว'], todo: ['ยังไม่ได้ที่อยู่'] }, 'th')
  assert.ok(text.includes('เป้าหมาย: ซื้อเสื้อ'))
  assert.ok(text.includes('[x] ได้ไซส์แล้ว'))
  assert.ok(text.includes('[ ] ยังไม่ได้ที่อยู่'))
  assert.equal(formatChecklistPromptContext(null, 'th'), '')
  assert.ok(formatChecklistPromptContext({ goal: 'buy a shirt', done: [], todo: ['size'] }, 'en').includes('Goal: buy a shirt'))
})

test('the judge prompt carries the marker, the draft and the tool results, and forbids values', () => {
  const prompt = finishCheckPrompt({
    language: 'th',
    customerMessage: 'มียีนส์ขาม้าไหม ค่าส่งเท่าไหร่',
    history: 'ลูกค้า: สวัสดีค่ะ\nAI: สวัสดีค่ะ',
    draft: 'ขออภัยค่ะ ไม่มีสินค้านี้',
    toolSteps: [{ name: 'search_products', result: 'ไม่พบสินค้า'.repeat(100) }],
    previous: { goal: 'หากางเกง', done: [], todo: [] },
  })
  assert.ok(prompt.startsWith(FINISH_CHECK_MARKER))
  assert.ok(prompt.includes('ขออภัยค่ะ ไม่มีสินค้านี้'))
  assert.ok(prompt.includes('search_products'))
  assert.ok(prompt.includes('หากางเกง'))
  assert.ok(prompt.includes('ห้ามใส่ค่าจริง'))
  // long tool results are clipped
  assert.ok(prompt.length < 9_000)
})

test('the continuation note says the draft was not sent and lists what is missing', () => {
  const th = continuationNote(['ค้นด้วยคำว่า ยีนส์'], 'th')
  assert.ok(th.includes('ยังไม่ได้ส่งให้ลูกค้า'))
  assert.ok(th.includes('- ค้นด้วยคำว่า ยีนส์'))
  assert.ok(continuationNote(['search again'], 'en').includes('has NOT been sent'))
})

test('a greeting or a short question answered from the prompt is not checked', () => {
  const base = { toolCalls: 0, hasChecklist: false, isFirstCustomerTurn: true, stage: 'greeting' }
  assert.equal(shouldSkipFinishCheck(base), true)
  assert.equal(shouldSkipFinishCheck({ ...base, isFirstCustomerTurn: false }), true, 'still at the greeting stage')
  assert.equal(shouldSkipFinishCheck({ ...base, stage: 'discovery' }), true, 'first message, whatever the stage')
})

test('a lookup, a running checklist, or a later message in the chat is checked', () => {
  const base = { toolCalls: 0, hasChecklist: false, isFirstCustomerTurn: false, stage: 'discovery' }
  assert.equal(shouldSkipFinishCheck(base), false)
  assert.equal(shouldSkipFinishCheck({ ...base, isFirstCustomerTurn: true, toolCalls: 1 }), false)
  assert.equal(shouldSkipFinishCheck({ ...base, stage: 'greeting', hasChecklist: true }), false)
  assert.equal(shouldSkipFinishCheck({ ...base, stage: 'closing' }), false)
})

test('the judge prompt shows what each search was asked and forbids asking for the same words again', () => {
  const prompt = finishCheckPrompt({
    language: 'th', customerMessage: 'มียีนส์ไหม', history: '', draft: 'ไม่มีค่ะ',
    toolSteps: [{ name: 'search_products', args: { keyword: 'ยีนส์ขาม้า' }, result: 'ไม่พบ' }],
    previous: null,
  })
  assert.ok(prompt.includes('ยีนส์ขาม้า'))
  assert.ok(prompt.includes('ห้ามเสนอคำที่ซ้ำ'))
  assert.ok(prompt.includes('เสนอสินค้าที่มีอยู่จริงให้ลูกค้าเลือกต่อแล้ว'))
})
