import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { detectCustomerLanguage } from '../src/lib/i18n/customerMessages.ts'
import {
  GROUNDING_HANDOFF,
  GROUNDING_RULES,
  OFF_TOPIC_RULES,
  isOffTopicQuestion,
  assertGapShop,
  checkGrounding,
  chunksFromRetrievedText,
  gapInsert,
  planGapWrite,
  questionKey,
  type EvidenceChunk,
} from '../src/lib/ai/grounding.ts'

const CHUNK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SHOP_A = '11111111-1111-4111-8111-111111111111'
const SHOP_B = '22222222-2222-4222-8222-222222222222'

const chunks: EvidenceChunk[] = [
  { id: CHUNK, content: 'เสื้อยืดรุ่น SKU-8891 ราคา 290 บาท ส่งฟรีเมื่อซื้อครบ 2 ชิ้น' },
]

function check(draft: string, extra: { evidenceTexts?: string[]; customerMessage?: string; knowledgeMiss?: boolean; language?: 'th' | 'en'; chunks?: EvidenceChunk[]; codEnabled?: boolean | null } = {}) {
  return checkGrounding({
    draft,
    customerMessage: extra.customerMessage ?? 'เสื้อตัวนี้ราคาเท่าไหร่',
    language: extra.language ?? 'th',
    chunks: extra.chunks ?? chunks,
    evidenceTexts: extra.evidenceTexts ?? [],
    knowledgeMiss: extra.knowledgeMiss,
    codEnabled: extra.codEnabled,
  })
}

test('small talk keeps the reply and does not log or hand off', () => {
  const draft = 'สวัสดีค่ะ วันนี้สนใจดูสินค้าแบบไหนดีคะ'
  const verdict = check(draft, { customerMessage: 'สวัสดี' })
  assert.equal(verdict.skipped, true)
  assert.equal(verdict.shouldLog, false)
  assert.equal(verdict.shouldHandoff, false)
  assert.equal(verdict.text, draft)
  assert.equal(verdict.reason, 'small_talk')
})

test('a cited price that is in the chunk is kept and the citation is removed', () => {
  const verdict = check(`เสื้อยืดราคา 290 บาทค่ะ\n[[cite:chunk:${CHUNK}]]`)
  assert.equal(verdict.grounded, true)
  assert.equal(verdict.shouldHandoff, false)
  assert.equal(verdict.text.includes('290'), true)
  assert.equal(verdict.text.includes('[[cite:'), false)
  assert.equal(verdict.text.includes(CHUNK), false)
})

test('a price that is not in shop data is replaced and logged', () => {
  const verdict = check('เสื้อยืดราคา 999 บาทค่ะ สนใจไซส์ไหนดีคะ')
  assert.equal(verdict.grounded, false)
  assert.equal(verdict.shouldHandoff, true)
  assert.equal(verdict.shouldLog, true)
  assert.equal(verdict.reason, 'unsupported_shop_fact')
  assert.equal(verdict.text, GROUNDING_HANDOFF.th)
  assert.equal(verdict.text.includes('999'), false)
})

test('an invented chunk id does not make a missing warranty true', () => {
  const verdict = check(`รับประกัน 2 ปีค่ะ\n[[cite:chunk:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb]]`)
  assert.equal(verdict.grounded, false)
  assert.equal(verdict.reason, 'invented_citation')
  assert.equal(verdict.text.includes('รับประกัน'), false)
})

test('stock, payment, and hours from tool or shop text are allowed', () => {
  const stock = check('เหลือ 4 ชิ้นค่ะ', {
    evidenceTexts: ['check_stock: เสื้อยืด เหลือ 4 ชิ้น'],
    customerMessage: 'มีของไหม',
  })
  assert.equal(stock.grounded, true)

  const payment = check('โอนพร้อมเพย์ 0812345678 ได้เลยค่ะ', {
    evidenceTexts: ['พร้อมเพย์: 0812345678'],
    customerMessage: 'โอนยังไง',
  })
  assert.equal(payment.grounded, true)

  const hours = check('ร้านเปิด 09:00-18:00 น. ค่ะ', {
    evidenceTexts: ['เวลาทำการ จันทร์-ศุกร์ 09:00-18:00'],
    customerMessage: 'เปิดกี่โมง',
  })
  assert.equal(hours.grounded, true)
})

test('free shipping is refused when the shop text says it is not free', () => {
  const verdict = check('ส่งฟรีทั่วประเทศค่ะ', {
    evidenceTexts: ['ค่าจัดส่ง 50 บาท ไม่มีส่งฟรี'],
    customerMessage: 'ส่งฟรีไหม',
    chunks: [],
  })
  assert.equal(verdict.grounded, false)
  assert.equal(verdict.text, GROUNDING_HANDOFF.th)
})

test('free shipping is allowed when the chunk says so', () => {
  const verdict = check('สั่งครบ 2 ชิ้นส่งฟรีค่ะ', { customerMessage: 'ส่งฟรีไหม' })
  assert.equal(verdict.grounded, true)
  assert.equal(verdict.text.includes('ส่งฟรี'), true)
})

test('a knowledge miss that the model admits is logged without inventing a fact', () => {
  const draft = 'เรื่องนี้ยังไม่มีในข้อมูลร้านค่ะ เดี๋ยวให้แอดมินช่วยดูให้นะคะ'
  const verdict = check(draft, { knowledgeMiss: true, customerMessage: 'มีสาขาเชียงใหม่ไหม', chunks: [] })
  assert.equal(verdict.shouldLog, true)
  assert.equal(verdict.shouldHandoff, true)
  assert.equal(verdict.reason, 'unanswered')
  assert.equal(verdict.text, draft)
})

test('english handoff is used for an english customer', () => {
  const verdict = check('It is 50 baht for shipping nationwide.', {
    language: 'en',
    customerMessage: 'how much is shipping?',
    chunks: [],
  })
  assert.equal(verdict.text, GROUNDING_HANDOFF.en)
})

test('a LINE image without a caption uses Thai for an unsupported OT detail', () => {
  const verdict = check('เริ่มทำ OT เวลา 17:15 น.', {
    language: detectCustomerLanguage(''),
    customerMessage: '',
    chunks: [],
  })
  assert.equal(verdict.shouldHandoff, true)
  assert.equal(verdict.text, GROUNDING_HANDOFF.th)
})

test('a captionless image uses the latest customer text with a language signal', () => {
  assert.equal(detectCustomerLanguage('', ['Hello', 'ขอวิธีออกจากโอทีค่ะ', '12345']), 'th')
  assert.equal(detectCustomerLanguage('', ['สวัสดีค่ะ', 'I need help with overtime', '👍']), 'en')
  assert.equal(detectCustomerLanguage('How do I stop overtime?', ['สวัสดีค่ะ']), 'en')
  assert.equal(detectCustomerLanguage('หยุด OT ยังไงคะ', ['Hello']), 'th')
})

test('retrieved tool text yields chunk ids and content', () => {
  const parsed = chunksFromRetrievedText(`[chunk_id: ${CHUNK} | ไฟล์: price.pdf | หัวข้อ: เสื้อ]\nราคา 290 บาท`)
  assert.deepEqual(parsed, [{ id: CHUNK, content: 'ราคา 290 บาท' }])
})

test('gap identity is per shop and repeated questions increment', () => {
  assert.equal(questionKey('  ส่งฟรี  ไหม  '), questionKey('ส่งฟรี ไหม'))
  assert.throws(() => assertGapShop(''), /shop id is required/)
  assert.throws(() => gapInsert('not-a-shop', 'ส่งฟรีไหม', 'unanswered'))
  const rowA = gapInsert(SHOP_A, 'ส่งฟรีไหม', 'unanswered')
  const rowB = gapInsert(SHOP_B, 'ส่งฟรีไหม', 'unanswered')
  assert.equal(rowA.shop_id, SHOP_A)
  assert.equal(rowB.shop_id, SHOP_B)
  assert.notEqual(rowA.shop_id, rowB.shop_id)
  assert.deepEqual(planGapWrite(null), { action: 'insert' })
  assert.deepEqual(planGapWrite({ id: 'gap-1', status: 'dismissed', ask_count: 2 }), {
    action: 'increment',
    id: 'gap-1',
    askCount: 3,
  })
})

test('COD claims follow the shop switch both ways', () => {
  const offer = check('มีเก็บเงินปลายทางค่ะ', {
    evidenceTexts: ['ไม่รับเก็บเงินปลายทาง'],
    customerMessage: 'เก็บปลายทางได้ไหม',
    chunks: [],
    codEnabled: false,
  })
  assert.equal(offer.grounded, false)

  const denialWhenOn = check('ไม่รับเก็บปลายทางค่ะ', {
    evidenceTexts: ['เปิดเก็บเงินปลายทาง', 'วิธีชำระ: เก็บเงินปลายทาง'],
    customerMessage: 'เก็บปลายทางได้ไหม',
    chunks: [],
    codEnabled: true,
  })
  assert.equal(denialWhenOn.grounded, false)
  assert.equal(denialWhenOn.shouldHandoff, true)

  const denialWhenOff = check('ไม่รับเก็บปลายทางค่ะ', {
    evidenceTexts: ['ไม่รับเก็บเงินปลายทาง'],
    customerMessage: 'เก็บปลายทางได้ไหม',
    chunks: [],
    codEnabled: false,
  })
  assert.equal(denialWhenOff.grounded, true)
  assert.equal(denialWhenOff.text.includes('ไม่รับเก็บปลายทาง'), true)

  const offerWhenOn = check('มีเก็บเงินปลายทางค่ะ', {
    evidenceTexts: ['เปิดเก็บเงินปลายทาง'],
    customerMessage: 'เก็บปลายทางได้ไหม',
    chunks: [],
    codEnabled: true,
  })
  assert.equal(offerWhenOn.grounded, true)

  const unchecked = check('ไม่รับเก็บปลายทางค่ะ', {
    evidenceTexts: ['ไม่รับเก็บเงินปลายทาง'],
    customerMessage: 'เก็บปลายทางได้ไหม',
    chunks: [],
  })
  assert.equal(unchecked.grounded, false)
})

test('an out-of-stock claim needs stock evidence', () => {
  const invented = check('เสื้อยืดสินค้าหมดค่ะ', {
    evidenceTexts: ['เสื้อยืดโอเวอร์ไซส์ ราคา 290 บาท (คงเหลือ: 12 ชิ้น)'],
    customerMessage: 'หมดยัง',
    chunks: [],
  })
  assert.equal(invented.grounded, false)
  assert.equal(invented.shouldHandoff, true)

  const fromTool = check('เสื้อยืดสินค้าหมดค่ะ', {
    evidenceTexts: ['check_stock: เสื้อยืด หมดสต๊อก'],
    customerMessage: 'หมดยัง',
    chunks: [],
  })
  assert.equal(fromTool.grounded, true)

  const fromZero = check('กางเกงของหมดค่ะ', {
    evidenceTexts: ['กางเกงขาสั้นลินิน: 450 บาท (คงเหลือ: 0 ชิ้น)'],
    customerMessage: 'หมดยัง',
    chunks: [],
  })
  assert.equal(fromZero.grounded, true)
})

test('naming a closed time slot offers the real rounds instead of handing off', () => {
  const slots = 'เวลาว่าง: 11:00, 13:00, 15:00, 17:00'
  const offered = check('รอบ 18:00 ยังไม่มีค่ะ รอบที่ว่างคือ 11:00 13:00 15:00 และ 17:00 ค่ะ', {
    evidenceTexts: [slots],
    customerMessage: 'รอบ 18:00 ว่างมั้ย',
    chunks: [],
  })
  assert.equal(offered.grounded, true)
  assert.equal(offered.shouldHandoff, false)
  assert.equal(offered.text.includes('18:00'), true)
  assert.equal(offered.text.includes('11:00'), true)

  const onlyDenial = check('รอบ 18:00 ยังไม่มีค่ะ', {
    evidenceTexts: [slots],
    customerMessage: 'รอบ 18:00 ว่างมั้ย',
    chunks: [],
  })
  assert.equal(onlyDenial.grounded, true)
  assert.equal(onlyDenial.shouldHandoff, false)
  assert.match(onlyDenial.text, /11:00/)
  assert.match(onlyDenial.text, /17:00/)

  const inventedSlot = check('รอบ 18:00 ว่างค่ะ', {
    evidenceTexts: [slots],
    customerMessage: 'รอบ 18:00 ว่างมั้ย',
    chunks: [],
  })
  assert.equal(inventedSlot.grounded, false)
  assert.equal(inventedSlot.shouldHandoff, true)
})

test('the migration isolates gaps by shop and the prompt tells the model to look facts up', () => {
  const sql = readFileSync(new URL('../supabase/migrations/20261101000000_knowledge_gaps.sql', import.meta.url), 'utf8')
  assert.equal(sql.includes('USING (true)'), false)
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/)
  assert.match(sql, /shop_id IN \(SELECT workspace_id FROM public\.users/)
  assert.match(sql, /REVOKE ALL ON TABLE public\.knowledge_gaps FROM anon/)
  assert.match(sql, /knowledge_gaps_shop_question/)
  assert.match(GROUNDING_RULES, /search_knowledge_base/)
  assert.match(GROUNDING_RULES, /request_human_agent/)
  assert.match(GROUNDING_RULES, /\[\[cite:chunk:/)
})

// 1 Nov 2026, CheckMee: "11 คนอยู่แพ็กเกจเล็กค่ะ เดือนละ 660 บาท" was replaced with the hand-off.
// The price sweep read the customer's headcount as an 11-baht price the shop never wrote.
const pricing: EvidenceChunk[] = [
  { id: CHUNK, content: '11–20 คน (แพ็กเกจเล็ก): 60 บาท/คน/เดือน ขั้นต่ำ 660 บาท/เดือน\n- 11 คน: 660 บาท/เดือน หรือ 6,600 บาท/ปี' },
]

test('a headcount the customer gave is not read as a price', () => {
  const verdict = check('11 คนอยู่แพ็กเกจเล็กค่ะ เดือนละ 660 บาท (60 บาท × 11 คน) หรือจ่ายรายปี 6,600 บาท', {
    chunks: pricing,
    customerMessage: 'หากมีพนักงาน 11 คน ราคาเท่าไหร่ครับ',
  })
  assert.equal(verdict.grounded, true)
  assert.equal(verdict.shouldHandoff, false)
  assert.equal(verdict.text.includes('660'), true)
})

test('a headcount the shop wrote is allowed even when the customer did not say it', () => {
  const verdict = check('พนักงาน 11 คน ราคาเดือนละ 660 บาทค่ะ', { chunks: pricing, customerMessage: 'ราคาเท่าไหร่' })
  assert.equal(verdict.grounded, true)
})

test('a count nobody said is still unsupported', () => {
  const verdict = check('ซื้อ 37 คนขึ้นไปลดเหลือ 660 บาทค่ะ', { chunks: pricing, customerMessage: 'มีส่วนลดไหม' })
  assert.equal(verdict.grounded, false)
  assert.equal(verdict.reason, 'unsupported_shop_fact')
})

// 28 Nov 2026, CheckMee: "ถ้าเกินล่ะ" was answered with the right price list and handed off,
// because the 11 in "11–20 คน" (not followed directly by คน) was read as an 11-baht price.
const tiers: EvidenceChunk[] = [
  {
    id: CHUNK,
    content: [
      '11–20 คน (แพ็กเกจเล็ก): 60 บาท/คน/เดือน ขั้นต่ำ 660 บาท/เดือน',
      '21–30 คน (แพ็กเกจเริ่มต้น): 55 บาท/คน/เดือน ขั้นต่ำ 1,200 บาท/เดือน',
      '31–100 คน (แพ็กเกจมาตรฐาน): 45 บาท/คน/เดือน ขั้นต่ำ 1,650 บาท/เดือน',
      'เกิน 100 คน (แพ็กเกจไม่จำกัด): 35 บาท/คน/เดือน ขั้นต่ำ 4,500 บาท/เดือน',
    ].join('\n'),
  },
]

test('a headcount range beside a price is a count, not a price', () => {
  const draft = [
    'ถ้าเกิน 10 คน คิดตามจำนวนพนักงานค่ะ',
    '11–20 คน (แพ็กเกจเล็ก): 60 บาท/คน/เดือน ขั้นต่ำ 660 บาท/เดือน',
    '21–30 คน (แพ็กเกจเริ่มต้น): 55 บาท/คน/เดือน ขั้นต่ำ 1,200 บาท/เดือน',
    '31–100 คน (แพ็กเกจมาตรฐาน): 45 บาท/คน/เดือน ขั้นต่ำ 1,650 บาท/เดือน',
    'เกิน 100 คน (แพ็กเกจไม่จำกัด): 35 บาท/คน/เดือน ขั้นต่ำ 4,500 บาท/เดือน',
  ].join('\n')
  const verdict = check(draft, { chunks: tiers, customerMessage: 'ถ้าเกินล่ะ' })
  assert.equal(verdict.grounded, true)
  assert.equal(verdict.shouldHandoff, false)
  assert.equal(verdict.text.includes('1,650'), true)
})

test('other ways of writing a range are counts too', () => {
  for (const range of ['11 - 20 คน', '11 ถึง 20 คน', '11-20คน', '11 — 20 คน']) {
    const verdict = check(`${range} คนละ 60 บาทค่ะ`, { chunks: tiers, customerMessage: 'ถ้าเกินล่ะ' })
    assert.equal(verdict.grounded, true, range)
  }
})

test('a range nobody wrote is still unsupported', () => {
  const verdict = check('37–45 คน คนละ 60 บาทค่ะ', { chunks: tiers, customerMessage: 'ถ้าเกินล่ะ' })
  assert.equal(verdict.grounded, false)
  assert.equal(verdict.reason, 'unsupported_shop_fact')
})

test('a wrong price beside a real headcount range is still caught', () => {
  const verdict = check('11–20 คน คนละ 50 บาทค่ะ', { chunks: tiers, customerMessage: 'ถ้าเกินล่ะ' })
  assert.equal(verdict.grounded, false)
  assert.equal(verdict.text, GROUNDING_HANDOFF.th)
})

test('a price is not supported by the end of a longer price', () => {
  // "50 บาท" and "500 บาท" are the tail digits of "1,650 บาท" and "4,500 บาท".
  for (const wrong of ['คนละ 50 บาทค่ะ', 'ขั้นต่ำ 500 บาทค่ะ']) {
    const verdict = check(wrong, { chunks: tiers, customerMessage: 'ราคาเท่าไหร่' })
    assert.equal(verdict.grounded, false, wrong)
  }
  assert.equal(check('ขั้นต่ำ 1,650 บาทค่ะ', { chunks: tiers, customerMessage: 'ราคาเท่าไหร่' }).grounded, true)
  assert.equal(check('ราคา ฿290 ค่ะ', { customerMessage: 'ราคาเท่าไหร่' }).grounded, true)
})

test('a dash between two prices is not a headcount range', () => {
  // No count unit after "60-99", so both numbers are still checked as prices.
  const verdict = check('ราคา 60-99 บาทค่ะ', { chunks: tiers, customerMessage: 'ราคาเท่าไหร่' })
  assert.equal(verdict.grounded, false)
})

test('verified baht prices keep their full decimal value', () => {
  const evidenceTexts = ['ราคา 1,249.50 บาท', 'ค่าส่ง ฿9.50']
  for (const draft of ['ราคา 1,249.50 บาทค่ะ', 'ราคา ฿1,249.5 ค่ะ', 'ค่าส่ง 9.50 บาทค่ะ', 'ค่าส่ง ฿9.50 ค่ะ']) {
    const verdict = check(draft, { chunks: [], evidenceTexts })
    assert.equal(verdict.shouldHandoff, false, draft)
    assert.equal(verdict.text, draft)
  }
})

test('a wrong baht price is rejected even when only the fraction changes', () => {
  const evidenceTexts = ['ราคา 1,249.50 บาท', 'ค่าส่ง ฿9.50']
  for (const draft of ['ราคา 1,249 บาทค่ะ', 'ราคา 1,249.05 บาทค่ะ', 'ราคา 249.50 บาทค่ะ', 'ค่าส่ง ฿9 ค่ะ', 'ค่าส่ง ฿9.05 ค่ะ']) {
    const verdict = check(draft, { chunks: [], evidenceTexts })
    assert.equal(verdict.text, GROUNDING_HANDOFF.th, draft)
  }
})

test('a wrong price beside a real headcount is still caught', () => {
  const verdict = check('11 คน เดือนละ 550 บาทค่ะ', { chunks: pricing, customerMessage: '11 คน' })
  assert.equal(verdict.grounded, false)
  assert.equal(verdict.text, GROUNDING_HANDOFF.th)
})

test('an off-topic question answered with "I cannot check that" is not a knowledge gap', () => {
  const draft = 'น้องไม่ทราบสภาพอากาศสดค่ะ แต่ช่วงนี้แดดแรง ดื่มน้ำเยอะๆ นะคะ\nรับกาแฟเย็นสักแก้วไหมคะ'
  const verdict = check(draft, { knowledgeMiss: true, customerMessage: 'วันนี้อากาศดีไหมคะ', chunks: [] })
  assert.equal(verdict.shouldHandoff, false)
  assert.equal(verdict.shouldLog, false)
  assert.equal(verdict.reason, 'small_talk')
  assert.equal(verdict.text, draft)
})

test('off-topic detection ignores products that merely contain the word อากาศ', () => {
  assert.equal(isOffTopicQuestion('วันนี้อากาศดีไหม'), true)
  assert.equal(isOffTopicQuestion('ช่วยดูดวงให้หน่อย'), true)
  assert.equal(isOffTopicQuestion('กินข้าวยังครับ'), true)
  assert.equal(isOffTopicQuestion('เครื่องฟอกอากาศมีประกันไหม'), false)
  assert.equal(isOffTopicQuestion('มีสาขาเชียงใหม่ไหม'), false)
  // A shop question the model cannot answer is still handed off.
  const verdict = check('เรื่องนี้ยังไม่มีในข้อมูลร้านค่ะ เดี๋ยวให้แอดมินช่วยดูให้นะคะ', { knowledgeMiss: true, customerMessage: 'เครื่องฟอกอากาศมีประกันไหม', chunks: [] })
  assert.equal(verdict.shouldHandoff, true)
})

test('off-topic replies still cannot invent shop facts', () => {
  const verdict = check('อากาศดีแบบนี้ วันนี้ส่งฟรีทุกออเดอร์เลยค่ะ', { customerMessage: 'วันนี้อากาศดีไหม', chunks: [] })
  assert.equal(verdict.shouldHandoff, true)
  assert.equal(verdict.reason, 'unsupported_shop_fact')
})

test('the prompt tells the model to answer off-topic questions and steer back', () => {
  assert.ok(GROUNDING_RULES.includes(OFF_TOPIC_RULES))
  assert.match(OFF_TOPIC_RULES, /ห้ามเรียก request_human_agent/)
  assert.match(OFF_TOPIC_RULES, /วกกลับเข้าเรื่องร้าน/)
  assert.match(OFF_TOPIC_RULES, /ห้ามแต่งตัวเลข/)
  assert.match(GROUNDING_RULES, /ถ้าเป็นคำถามเกี่ยวกับร้าน .* แต่ไม่มีข้อมูล/)
})

// CheckMee, 24 Nov 2026: the bot asked for the shop's working hours, the owner
// answered "03:10-12:10 และ 10:00-20:00", and the setup advice that repeated those
// times was swapped for the hand-off because the times were not in the shop's data.
const SETUP_CHUNK: EvidenceChunk[] = [{ id: CHUNK, content: 'ตั้งค่าเวลาทำงาน: เมนู ตั้งค่าวันทำงาน เลือกสถานที่ แล้วใส่เวลาเข้าและเลิกงาน ถ้ามีหลายกะให้เพิ่มสถานที่แยกต่อกะ' }]

test('times the customer just gave are not unsupported shop facts', () => {
  const draft = 'ร้านมี 2 กะ ให้สร้างสถานที่ 2 อันค่ะ\nกะเช้า 03:10-12:10\nกะสาย 10:00-20:00\nแล้วเลือกสถานที่ให้พนักงานแต่ละคนได้เลยค่ะ'
  const verdict = check(draft, { customerMessage: 'เวลาทำงาน 03:10-12:10 และ 10:00-20:00', chunks: SETUP_CHUNK })
  assert.equal(verdict.shouldHandoff, false)
  assert.equal(verdict.text, draft)
})

test('amounts the customer stated can be repeated back in setup advice', () => {
  const draft = 'ตั้งค่าแรงรายวัน 450 บาท ได้ที่เมนู ตั้งค่าวันทำงาน ค่ะ'
  const verdict = check(draft, { customerMessage: 'ร้านเราจ่ายพนักงานวันละ 450 บาท', chunks: SETUP_CHUNK })
  assert.equal(verdict.shouldHandoff, false)
})

test('a customer asking about a time is not evidence for confirming it', () => {
  const verdict = check('ร้านเปิดถึง 20:00 ค่ะ', { customerMessage: 'ร้านเปิดถึง 20:00 ไหม', chunks: SETUP_CHUNK })
  assert.equal(verdict.shouldHandoff, true)
})

test('a discount the customer proposes is never confirmed from their own words', () => {
  const verdict = check('ได้ค่ะ ลดให้ 100 บาทนะคะ', { customerMessage: 'ลดให้ 100 บาทได้เลย', chunks: SETUP_CHUNK })
  assert.equal(verdict.shouldHandoff, true)
})

// 5 Dec 2026, Chat Playground on gemini-3.5-flash-lite: a CheckMee reply ended with
// "[cite: 0a14d1d4-603e-44dc-8b2d-83ab81dcbfb8]" - single brackets, no "chunk:" - and the
// marker reached the customer because only [[cite:...]] was removed.
test('citation markers in any bracket form never reach the customer', () => {
  for (const marker of [
    `[cite: ${CHUNK}]`,
    `[cite:chunk:${CHUNK}]`,
    `[[cite: chunk:${CHUNK}, tool:search_products]]`,
    `【cite: ${CHUNK}】`,
  ]) {
    const verdict = check(`เสื้อยืดราคา 290 บาทค่ะ ${marker} สนใจไซส์ไหนคะ`)
    assert.doesNotMatch(verdict.text, /cite/i, marker)
    assert.match(verdict.text, /สนใจไซส์ไหนคะ/)
  }
})
