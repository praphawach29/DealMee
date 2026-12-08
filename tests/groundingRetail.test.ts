import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { GROUNDING_HANDOFF, GROUNDING_RULES, checkGrounding, type GroundingInput } from '../src/lib/ai/grounding.ts'
import { codPaymentInfoLine } from '../src/lib/ai/codPolicy.ts'

// Retail test through the Chat Playground, 3 Dec 2026 (JackShop and Sunday Clothing).
// Correct replies were swapped for the admin hand-off because the checker read
// totals, quantities, sizes and spoken times as unsupported prices.

const JACK_CATALOG = [
  { name: 'เคสมือถือลายการ์ตูน', price: 199 },
  { name: 'กระบอกน้ำสแตนเลส', price: 320 },
  { name: 'เสื้อยืดลายการ์ตูน', price: 259 },
  { name: 'รองเท้าผ้าใบสีขาว', price: 1290 },
]
const JACK_EVIDENCE = [
  '[แคตตาล็อกสินค้าของร้าน]\n' +
    '- เคสมือถือลายการ์ตูน (เคสซิลิโคน รองรับ iPhone และ Samsung): 199 บาท (คงเหลือ: 50 ชิ้น)\n' +
    '- กระบอกน้ำสแตนเลส (เก็บความเย็นได้ 24 ชั่วโมง ขนาด 500ml): 320 บาท (คงเหลือ: 25 ชิ้น)\n' +
    '- เสื้อยืดลายการ์ตูน: 259 บาท (คงเหลือ: 30 ชิ้น)\n' +
    '- รองเท้าผ้าใบสีขาว (ไซส์ 36-44): 1,290 บาท (คงเหลือ: 0 ชิ้น)',
  'ทางร้านจัดส่งสินค้าวันจันทร์-เสาร์ ตัดรอบส่ง 14:00 น. ค่าจัดส่งเหมาจ่าย 50 บาท (สั่งซื้อครบ 800 บาท ส่งฟรี)',
]
const SUNDAY_CATALOG = [
  { name: 'เสื้อยืด Oversize สีดำ', price: 350 },
  { name: 'กางเกงขากว้าง ผ้าพลีท', price: 690 },
]
const SUNDAY_EVIDENCE = [
  '- เสื้อยืด Oversize สีดำ: 350 บาท\n- กางเกงขากว้าง ผ้าพลีท (ฟรีไซซ์ เอว 24-34 นิ้ว): 690 บาท',
  'Q: ค่าส่งและระยะเวลาจัดส่ง\nA: ส่งทั่วประเทศผ่าน Kerry และไปรษณีย์ไทย ค่าส่ง 40 บาท ซื้อครบ 1,000 บาทส่งฟรี สั่งก่อนบ่ายสองโมงส่งของภายในวันนั้น ได้รับภายใน 1-3 วันทำการ',
]

function check(draft: string, customerMessage: string, extra: Partial<GroundingInput> = {}) {
  return checkGrounding({
    draft,
    customerMessage,
    language: 'th',
    chunks: [],
    evidenceTexts: JACK_EVIDENCE,
    catalog: JACK_CATALOG,
    ...extra,
  })
}

// ── 1. Totals ──────────────────────────────────────────────────────────────

test('a total that is the catalog price times the asked quantity is supported', () => {
  const cases: [string, string][] = [
    ['เคสไอโฟนลายการ์ตูนเท่าไหร่ 2 ชิ้นเท่าไหร่ครับ', 'เคสมือถือลายการ์ตูน ชิ้นละ 199 บาทค่ะ 2 ชิ้น รวมเป็น 398 บาทนะคะ'],
    ['กระบอกน้ำสแตนเลส 3 ใบ ราคาเท่าไหร่', 'กระบอกน้ำสแตนเลส ราคาใบละ 320 บาทค่ะ สั่ง 3 ใบ รวมเป็นเงิน 960 บาทนะคะ'],
    ['เสื้อยืดลายการ์ตูน 2 ตัว ค่าส่งเท่าไหร่', 'เสื้อยืดลายการ์ตูน ตัวละ 259 บาทค่ะ สั่ง 2 ตัว รวมเป็น 518 บาทนะคะ'],
  ]
  for (const [asked, draft] of cases) {
    const verdict = check(draft, asked)
    assert.equal(verdict.grounded, true, draft)
    assert.equal(verdict.text, draft)
  }
})

test('a total plus the shop shipping fee is supported', () => {
  const draft = 'เคสมือถือลายการ์ตูน ชิ้นละ 199 บาทค่ะ 2 ชิ้น รวมเป็น 398 บาทนะคะ (มีค่าจัดส่งเหมาจ่าย 50 บาท รวมเป็น 448 บาทค่ะ)'
  assert.equal(check(draft, 'เคส 2 ชิ้นเท่าไหร่').grounded, true)
  const shirts = 'ค่าจัดส่งเหมาจ่าย 50 บาทค่ะ สำหรับ 2 ตัวยอดรวมค่าส่งจะอยู่ที่ 568 บาทค่า'
  assert.equal(check(shirts, 'เสื้อยืดลายการ์ตูน 2 ตัว ค่าส่งเท่าไหร่').grounded, true)
})

test('a total over several catalog items is supported', () => {
  const draft = 'เสื้อยืด Oversize สีดำ ราคาตัวละ 350 บาท (2 ตัว = 700 บาท)\nกางเกงขากว้าง ผ้าพลีท 690 บาท\nรวมเป็นเงิน 1,390 บาทค่ะ'
  const verdict = check(draft, 'เสื้อ oversize ดำ 2 ตัว กับกางเกงพลีท 1 ตัว ส่งฟรีไหม รวมเท่าไหร่', {
    evidenceTexts: SUNDAY_EVIDENCE,
    catalog: SUNDAY_CATALOG,
  })
  assert.equal(verdict.grounded, true)
})

// 8 Dec 2026 benchmark: every model computed 970 correctly and every reply was handed off.
test('a total with free shipping and the COD fee is supported', () => {
  const evidence = [
    '- กางเกงยีนส์ขาม้า: 590 บาท\n- หมวกแก๊ปปักลาย: 350 บาท',
    'เก็บเงินปลายทาง (COD): เปิด ค่าธรรมเนียม 30 บาท\nค่าส่ง: เหมา 50 บาททุกพื้นที่ ส่งฟรีเมื่อซื้อครบ 500 บาท',
  ]
  const catalog = [{ name: 'กางเกงยีนส์ขาม้า', price: 590 }, { name: 'หมวกแก๊ปปักลาย', price: 350 }]
  const draft = 'กางเกงยีนส์ขาม้า 590 บาท + หมวกแก๊ปปักลาย 350 บาท = 940 บาท\nยอดเกิน 500 บาท ส่งฟรีค่ะ\nเก็บเงินปลายทางมีค่าธรรมเนียม 30 บาท\nรวมทั้งหมด 970 บาทค่ะ'
  const verdict = check(draft, 'ถ้าซื้อกางเกงยีนส์ 1 ตัว กับหมวก 1 ใบ ส่งเชียงใหม่ เก็บเงินปลายทาง ทั้งหมดกี่บาทครับ', {
    evidenceTexts: evidence, catalog, codEnabled: true,
  })
  assert.equal(verdict.grounded, true, JSON.stringify(verdict.unsupported))
  // A number that does not come out of the shop's prices is still rejected.
  const wrong = check(draft.replace('970', '985'), 'ทั้งหมดกี่บาท', { evidenceTexts: evidence, catalog, codEnabled: true })
  assert.equal(wrong.grounded, false)
})

test('a per-person price times the headcount is supported', () => {
  const evidence = ['แพ็กเกจเล็ก 11–20 คน คิดคนละ 60 บาท/เดือน']
  const draft = 'ทีม 15 คนอยู่แพ็กเกจเล็ก คนละ 60 บาท รวมเดือนละ 900 บาทค่ะ'
  assert.equal(check(draft, 'พนักงาน 15 คน ต้องจ่ายเดือนละเท่าไหร่', { evidenceTexts: evidence, catalog: [] }).grounded, true)
  assert.equal(check(draft.replace('900', '950'), 'พนักงาน 15 คน ต้องจ่ายเดือนละเท่าไหร่', { evidenceTexts: evidence, catalog: [] }).grounded, false)
})

test('a shop percentage applied to a total is supported', () => {
  const evidence = ['- เครื่องพิมพ์ฉลาก: 1,290 บาท', 'เก็บเงินปลายทาง ค่าธรรมเนียม 3% ของยอดสินค้า']
  const draft = 'เครื่องพิมพ์ฉลาก 1,290 บาท เก็บเงินปลายทางบวก 3% เป็น 1,329 บาทค่ะ'
  const verdict = check(draft, 'เครื่องพิมพ์ฉลาก เก็บปลายทางทั้งหมดเท่าไหร่', {
    evidenceTexts: evidence, catalog: [{ name: 'เครื่องพิมพ์ฉลาก', price: 1290 }], codEnabled: true,
  })
  assert.equal(verdict.grounded, true, JSON.stringify(verdict.unsupported))
})

test('the customer budget may be repeated in a sentence that says แถม', () => {
  const draft = 'ในงบ 1,000 บาท แนะนำ กระเป๋าสะพายหนัง PU ราคา 890 บาท แถมยังกันน้ำ'
  const evidence = ['- กระเป๋าสะพายหนัง PU: 890 บาท กันน้ำได้']
  const catalog = [{ name: 'กระเป๋าสะพายหนัง PU', price: 890 }]
  const asked = 'งบ 1,000 บาท อยากได้ของขวัญให้แฟนผู้หญิง เธอชอบเที่ยว ช่วยจัดให้หน่อยครับ'
  assert.equal(check(draft, asked, { evidenceTexts: evidence, catalog }).grounded, true)
  // A discount the customer asks for is still not the shop's offer.
  assert.equal(check('ลดให้ 100 บาทค่ะ', 'ลดให้ 100 บาทได้เลย', { evidenceTexts: evidence, catalog }).grounded, false)
})

test('a reply may count the items it recommends', () => {
  const evidence = ['- กระเป๋าสะพายหนัง PU: 890 บาท']
  const catalog = [{ name: 'กระเป๋าสะพายหนัง PU', price: 890 }]
  const asked = 'งบ 1,000 บาท อยากได้ของขวัญให้แฟนผู้หญิง เธอชอบเที่ยว'
  assert.equal(check('ในงบ 1,000 บาท แนะนำ 2 ชิ้นนี้เลยค่า', asked, { evidenceTexts: evidence, catalog }).grounded, true)
  // Stock counts still need the shop's data.
  assert.equal(check('กระเป๋าสะพายหนัง PU 890 บาท เหลือ 2 ชิ้นค่ะ', asked, { evidenceTexts: evidence, catalog }).grounded, false)
})

test('an abbreviated unit matches the shop text', () => {
  const evidence = ['- กระบอกน้ำสแตนเลส: 320 บาท เก็บความเย็นได้ 24 ชั่วโมง']
  const catalog = [{ name: 'กระบอกน้ำสแตนเลส', price: 320 }]
  assert.equal(check('กระบอกน้ำสแตนเลส (320 บาท) เก็บความเย็นได้ 24 ชม.', 'แนะนำของขวัญ', { evidenceTexts: evidence, catalog }).grounded, true)
  assert.equal(check('กระบอกน้ำสแตนเลส (320 บาท) เก็บความเย็นได้ 48 ชม.', 'แนะนำของขวัญ', { evidenceTexts: evidence, catalog }).grounded, false)
})

test('a spec number the shop wrote is not read as a price', () => {
  const evidence = ['- กระบอกน้ำสแตนเลส: 320 บาท\n  กระบอกน้ำสแตนเลส 304 ฟู้ดเกรด เก็บความเย็นได้ 24 ชั่วโมง']
  const catalog = [{ name: 'กระบอกน้ำสแตนเลส', price: 320 }]
  assert.equal(check('กระบอกน้ำสแตนเลส (320 บาท) สแตนเลส 304 ฟู้ดเกรด เก็บความเย็นได้ 24 ชม.', 'ของขวัญให้แม่', { evidenceTexts: evidence, catalog }).grounded, true)
  assert.equal(check('กระบอกน้ำสแตนเลส (320 บาท) สแตนเลส 316 ฟู้ดเกรด', 'ของขวัญให้แม่', { evidenceTexts: evidence, catalog }).grounded, false)
})

test('a total may use the quantity from an earlier customer message', () => {
  const evidence = ['- เสื้อยืดลายการ์ตูน: 259 บาท', 'เก็บเงินปลายทาง (COD): เปิด ค่าธรรมเนียม 30 บาท\nค่าส่ง: เหมา 50 บาท ส่งฟรีเมื่อซื้อครบ 500 บาท']
  const catalog = [{ name: 'เสื้อยืดลายการ์ตูน', price: 259 }]
  const draft = 'เปิดออเดอร์เก็บเงินปลายทาง ยอดรวม 548 บาทให้เลยค่ะ'
  assert.equal(check(draft, 'โอเคค่ะ เอาเลย', { evidenceTexts: evidence, catalog, codEnabled: true }).grounded, false)
  assert.equal(check(draft, 'โอเคค่ะ เอาเลย', {
    evidenceTexts: evidence, catalog, codEnabled: true,
    recentCustomerText: 'เสื้อยืดลายการ์ตูน 2 ตัว เก็บปลายทางได้ไหมคะ ทั้งหมดกี่บาท\nโอเคค่ะ เอาเลย',
  }).grounded, true)
})

test('a wrong total is still rejected', () => {
  for (const draft of ['เคสมือถือลายการ์ตูน 2 ชิ้น รวมเป็น 400 บาทค่ะ', 'เคสมือถือลายการ์ตูน 2 ชิ้น รวมค่าส่งเป็น 450 บาทค่ะ']) {
    const verdict = check(draft, 'เคส 2 ชิ้นเท่าไหร่')
    assert.equal(verdict.text, GROUNDING_HANDOFF.th, draft)
  }
})

test('a total for a quantity nobody mentioned is rejected', () => {
  // 199 × 5 = 995, but neither the customer nor the reply says 5.
  const verdict = check('เคสมือถือลายการ์ตูน รวมเป็น 995 บาทค่ะ', 'เคสเท่าไหร่')
  assert.equal(verdict.grounded, false)
})

test('a total needs a catalog, not just any amount in shop text', () => {
  // 50 baht shipping × 2 is not a price of anything.
  const verdict = check('2 ชิ้น 100 บาทค่ะ', 'ค่าส่ง 2 ชิ้นเท่าไหร่')
  assert.equal(verdict.grounded, false)
})

// ── 2. Sizes, quantities and measures beside a price ───────────────────────

test('a size beside a price is not read as baht', () => {
  for (const [asked, draft] of [
    ['รองเท้าผ้าใบขาว ไซส์ 42 มีไหม ราคาเท่าไหร่', 'รองเท้าผ้าใบสีขาว ไซส์ 42 ราคา 1,290 บาทค่ะ'],
    ['รองเท้าผ้าใบราคาเท่าไหร่', 'รองเท้าผ้าใบสีขาวราคา 1,290 บาท มีไซส์ 36-44 ค่ะ'],
    ['รองเท้าเบอร์ 40 ราคาเท่าไหร่', 'รองเท้าผ้าใบสีขาว เบอร์ 40 ราคา 1,290 บาทค่ะ'],
  ]) {
    assert.equal(check(draft, asked).grounded, true, draft)
  }
})

test('a measure or quantity unit beside a price is not read as baht', () => {
  const cases: [string, string][] = [
    ['tumbler สแตนเลส ราคาเท่าไร', 'กระบอกน้ำสแตนเลส (ขนาด 500ml) ราคา 320 บาทค่ะ'],
    ['tumbler สแตนเลส ราคาเท่าไร', 'กระบอกน้ำสแตนเลส ขนาด 500 ml ราคา 320 บาทค่ะ'],
    ['เคส 2 ชิ้นเท่าไหร่', 'สั่ง 2 ชิ้น ราคาชิ้นละ 199 บาทค่ะ'],
  ]
  for (const [asked, draft] of cases) assert.equal(check(draft, asked).grounded, true, draft)
  const pants = check('กางเกงขากว้าง ผ้าพลีท ราคา 690 บาท เอว 24-34 นิ้วค่ะ', 'กางเกงพลีทเท่าไหร่', {
    evidenceTexts: SUNDAY_EVIDENCE,
    catalog: SUNDAY_CATALOG,
  })
  assert.equal(pants.grounded, true)
})

test('a size or measure nobody wrote is still unsupported', () => {
  assert.equal(check('รองเท้าผ้าใบสีขาว ไซส์ 46 ราคา 1,290 บาทค่ะ', 'รองเท้าราคาเท่าไหร่').grounded, false)
  assert.equal(check('กระบอกน้ำสแตนเลส ขนาด 750ml ราคา 320 บาทค่ะ', 'กระบอกน้ำราคาเท่าไร').grounded, false)
})

test('stock left still needs stock evidence even when the customer said the number', () => {
  const verdict = check('เคสมือถือลายการ์ตูน เหลือ 2 ชิ้น ราคา 199 บาทค่ะ', 'เคสเหลือ 2 ชิ้นไหม')
  assert.equal(verdict.grounded, false)
})

// ── 3. Spoken Thai times ───────────────────────────────────────────────────

test('a clock time matches the same time written in spoken Thai', () => {
  const draft = 'จัดส่งถึงเชียงใหม่ใช้เวลาประมาณ 1-3 วันทำการค่ะ หากสั่งก่อน 14:00 น. ส่งของภายในวันนั้นค่ะ'
  const verdict = check(draft, 'ได้ของกี่วันคะ อยู่เชียงใหม่', { evidenceTexts: SUNDAY_EVIDENCE, catalog: SUNDAY_CATALOG })
  assert.equal(verdict.grounded, true)
})

test('spoken Thai times map to the right clock time', () => {
  const pairs: [string, string][] = [
    ['ตัดรอบบ่ายโมง', '13:00'],
    ['ตัดรอบบ่าย 3 โมง', '15:00'],
    ['เปิดแปดโมงเช้า', '08:00'],
    ['ปิดห้าโมงเย็น', '17:00'],
    ['ปิดสองทุ่ม', '20:00'],
    ['ตัดรอบเที่ยง', '12:00'],
    ['ตัดรอบบ่ายสองโมงครึ่ง', '14:30'],
  ]
  for (const [shop, time] of pairs) {
    const verdict = check(`ตัดรอบ ${time} น. ค่ะ`, 'ตัดรอบกี่โมง', { evidenceTexts: [shop] })
    assert.equal(verdict.grounded, true, `${shop} -> ${time}`)
  }
  // The wrong hour is still caught.
  assert.equal(check('ตัดรอบ 15:00 น. ค่ะ', 'ตัดรอบกี่โมง', { evidenceTexts: ['ตัดรอบบ่ายสองโมง'] }).grounded, false)
})

// ── 5. Opening hours ───────────────────────────────────────────────────────

test('an invented 24-hour opening claim is caught even when a product says 24 ชั่วโมง', () => {
  const draft = 'หน้าร้านออนไลน์เปิดให้บริการสั่งซื้อและทักแชทสอบถามได้ตลอด 24 ชั่วโมงเลยนะคะ'
  const verdict = check(draft, 'ร้านเปิดกี่โมงคะ', { hoursEvidence: [] })
  assert.equal(verdict.grounded, false)
  assert.equal(verdict.text, GROUNDING_HANDOFF.th)
})

test('opening hours are checked against the business hours, not product text', () => {
  const evidenceTexts = [...JACK_EVIDENCE, '[เวลาทำการของร้าน]\nจันทร์-ศุกร์ 09:00-18:00 (เวลาประเทศไทย)']
  const hoursEvidence = ['[เวลาทำการของร้าน]\nจันทร์-ศุกร์ 09:00-18:00 (เวลาประเทศไทย)']
  assert.equal(check('ร้านเปิดให้บริการ 09:00-18:00 น. ค่ะ', 'เปิดกี่โมง', { evidenceTexts, hoursEvidence }).grounded, true)
  // 14:00 is the shipping cut-off, not an opening time.
  assert.equal(check('ร้านเปิดให้บริการถึง 14:00 น. ค่ะ', 'เปิดถึงกี่โมง', { evidenceTexts, hoursEvidence }).grounded, false)
  // A shipping cut-off is not an opening-hours claim and still uses all shop text.
  assert.equal(check('ตัดรอบส่ง 14:00 น. ค่ะ', 'ตัดรอบกี่โมง', { evidenceTexts, hoursEvidence }).grounded, true)
})

test('opening hours written in the knowledge base still count', () => {
  const hoursEvidence = ['Q: ร้านเปิดกี่โมง\nA: ร้านเปิดทุกวัน 10 โมงถึงสองทุ่ม']
  const verdict = check('ร้านเปิดทุกวัน 10:00-20:00 น. ค่ะ', 'เปิดกี่โมง', { evidenceTexts: hoursEvidence, hoursEvidence })
  assert.equal(verdict.grounded, true)
})

// ── 4. COD in the payment section ──────────────────────────────────────────

test('the payment section states the COD switch and fee', () => {
  assert.equal(codPaymentInfoLine({ cod_enabled: true, cod_fee_type: 'flat', cod_fee_amount: 30 }), '- เก็บเงินปลายทาง (COD): รับ ค่าธรรมเนียม 30 บาท')
  assert.equal(codPaymentInfoLine({ cod_enabled: true, cod_fee_type: 'percent', cod_fee_amount: 3 }), '- เก็บเงินปลายทาง (COD): รับ ค่าธรรมเนียม 3% ของยอดสั่งซื้อ')
  assert.equal(codPaymentInfoLine({ cod_enabled: true, cod_fee_amount: 0 }), '- เก็บเงินปลายทาง (COD): รับ ไม่มีค่าธรรมเนียม')
  assert.equal(codPaymentInfoLine({ cod_enabled: false, cod_fee_amount: 30 }), '- เก็บเงินปลายทาง (COD): ไม่รับ')
  assert.equal(codPaymentInfoLine({ cod_enabled: null }), '- เก็บเงินปลายทาง (COD): ไม่รับ')
})

test('a COD offer with the fee is grounded by the payment section', () => {
  const payment = `[ช่องทางชำระเงิน]\n${codPaymentInfoLine({ cod_enabled: true, cod_fee_type: 'flat', cod_fee_amount: 30 })}`
  const verdict = check('ได้ค่ะ ร้านรับเก็บเงินปลายทาง ค่าธรรมเนียม 30 บาทค่ะ', 'เก็บเงินปลายทางได้ไหมคะ', {
    evidenceTexts: [...JACK_EVIDENCE, payment],
    codEnabled: true,
  })
  assert.equal(verdict.grounded, true)
})

test('the engine puts the COD line in the payment section and passes the catalog and hours to the check', () => {
  const engine = readFileSync(new URL('../src/lib/ai/salesAgentEngine.ts', import.meta.url), 'utf8')
  assert.match(engine, /codPaymentInfoLine\(shop\)/)
  assert.match(engine, /catalog: state\.groundingCatalog/)
  assert.match(engine, /hoursEvidence:/)
})

// ── Customer's own time ────────────────────────────────────────────────────
// 3 Dec 2026, JackShop: "สั่งวันนี้บ่ายโมง ของจะออกวันไหน" — the reply repeated the customer's
// 13:00 next to the 14:00 cut-off and was handed off, because only shop text counted.

test("the customer's time passes beside a shop-confirmed time", () => {
  const asked = 'สั่งวันนี้บ่ายโมง ของจะออกวันไหนคะ'
  for (const draft of [
    'สั่ง 13:00 น. ทันรอบตัด 14:00 น. ค่ะ ของจะออกวันนี้เลยนะคะ',
    'ร้านตัดรอบส่ง 14:00 น. ค่ะ สั่งตอน 13:00 จึงส่งออกภายในวันนี้ค่ะ',
  ]) {
    const verdict = check(draft, asked)
    assert.equal(verdict.grounded, true, draft)
    assert.equal(verdict.text, draft)
  }
})

test("the customer's time passes in a condition about their own order", () => {
  const draft = 'ถ้าคุณลูกค้าสั่งซื้อและชำระเงินภายในเวลา 13:00 น. ของจะส่งออกภายในวันนี้ค่ะ'
  assert.equal(check(draft, 'สั่งวันนี้บ่ายโมง ของจะออกวันไหนคะ').grounded, true)
})

test("the customer's time never becomes a shop fact on its own", () => {
  const evidenceTexts = [...JACK_EVIDENCE]
  const hoursEvidence = ['เวลาทำการ: จันทร์-เสาร์ 10:00-20:00']
  // A guess turned into opening hours, with or without a condition
  assert.equal(check('ร้านเปิด 13:00 น. ค่ะ', 'ร้านเปิดบ่ายโมงไหม', { evidenceTexts, hoursEvidence }).grounded, false)
  assert.equal(check('ถ้ามาตอน 13:00 น. ร้านเปิดให้บริการแล้วค่ะ', 'ไปบ่ายโมงร้านเปิดยัง', { evidenceTexts }).grounded, false)
  // A time stated as the shop's cut-off
  assert.equal(check('ร้านตัดรอบส่ง 13:00 น. ค่ะ', 'ตัดรอบบ่ายโมงใช่ไหม').grounded, false)
  // A time the customer did not say
  assert.equal(check('ถ้าสั่งภายใน 15:00 น. ส่งวันนี้ค่ะ', 'สั่งวันนี้บ่ายโมง ของจะออกวันไหนคะ').grounded, false)
})

test('the prompt tells the bot to compare an order time with the cut-off', () => {
  // 3 Dec 2026: "สั่งบ่ายโมง" was answered "หลังบ่ายโมงส่งวันถัดไป" with a 14:00 cut-off
  assert.match(GROUNDING_RULES, /เทียบกับเวลาตัดรอบของร้าน/)
})
