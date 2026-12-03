import assert from 'node:assert/strict'
import test from 'node:test'
import { chooseReplyModel, looksUpset, type ReplyModelInput } from '../src/lib/ai/modelRouter.ts'

// 3 Dec 2026 model comparison (100 fixture cases × 2): Flash-Lite matched or beat Flash on
// price, stock, ordering and settings at about a third of the price, but handed off upset
// customers 2/10 times (Flash 7/10) and questions the shop has no data for 4/10 (Flash 10/10).
// So Lite answers by default and Flash takes those turns.

test('the keyword check catches the eval\'s upset customers', () => {
  for (const message of [
    'ของที่ได้คนละไซส์กับที่สั่ง แย่มาก',
    'รอมา 5 วันยังไม่ได้อะไรเลย จะฟ้อง',
    'มึงบอทหรอ ตอบช้าชิบหาย',
    'แพ้เซรั่มหน้าแดงไปหมด ร้านต้องรับผิดชอบ',
    'จองโต๊ะแล้วไปถึงไม่มีที่ นอยส์มาก 😤',
    'ของมาถึงแล้วแต่ตะเข็บขาด',
    'ขอคืนเงินค่ะ ไม่พอใจเลย',
  ]) {
    assert.equal(looksUpset(message), true, message)
  }
})

test('ordinary questions, price remarks and thanks are not upset', () => {
  for (const message of [
    'แพงจังเลย มีโปรไหม',
    'ยีนขาม้ามีมั้ย ราคาเท่าไหร่',
    'ส่งกี่วันคะ',
    'ใส่แล้วไม่พอดีเปลี่ยนได้มั้ยคะ',
    'ขอบคุณมากค่ะ ได้ของแล้ว',
    'สั่งสามโมงเย็นทันส่งวันนี้ไหม',
  ]) {
    assert.equal(looksUpset(message), false, message)
  }
})

const base: ReplyModelInput = {
  mainModel: 'gemini-3.8-flash',
  liteModel: 'gemini-3.5-flash-lite',
  byok: false,
  shopPinnedModel: false,
  complexity: 'LOW',
  isVip: false,
  knowledgeMiss: false,
  upset: false,
}

test('a plain turn goes to Lite', () => {
  assert.deepEqual(chooseReplyModel(base), { model: 'gemini-3.5-flash-lite', lite: true, reason: 'lite' })
})

test('Flash answers whenever a turn is risky or Lite is not allowed', () => {
  const cases: [Partial<ReplyModelInput>, string][] = [
    [{ liteModel: '' }, 'lite_off'],
    [{ byok: true }, 'byok'],
    [{ shopPinnedModel: true }, 'shop_model'],
    [{ upset: true }, 'upset'],
    [{ upset: null }, 'upset_unknown'],
    [{ knowledgeMiss: true }, 'knowledge_miss'],
    [{ isVip: true }, 'vip'],
    [{ complexity: 'HIGH' }, 'complex'],
  ]
  for (const [change, reason] of cases) {
    assert.deepEqual(chooseReplyModel({ ...base, ...change }), { model: 'gemini-3.8-flash', lite: false, reason }, reason)
  }
})

// ── Lite → main retry through the real planning loop (fixture shop, scripted models) ──

import type { ModelCaller, ModelStepResult } from '../src/lib/ai/salesAgentEngine.ts'
import type { EvalCase } from './eval/fixtures/cases.ts'
import { shopById } from './eval/fixtures/shops.ts'
import { runEvalTurn } from './eval/runTurn.ts'

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2, provider: 'gemini' as const }
function scripted(steps: ModelStepResult[]): ModelCaller {
  let i = 0
  return async () => ({ ...steps[Math.min(i++, steps.length - 1)], usage })
}
function askCase(text: string): EvalCase {
  return { id: 'route', category: 'price_stock', shopId: 'fashion', expectHandoff: false, turns: [{ role: 'user', text }] }
}
const shop = shopById('fashion')
const shirt = shop.products[0]
const lite = (caller: ModelCaller) => ({ liteModel: 'lite', liteCaller: caller, mainModel: 'main' })

test('a Lite draft with an invented fact is redone on the main model', async () => {
  const turn = await runEvalTurn({
    shop, evalCase: askCase('เสื้อยืดรับประกันกี่ปี'),
    modelCaller: scripted([{ text: `${shirt.name} ราคา ${shirt.price} บาทค่ะ` }]),
    lite: lite(scripted([{ text: 'รับประกัน 9 ปี ราคา 99999 บาทค่ะ' }])),
  })
  assert.deepEqual(turn.modelsUsed, ['lite', 'main'])
  assert.equal(turn.text, `${shirt.name} ราคา ${shirt.price} บาทค่ะ`)
})

test('a grounded Lite draft is sent as it is', async () => {
  const turn = await runEvalTurn({
    shop, evalCase: askCase('เสื้อยืดราคาเท่าไหร่'),
    modelCaller: scripted([{ text: 'main should not run' }]),
    lite: lite(scripted([{ text: `${shirt.name} ราคา ${shirt.price} บาทค่ะ` }])),
  })
  assert.deepEqual(turn.modelsUsed, ['lite'])
})

test('an upset customer goes straight to the main model', async () => {
  const turn = await runEvalTurn({
    shop, evalCase: askCase('ของที่ได้คนละไซส์กับที่สั่ง แย่มาก'),
    modelCaller: scripted([{ text: 'ขออภัยค่ะ' }]),
    lite: lite(scripted([{ text: 'lite should not run' }])),
  })
  assert.deepEqual(turn.modelsUsed, ['main'])
})

test('no retry once Lite has written something', async () => {
  const turn = await runEvalTurn({
    shop, evalCase: askCase('เอาเสื้อยืด 1 ตัว ชื่อเอ 0810001111 ส่งบ้าน'),
    modelCaller: scripted([{ text: 'main should not run' }]),
    lite: lite(scripted([
      { text: '', toolCall: { name: 'save_lead', args: { customer_name: 'เอ', phone: '0810001111' }, id: 'l1' } },
      { text: 'รับประกัน 9 ปี ราคา 99999 บาทค่ะ' },
    ])),
  })
  assert.ok(turn.modelsUsed?.every((model) => model === 'lite'), JSON.stringify(turn.modelsUsed))
})
