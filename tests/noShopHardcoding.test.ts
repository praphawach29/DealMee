import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

// 3 Dec 2026 audit: every shop's prompt and screens carried one real shop's wording
// (CheckMee's trial policy and HR examples, a "ลูกค้า CheckMee" placeholder) and a
// real-looking name and mobile number as a booking example.

function files(dir: URL, keep: (name: string) => boolean): { path: string; text: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir)
    if (entry.isDirectory()) return files(child, keep)
    return keep(entry.name) ? [{ path: child.pathname, text: readFileSync(child, 'utf8') }] : []
  })
}

/** Code and strings only: comments may say where a rule came from. */
const BLOCK_COMMENT = new RegExp(String.raw`/\*[\s\S]*?\*/`, 'g')
const LINE_COMMENT = new RegExp(String.raw`(^|[^:\\])//.*$`, 'gm')
function withoutComments(text: string): string {
  return text.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, '$1')
}

const src = files(new URL('../src/', import.meta.url), (name) => /\.(ts|tsx)$/.test(name))
  .filter(({ path }) => !path.includes('/src/lib/demo/'))

test('no real shop is named outside comments', () => {
  for (const { path, text } of src) {
    assert.ok(!/checkmee|jackshop|bliss\s*aurae/i.test(withoutComments(text)), path)
  }
})

test('AI prompts carry no full mobile number', () => {
  for (const { path, text } of src.filter(({ path }) => path.includes('/src/lib/ai/'))) {
    assert.ok(!/(?<!\d)0[689]\d-?\d{3}-?\d{4}(?!\d)/.test(withoutComments(text)), path)
  }
})
