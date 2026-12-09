import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSlipWithGeminiVision } from '../src/lib/slip/visionSlip.ts'
import { checkSlipReceiver } from '../src/lib/slip/verifySlip.ts'

test('visionSlip returns null or isSlip false on invalid image data without throwing', async () => {
  const result = await parseSlipWithGeminiVision({
    imageBase64: 'invalid_base64_string',
  })
  // Should handle gracefully
  assert.ok(result === null || result.isSlip === false)
})

test('checkSlipReceiver matches account number parsed by vision', () => {
  const verifyResult = {
    success: true,
    provider: 'gemini_vision',
    amount: 590,
    receiverAccount: 'xxx-123456-7',
    receiverName: 'นายสมชาย',
  }

  const shopAccounts = ['123-123456-7', '0812345678']
  const outcome = checkSlipReceiver(verifyResult, shopAccounts)
  assert.equal(outcome, 'match')
})

test('checkSlipReceiver flags mismatch when destination account is different', () => {
  const verifyResult = {
    success: true,
    provider: 'gemini_vision',
    amount: 590,
    receiverAccount: 'xxx-999999-9',
    receiverName: 'นายมิจฉาชีพ',
  }

  const shopAccounts = ['123-123456-7']
  const outcome = checkSlipReceiver(verifyResult, shopAccounts)
  assert.equal(outcome, 'mismatch')
})
