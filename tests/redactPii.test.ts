import test from 'node:test'
import assert from 'node:assert/strict'
import { redactPii } from '../src/lib/ai/redactPii.ts'

test('a document number is masked whole by default', () => {
  assert.equal(redactPii('ORD-2026-0412 ค่ะ'), '[เลขที่เอกสาร] ค่ะ')
})

test('a replay can keep the order number but still masks personal data', () => {
  const out = redactPii('ORD-2026-0412 โทร 0812345678', { keepDocumentNumbers: true })
  assert.equal(out, 'ORD-2026-0412 โทร [เบอร์โทร]')
})
