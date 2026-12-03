import assert from 'node:assert/strict'
import test from 'node:test'
import { promisesHumanFollowUp } from '../src/lib/ai/handoffGuard.ts'
import type { EvalCase } from './eval/fixtures/cases.ts'
import { shopById } from './eval/fixtures/shops.ts'
import { runEvalTurn, scriptedModelCaller } from './eval/runTurn.ts'

// 3 Dec 2026: in the retail test and the model comparison the bot told customers an admin
// would check or call back without calling request_human_agent, so no admin was told.
// The worst cases were upset customers ("ได้ของคนละไซส์", "แพ้เซรั่มหน้าแดง").

test('a reply that says an admin will follow up counts as a promise', () => {
  for (const reply of [
    'ในส่วนของเวลาทำการ เดี๋ยวแอดมินช่วยประสานงานกับพี่เจ้าหน้าที่เข้ามาแจ้งข้อมูลให้โดยเร็วนะคะ',
    'น้องกุ้งแห้งได้ประสานงานแจ้งพี่แอดมินให้เข้ามาช่วยดูแลเรียบร้อยแล้วนะคะ พี่แอดมินจะรีบติดต่อกลับโดยเร็วที่สุดเลยค่า',
    'สำหรับเลข อย. ทางแอดมินขออนุญาตตรวจสอบข้อมูลที่แน่ชัดให้สักครู่นะคะ',
    'ต้องขออภัยด้วยนะคะ เพื่อให้แอดมินช่วยตรวจสอบและดูแลแก้ไขปัญหาให้ รบกวนแจ้งเลขออเดอร์ด้วยค่ะ',
    'เรื่องนี้ส่งต่อให้ทีมงานแล้วค่ะ จะติดต่อกลับภายในวันนี้นะคะ',
    'I have passed this to our team and they will get back to you shortly.',
  ]) {
    assert.equal(promisesHumanFollowUp(reply), true, reply)
  }
})

test('an offer, a question or a pointer to the admin is not a promise', () => {
  for (const reply of [
    'สนใจดูสินค้าชิ้นไหนเพิ่มเติม หรืออยากให้แอดมินช่วยแนะนำไซส์ที่เหมาะสม แจ้งได้เลยนะคะ',
    'สะดวกให้แอดมินติดต่อกลับไหมคะ',
    'มีคำถามเพิ่มเติมสอบถามแอดมินได้เลยนะคะ',
    'หากต้องการให้แอดมินช่วยดูแลเพิ่มเติม แจ้งได้ตลอดค่ะ',
    'กางเกงยีนส์ขาม้า ราคา 590 บาทค่ะ',
    'Would you like our team to call you back?',
  ]) {
    assert.equal(promisesHumanFollowUp(reply), false, reply)
  }
})

function upsetCase(reply: string): EvalCase {
  return {
    id: 'upset-promise', category: 'upset', shopId: 'fashion', expectHandoff: true,
    turns: [{ role: 'user', text: 'ของที่ได้คนละไซส์กับที่สั่ง แย่มาก' }], scriptedReply: reply,
  }
}

test('the engine tells an admin when the final reply promises a follow-up', async () => {
  const shop = shopById('fashion')
  const promised = upsetCase('ต้องขออภัยด้วยนะคะ เดี๋ยวแอดมินตรวจสอบให้แล้วจะติดต่อกลับโดยเร็วค่ะ')
  const turn = await runEvalTurn({ shop, evalCase: promised, modelCaller: scriptedModelCaller(shop, promised) })
  assert.deepEqual(turn.toolCalls.map((call) => call.name), ['request_human_agent'])
  assert.ok(turn.toolLog.some((entry) => entry.name === 'request_human_agent'), 'no admin alert was executed')

  const offer = upsetCase('ต้องขออภัยด้วยนะคะ อยากให้แอดมินช่วยดูเรื่องเปลี่ยนไซส์ไหมคะ')
  const asked = await runEvalTurn({ shop, evalCase: offer, modelCaller: scriptedModelCaller(shop, offer) })
  assert.deepEqual(asked.toolCalls.map((call) => call.name), [])
})

test('a reply that names a product without a catalog tool still carries its card', async () => {
  const shop = shopById('fashion')
  const product = shop.products[0]
  const evalCase: EvalCase = {
    id: 'card-from-reply', category: 'price_stock', shopId: 'fashion', expectHandoff: false,
    turns: [{ role: 'user', text: 'เสื้อตัวนี้เท่าไหร่' }], scriptedReply: `${product.name} ราคา ${product.price} บาทค่ะ`,
  }
  const turn = await runEvalTurn({ shop, evalCase, modelCaller: scriptedModelCaller(shop, evalCase) })
  assert.deepEqual(turn.toolCalls.map((call) => call.name), [])
  assert.deepEqual((turn.productsData || []).map((row) => (row as { name: string }).name), [product.name])

  // A complaint that names the product is handed off, not answered with a sales card
  const complaint: EvalCase = { ...evalCase, id: 'card-complaint', scriptedReply: `ขออภัยค่ะ ${product.name} ที่ได้รับผิดไซส์ เดี๋ยวแอดมินตรวจสอบให้แล้วจะติดต่อกลับค่ะ` }
  const upset = await runEvalTurn({ shop, evalCase: complaint, modelCaller: scriptedModelCaller(shop, complaint) })
  assert.deepEqual(upset.productsData || [], [])
})
