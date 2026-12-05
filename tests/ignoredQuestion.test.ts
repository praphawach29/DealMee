import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { replyEchoesQuestion, replyIgnoresQuestion, replyIsGreetingOnly, stripEchoedQuestion } from '../src/lib/ai/ignoredQuestion.ts'
import type { ModelCaller, ModelStepResult } from '../src/lib/ai/salesAgentEngine.ts'
import type { EvalCase } from './eval/fixtures/cases.ts'
import { shopById } from './eval/fixtures/shops.ts'
import { runEvalTurn } from './eval/runTurn.ts'

// 5 Dec 2026, CheckMee on the production model setup (Flash-Lite answered directly):
const ASKED_HOLIDAY = 'ทำไมพนักงานไม่ได้เงินพิเศษวันหยุด 5 ธันวา'
const ASKED_DAILY = 'พนักงานรายวัน วันนักขัตฤกษ์ไม่ได้มาทำงาน ระบบจ่ายเงินให้ไหม'

test('a reply that only repeats the question is caught', () => {
  assert.equal(replyEchoesQuestion(ASKED_HOLIDAY, ASKED_HOLIDAY), true)
  assert.equal(replyEchoesQuestion('ทำไมพนักงานไม่ได้เงินพิเศษวันหยุด 5 ธันวาคะ?', ASKED_HOLIDAY), true)
  assert.equal(replyEchoesQuestion('5 ธันวาเป็นวันหยุดนักขัตฤกษ์ค่ะ ต้องมีคำขอ OT ที่อนุมัติแล้ว', ASKED_HOLIDAY), false)
  // too short to tell an echo from a real one-word answer
  assert.equal(replyEchoesQuestion('ได้ค่ะ', 'ได้ไหม'), false)
})

test('a greeting sent back to a real question is caught', () => {
  const production = 'สวัสดีค่ะ ต้องการสอบถามข้อมูลเกี่ยวกับระบบลงเวลาและการคำนวณเงินเดือนของ CheckMee ด้านไหน สอบถามได้เลยนะคะ'
  assert.equal(replyIsGreetingOnly(production, ASKED_DAILY), true)
  assert.equal(replyIsGreetingOnly('สวัสดีค่ะ มีอะไรให้ช่วยไหมคะ สอบถามได้เลยค่ะ', ASKED_DAILY), true)
})

test('greetings to a greeting and real answers are left alone', () => {
  assert.equal(replyIsGreetingOnly('สวัสดีค่ะ ต้องการสอบถามเรื่องอะไรคะ', 'สวัสดีค่ะ'), false)
  assert.equal(replyIsGreetingOnly('สวัสดีค่ะ ต้องการสอบถามเรื่องอะไรคะ', 'hello'), false)
  const answer = 'พนักงานรายวันที่ไม่ได้มาทำงานในวันนักขัตฤกษ์ ระบบยังไม่จ่ายค่าจ้างให้อัตโนมัติค่ะ'
  assert.equal(replyIgnoresQuestion(answer, ASKED_DAILY), false)
  assert.equal(replyIgnoresQuestion('ราคา 590 บาทค่ะ สอบถามเพิ่มเติมได้เลยค่ะ', 'ยีนขาม้าราคาเท่าไหร่'), false)
  assert.equal(replyIgnoresQuestion('ทำได้ค่ะ ตั้งได้ที่เมนู OT แท็บตั้งค่า สอบถามเพิ่มได้เลยค่ะ', 'ตั้ง OT ได้ไหม'), false)
})

test('a first line that repeats the question is dropped when an answer follows', () => {
  const reply = 'ทำไมพนักงานไม่ได้เงินพิเศษวันหยุด 5 ธันวาคะ\n\nสลิปไม่มีเงินวันหยุดมักมาจาก 3 สาเหตุนี้นะคะ'
  assert.equal(stripEchoedQuestion(reply, ASKED_HOLIDAY), 'สลิปไม่มีเงินวันหยุดมักมาจาก 3 สาเหตุนี้นะคะ')
  // the same day, round 5: the month came back spelled out
  assert.equal(stripEchoedQuestion('ทำไมพนักงานไม่ได้เงินพิเศษวันหยุด 5 ธันวาคมคะ\n\nส่วนใหญ่เกิดจาก 3 สาเหตุ', ASKED_HOLIDAY), 'ส่วนใหญ่เกิดจาก 3 สาเหตุ')
  // a rephrased opening that leads into the answer stays
  const rephrased = 'ทำไมวันหยุด 5 ธันวาคมถึงไม่มีเงินพิเศษเพิ่มในสลิป ส่วนใหญ่มาจาก 3 สาเหตุหลักค่ะ\n1 วันนั้นยังไม่ได้เปิดใช้งาน'
  assert.equal(stripEchoedQuestion(rephrased, ASKED_HOLIDAY), rephrased)
  assert.equal(stripEchoedQuestion('ได้ค่ะ\nราคา 590 บาท', ASKED_HOLIDAY), 'ได้ค่ะ\nราคา 590 บาท')
  // nothing else to send: keep it, the Lite check decides what happens
  assert.equal(stripEchoedQuestion(ASKED_HOLIDAY, ASKED_HOLIDAY), ASKED_HOLIDAY)
})

// ── through the real planning loop (fixture shop, scripted models) ──

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2, provider: 'gemini' as const }
function scripted(steps: ModelStepResult[]): ModelCaller {
  let i = 0
  return async () => ({ ...steps[Math.min(i++, steps.length - 1)], usage })
}
const shop = shopById('fashion')
const shirt = shop.products[0]
const ask = (text: string): EvalCase => ({ id: 'ignored', category: 'price_stock', shopId: 'fashion', expectHandoff: false, turns: [{ role: 'user', text }] })
const lite = (caller: ModelCaller) => ({ liteModel: 'lite', liteCaller: caller, mainModel: 'main' })
const ANSWER = `${shirt.name} ราคา ${shirt.price} บาทค่ะ`

test('a Lite draft that repeats the question is redone on the main model', async () => {
  const question = `${shirt.name} ราคาเท่าไหร่`
  const turn = await runEvalTurn({ shop, evalCase: ask(question), modelCaller: scripted([{ text: ANSWER }]), lite: lite(scripted([{ text: question }])) })
  assert.deepEqual(turn.modelsUsed, ['lite', 'main'])
  assert.equal(turn.text, ANSWER)
})

test('a Lite draft that only greets is redone on the main model', async () => {
  const turn = await runEvalTurn({
    shop, evalCase: ask(`${shirt.name} ราคาเท่าไหร่`),
    modelCaller: scripted([{ text: ANSWER }]),
    lite: lite(scripted([{ text: 'สวัสดีค่ะ ต้องการสอบถามสินค้าด้านไหน สอบถามได้เลยนะคะ' }])),
  })
  assert.deepEqual(turn.modelsUsed, ['lite', 'main'])
  assert.equal(turn.text, ANSWER)
})

test('an answer that opens by repeating the question reaches the customer without that line', async () => {
  const question = `${shirt.name} ราคาเท่าไหร่`
  const turn = await runEvalTurn({ shop, evalCase: ask(question), modelCaller: scripted([{ text: 'main should not run' }]), lite: lite(scripted([{ text: `${question}คะ\n\n${ANSWER}` }])) })
  assert.deepEqual(turn.modelsUsed, ['lite'])
  assert.equal(turn.text, ANSWER)
})

test('direct answers get the same Lite check as answers after a tool call', () => {
  // 5 Dec 2026: startSalesAgentPlanning and processSalesAgentChat finalized a direct answer
  // without liteDraftNeedsMainModel, so the check only ever ran after a tool call.
  const engine = readFileSync(new URL('../src/lib/ai/salesAgentEngine.ts', import.meta.url), 'utf8')
  const body = (name: string) => engine.slice(engine.indexOf(`export async function ${name}(`)).split(/\r?\n\}\r?\n/)[0]
  for (const name of ['startSalesAgentPlanning', 'continueSalesAgentPlanning', 'processSalesAgentChat']) {
    assert.match(body(name), /finishPlanning\(state, /, name)
    assert.doesNotMatch(body(name), /finalizeAgentResult\(/, name)
  }
})
