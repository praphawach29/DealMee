import assert from 'node:assert/strict'
import test from 'node:test'
import { addParagraphBreaks } from '../src/lib/ai/salesAgentEngine.ts'

// 11 Dec 2026, CheckMee on LINE: numbered steps came as one dense block.
const RAW = [
  'พนักงานส่ง OT ได้ 2 แบบ ผ่าน LINE ของตัวเองค่ะ',
  '1. บันทึก OT: กดเมนู "บันทึก OT" เลือกวัน เวลาเริ่มและสิ้นสุด แล้วกดยืนยัน',
  '2. กดตามจริง: กดปุ่ม "เริ่มทำ OT" เมื่อเริ่มงาน และกด "สิ้นสุด OT" เมื่อทำเสร็จค่ะ',
].join('\n')

test('numbered steps get a heading, the detail under it and a blank line between steps', () => {
  assert.equal(addParagraphBreaks(RAW), [
    'พนักงานส่ง OT ได้ 2 แบบ ผ่าน LINE ของตัวเองค่ะ',
    '',
    '1. บันทึก OT',
    'กดเมนู "บันทึก OT" เลือกวัน เวลาเริ่มและสิ้นสุด แล้วกดยืนยัน',
    '',
    '2. กดตามจริง',
    'กดปุ่ม "เริ่มทำ OT" เมื่อเริ่มงาน และกด "สิ้นสุด OT" เมื่อทำเสร็จค่ะ',
  ].join('\n'))
})

test('a closing question is set apart from the last step', () => {
  const out = addParagraphBreaks(`${RAW}\nให้น้อง Check แนะนำเพิ่มเติมไหมคะ`)
  assert.ok(out.endsWith('\n\nให้น้อง Check แนะนำเพิ่มเติมไหมคะ'))
})

test('a reply the model already spaced is left alone', () => {
  const spaced = 'ทำได้ค่ะ\n\n📌 วิธีที่ 1\n• กดเมนู'
  assert.equal(addParagraphBreaks(spaced), spaced)
})

test('a short reply stays as it is', () => {
  assert.equal(addParagraphBreaks('ได้ค่ะ\nพรุ่งนี้ส่งให้นะคะ'), 'ได้ค่ะ\nพรุ่งนี้ส่งให้นะคะ')
})
