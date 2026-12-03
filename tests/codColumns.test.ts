import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

// 3 Dec 2026: JackShop had cod_enabled=true but payment_cod=false, Bliss Aurae the reverse.
// Only cod_enabled/cod_fee_amount are read (codPolicy.ts) and written (settings form);
// the legacy payment_cod/payment_cod_fee columns must go so they cannot disagree again.
const dir = new URL('../supabase/migrations/', import.meta.url)
const migrations = readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => readFileSync(new URL(f, dir), 'utf8'))

function sourceFiles(path: URL): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), path)
    if (entry.isDirectory()) return sourceFiles(child)
    return /\.(ts|tsx)$/.test(entry.name) ? [readFileSync(child, 'utf8')] : []
  })
}

test('a migration drops the legacy COD columns', () => {
  const drop = migrations.find((sql) => /DROP COLUMN IF EXISTS payment_cod\b/i.test(sql))
  assert.ok(drop, 'no migration drops shops.payment_cod')
  assert.match(drop, /DROP COLUMN IF EXISTS payment_cod_fee\b/i)
})

test('no app code reads or writes the legacy COD columns', () => {
  for (const file of sourceFiles(new URL('../src/', import.meta.url))) assert.doesNotMatch(file, /payment_cod/)
})
