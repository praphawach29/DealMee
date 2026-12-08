import assert from 'node:assert/strict'
import test from 'node:test'
import { FINISH_CHECK_MARKER } from '../src/lib/ai/finishCheck.ts'
import type { ModelCaller, ModelStepResult } from '../src/lib/ai/salesAgentEngine.ts'
import type { EvalCase } from './eval/fixtures/cases.ts'
import { shopById } from './eval/fixtures/shops.ts'
import { runEvalTurn } from './eval/runTurn.ts'

// The finish check through the real planning loop, with scripted models: the reply
// model and the judge are told apart by the judge's marker.

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2, provider: 'gemini' as const }
const shop = shopById('fashion')
const ask = (text: string): EvalCase => ({ id: 'finish', category: 'price_stock', shopId: 'fashion', expectHandoff: false, turns: [{ role: 'user', text }] })

interface Script {
  reply: (ModelStepResult | null)[]
  judge: string[]
}

function scripted(script: Script) {
  const log = { replyCalls: 0, judgeCalls: 0, judgePrompts: [] as string[], toolNamesAfterJudge: [] as string[][] }
  const caller: ModelCaller = async (step) => {
    if (step.systemInstruction.startsWith(FINISH_CHECK_MARKER)) {
      log.judgePrompts.push(step.systemInstruction)
      const text = script.judge[Math.min(log.judgeCalls++, script.judge.length - 1)]
      return { text, usage }
    }
    if (log.judgeCalls > 0) log.toolNamesAfterJudge.push(step.toolNames)
    const next = script.reply[Math.min(log.replyCalls++, script.reply.length - 1)]
    return next ? { ...next, usage } : null
  }
  return { caller, log }
}

const searchFor = (keyword: string, id: string): ModelStepResult => ({ text: '', toolCall: { id, name: 'search_products', args: { keyword } } })
const NOT_FOUND = 'ขออภัยค่ะ ร้านไม่มีกางเกงยีนส์ขาม้านะคะ'
const SHORTS = 'ร้านไม่มียีนส์ขาม้าค่ะ แต่มีกางเกงขาสั้นลินินค่ะ'
const CONTINUE = JSON.stringify({ verdict: 'continue', missing: ['ค้นด้วยคำว่า กางเกง'], checklist: { goal: 'หากางเกง', done: [], todo: ['เลือกสินค้า'] } })
const DONE = JSON.stringify({ verdict: 'done', missing: [], checklist: { goal: 'หากางเกง', done: [], todo: [] } })

test('with the check off, the judge is never called', async () => {
  const { caller, log } = scripted({ reply: [searchFor('ยีนส์ขาม้า', 's1'), { text: NOT_FOUND }], judge: [CONTINUE] })
  const turn = await runEvalTurn({ shop, evalCase: ask('มีกางเกงยีนส์ขาม้าไหม'), modelCaller: caller })
  assert.equal(log.judgeCalls, 0)
  assert.equal(turn.text, NOT_FOUND)
})

test('a reply the judge calls done goes out as written', async () => {
  const { caller, log } = scripted({ reply: [searchFor('ยีนส์ขาม้า', 's1'), { text: NOT_FOUND }], judge: [DONE] })
  const turn = await runEvalTurn({ shop, evalCase: ask('มีกางเกงยีนส์ขาม้าไหม'), modelCaller: caller, finishCheck: true })
  assert.equal(log.judgeCalls, 1)
  assert.equal(turn.text, NOT_FOUND)
  assert.ok(log.judgePrompts[0].includes(NOT_FOUND), 'the judge sees the draft')
  assert.ok(log.judgePrompts[0].includes('search_products'), 'the judge sees the tool steps')
})

test('one failed search the judge calls unfinished gets one more read-only pass and a rewritten reply', async () => {
  const { caller, log } = scripted({
    reply: [searchFor('ยีนส์ขาม้า', 's1'), { text: NOT_FOUND }, searchFor('กางเกง', 's2'), { text: SHORTS }],
    judge: [CONTINUE],
  })
  const turn = await runEvalTurn({ shop, evalCase: ask('มีกางเกงยีนส์ขาม้าไหม'), modelCaller: caller, finishCheck: true })
  assert.equal(log.judgeCalls, 1, 'the check runs once, never on its own rewrite')
  assert.equal(turn.text, SHORTS)
  assert.deepEqual(turn.toolCalls.map((call) => call.args.keyword), ['ยีนส์ขาม้า', 'กางเกง'])
  for (const names of log.toolNamesAfterJudge) {
    assert.ok(!names.includes('take_order') && !names.includes('send_payment_qr') && !names.includes('request_human_agent'), names.join(','))
  }
  assert.ok(log.toolNamesAfterJudge[0].includes('search_products'))
})

test('when the extra pass fails, the draft is sent and the chat is not handed off', async () => {
  const { caller } = scripted({ reply: [searchFor('ยีนส์ขาม้า', 's1'), { text: NOT_FOUND }, null], judge: [CONTINUE] })
  const turn = await runEvalTurn({ shop, evalCase: ask('มีกางเกงยีนส์ขาม้าไหม'), modelCaller: caller, finishCheck: true })
  assert.equal(turn.text, NOT_FOUND)
  assert.ok(!turn.toolCalls.some((call) => call.name === 'request_human_agent'))
})

test('a cut-off extra pass also falls back to the draft', async () => {
  const { caller } = scripted({ reply: [searchFor('ยีนส์ขาม้า', 's1'), { text: NOT_FOUND }, { text: 'ร้านมี', truncated: true }], judge: [CONTINUE] })
  const turn = await runEvalTurn({ shop, evalCase: ask('มีกางเกงยีนส์ขาม้าไหม'), modelCaller: caller, finishCheck: true })
  assert.equal(turn.text, NOT_FOUND)
})

test('after an order was taken, continue does not start another pass', async () => {
  const product = shop.products[0]
  const ORDERED = `สร้างออเดอร์ ${product.name} ให้แล้วค่ะ`
  const { caller, log } = scripted({
    reply: [
      { text: '', toolCall: { id: 'o1', name: 'take_order', args: { name: 'ทดสอบ', phone: '0812345678', items: [{ product: product.name, qty: 1 }], address: 'กรุงเทพ', payment_method: 'โอนเงิน', total_price: product.price } } },
      { text: ORDERED },
      { text: 'ไม่ควรถูกเรียก' },
    ],
    judge: [CONTINUE],
  })
  const turn = await runEvalTurn({ shop, evalCase: ask(`สั่ง ${product.name} 1 ตัว`), modelCaller: caller, finishCheck: true })
  assert.equal(log.judgeCalls, 1, 'the checklist is still updated')
  assert.equal(log.replyCalls, 2)
  assert.ok(turn.text.includes(product.name))
  assert.equal(turn.toolCalls.filter((call) => call.name === 'take_order').length, 1)
})

test('an unreadable judge answer leaves the draft alone', async () => {
  const { caller, log } = scripted({ reply: [searchFor('ยีนส์ขาม้า', 's1'), { text: NOT_FOUND }], judge: ['ไม่แน่ใจ'] })
  const turn = await runEvalTurn({ shop, evalCase: ask('มีกางเกงยีนส์ขาม้าไหม'), modelCaller: caller, finishCheck: true })
  assert.equal(log.judgeCalls, 1)
  assert.equal(turn.text, NOT_FOUND)
})

test('a greeting on the first message is not checked at all', async () => {
  const { caller, log } = scripted({ reply: [{ text: 'สวัสดีค่ะ ยินดีต้อนรับค่ะ' }], judge: [CONTINUE] })
  const turn = await runEvalTurn({ shop, evalCase: ask('สวัสดีค่ะ'), modelCaller: caller, finishCheck: true })
  assert.equal(log.judgeCalls, 0)
  assert.equal(turn.text, 'สวัสดีค่ะ ยินดีต้อนรับค่ะ')
})

test('a later message answered without any lookup is still checked, so the checklist starts', async () => {
  const askAgain: EvalCase = {
    id: 'finish-later', category: 'ordering', shopId: 'fashion', expectHandoff: false,
    turns: [
      { role: 'user', text: 'สนใจเสื้อยืดโอเวอร์ไซส์สีดำค่ะ' },
      { role: 'assistant', text: 'มีสีดำพร้อมส่งค่ะ' },
      { role: 'user', text: 'เอา 2 ตัวค่ะ' },
    ],
  }
  const ASK = JSON.stringify({ verdict: 'ask_customer', missing: [], checklist: { goal: 'สั่งเสื้อ', done: ['เลือกสินค้าแล้ว'], todo: ['ยังไม่ได้ที่อยู่'] } })
  const { caller, log } = scripted({ reply: [{ text: 'รบกวนแจ้งชื่อ เบอร์ และที่อยู่ค่ะ' }], judge: [ASK] })
  const turn = await runEvalTurn({ shop, evalCase: askAgain, modelCaller: caller, finishCheck: true })
  assert.equal(log.judgeCalls, 1)
  assert.equal(turn.text, 'รบกวนแจ้งชื่อ เบอร์ และที่อยู่ค่ะ')
})

test('the judge is told what each search was asked, so it cannot ask for the same words again', async () => {
  const { caller, log } = scripted({ reply: [searchFor('ยีนส์ขาม้า', 's1'), { text: NOT_FOUND }], judge: [DONE] })
  await runEvalTurn({ shop, evalCase: ask('มีกางเกงยีนส์ขาม้าไหม'), modelCaller: caller, finishCheck: true })
  assert.ok(log.judgePrompts[0].includes('ยีนส์ขาม้า'), 'the search words reach the judge')
  assert.ok(log.judgePrompts[0].includes('args'))
})
