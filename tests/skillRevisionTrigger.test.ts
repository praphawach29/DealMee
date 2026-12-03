import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

// 3 Dec 2026: production's shop_skill_revisions came from the P0 migration (no change_reason,
// no changed_by). The phase-5 trigger wrote change_reason, so every shop_skills UPDATE that
// changed instruction/version failed, including activating or editing a skill from the dashboard.
const dir = new URL('../supabase/migrations/', import.meta.url)
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
const read = (f: string) => readFileSync(new URL(f, dir), 'utf8')

const tableFile = files.find((f) => /CREATE TABLE IF NOT EXISTS public\.shop_skill_revisions/.test(read(f)))!
const tableSql = read(tableFile).match(/CREATE TABLE IF NOT EXISTS public\.shop_skill_revisions \(([\s\S]*?)\n\);/)![1]
const columns = new Set([...tableSql.matchAll(/(?:^|[\s,(])([a-z_]+)\s+(?:UUID|TEXT|JSONB|NUMERIC|TIMESTAMPTZ|TEXT\[\])/g)].map((m) => m[1]))

const fnFile = [...files].reverse().find((f) => /FUNCTION public\.create_skill_revision\(\)/.test(read(f)))!
const fnSql = read(fnFile).slice(read(fnFile).lastIndexOf('CREATE OR REPLACE FUNCTION public.create_skill_revision()'))
const insertCols = fnSql.match(/INSERT INTO public\.shop_skill_revisions \(([^)]*)\)/)![1].split(',').map((c) => c.trim())

test('the first shop_skill_revisions table is the one production has', () => {
  assert.match(tableFile, /shop_skills_p0/)
  assert.ok(!columns.has('change_reason'))
})

test('the revision trigger only writes columns the table has', () => {
  for (const col of insertCols) assert.ok(columns.has(col), `trigger writes missing column ${col}`)
})

test('a revision that already exists does not block the skill update', () => {
  assert.match(fnSql, /ON CONFLICT \(skill_id, version\) DO NOTHING/)
})
