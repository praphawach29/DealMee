// Standalone integration suite: in-memory Postgres, no URLs or credentials.
// From the repo root (no changes to package.json, lockfile, or node_modules):
//   d=$(mktemp -d) && npm install --prefix "$d" --ignore-scripts @electric-sql/pglite@0.6.3
//   NODE_PATH="$d/node_modules" node --test tests/sql/helpdesk.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
const { PGlite } = createRequire(import.meta.url)('@electric-sql/pglite')
const migration = new URL('../../supabase/migrations/20261210000000_helpdesk_tickets.sql', import.meta.url)

// Mirror the relevant types and a permissive Supabase default grant configuration.
// Use SET ROLE so tests execute with actual PostgreSQL ACL and RLS enforcement.
const fixture = `
 create role anon; create role authenticated; create role service_role bypassrls;
 alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
 alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
 create schema auth; grant usage on schema auth to anon, authenticated, service_role;
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 create table shops(id uuid primary key);
 create table users(id uuid primary key, workspace_id uuid references shops);
 create table conversations(id uuid primary key,shop_id uuid references shops,status text default 'ai',ai_mode varchar(20) not null default 'auto', paused_until timestamptz);
`
const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const [shop, otherShop, user, otherUser, conv, otherConv] = [1,2,3,4,5,6].map(id)
test('helpdesk migration on temporary PostgreSQL', async t => {
 const db = new PGlite()
 t.after(() => db.close())
 const sql = async (s, p=[]) => (await db.query(s,p)).rows
 await db.exec(fixture)
 await sql('insert into shops values ($1),($2)',[shop,otherShop])
 await sql('insert into users values ($1,$2),($3,$4)',[user,shop,otherUser,otherShop])
 await sql('insert into conversations(id,shop_id) values ($1,$2),($3,$4)',[conv,shop,otherConv,otherShop])
 const role = async (r, sub='') => {
   await db.exec(`reset role; set role ${r}`)
   await sql("select set_config('request.jwt.claim.sub',$1,false)",[sub])
 }
 const open = (s=shop,c=conv,priority='urgent',tags=['refund']) => sql('select * from helpdesk_open($1,$2,$3,$4,$5)',[s,c,'summary',priority,tags])
 const action = (a,s=shop,c=conv) => sql('select * from helpdesk_action($1,$2,$3)',[s,c,a])
 const pause = async () => (await sql('select status,ai_mode,paused_until::text as until from conversations where id=$1',[conv]))[0]
 await db.exec(await readFile(migration,'utf8'))
 await t.test('open, pause, and preserve an active ticket on retry', async () => {
   await role('service_role')
   const [ticket] = await open()
   assert.equal(ticket.status,'open'); assert.equal(ticket.read_at,null)
   assert.deepEqual(await pause(), {status:'human',ai_mode:'manual',until:'9999-12-31 00:00:00+00'})
   const [retry] = await open(shop,conv,'normal',['delivery'])
   assert.equal(retry.id,ticket.id); assert.deepEqual(retry.opened_at,ticket.opened_at)
   assert.equal(retry.priority,'urgent'); assert.deepEqual([...retry.tags].sort(),['delivery','refund'])
 })
 const sla = () => sql('select * from helpdesk_claim_sla()')
 const denied = {code:'42501'}
 await t.test('RPC and table ACLs; merchants can only see their shop', async () => {
   await role('anon')
   for (const f of [open, sla, () => action('read'), () => sql('select * from helpdesk_tickets')]) await assert.rejects(f,denied)
   await role('authenticated',otherUser)
   assert.deepEqual(await sql('select * from helpdesk_tickets'),[])
   await assert.rejects(() => action('close'),denied)
   await assert.rejects(() => action('close',otherShop,conv),{code:'P0002'})
   await role('authenticated',user)
   assert.equal((await sql('select * from helpdesk_tickets')).length,1)
   for (const f of [open,sla,() => sql("update helpdesk_tickets set status='in_progress'"),() => sql('delete from helpdesk_tickets'),() => sql('truncate helpdesk_tickets')]) await assert.rejects(f,denied)
   await assert.rejects(() => action('bogus'),{code:'22023'})
   await role('service_role')
   await assert.rejects(() => action('read'),denied)
   await assert.rejects(() => open(shop,otherConv),{code:'P0002'})
 })
 await t.test('constraints and failed opens leave the conversation unchanged', async () => {
   await role('service_role')
   await assert.rejects(() => open(otherShop,otherConv,'high'),{code:'23514'})
   assert.deepEqual(await sql('select status,ai_mode,paused_until from conversations where id=$1',[otherConv]),[{status:'ai',ai_mode:'auto',paused_until:null}])
   await db.exec('reset role')
   const insert = (s,c) => sql("insert into helpdesk_tickets(shop_id,conversation_id,priority,summary) values ($1,$2,'normal','case')",[s,c])
   await assert.rejects(() => insert(shop,conv),{code:'23505'})
   await assert.rejects(() => insert(shop,otherConv),{code:'23503'})
 })
 await t.test('legacy pause writes cannot resume or shorten an active ticket pause', async () => {
   await role('service_role')
   for (const set of ["status='ai',ai_mode='auto',paused_until=null", "paused_until=now()+interval '1 hour'"]) {
     await assert.rejects(() => sql(`update conversations set ${set} where id=$1`,[conv]),{code:'23514'})
   }
   assert.equal((await pause()).status,'human')
 })
 await t.test('read and claim survive repeat opens; close resumes and permits a fresh ticket', async () => {
   await role('authenticated',user)
   const [read] = await action('read'); assert.ok(read.read_at); assert.equal(read.status,'open')
   const [claimed] = await action('claim'); assert.equal(claimed.status,'in_progress'); assert.equal(claimed.assignee_id,user); assert.deepEqual(claimed.read_at,read.read_at)
   await role('service_role')
   const [again] = await open(); assert.equal(again.id,claimed.id); assert.equal(again.assignee_id,user); assert.deepEqual(again.read_at,read.read_at)
   await role('authenticated',user)
   const [closed] = await action('close'); assert.ok(closed.closed_at); assert.equal(closed.status,'closed')
   assert.deepEqual(await pause(),{status:'ai',ai_mode:'auto',until:null})
   await assert.rejects(() => action('close'),{code:'P0002'})
   await role('service_role')
   const [next] = await open(); assert.notEqual(next.id,closed.id); assert.equal(next.read_at,null); assert.equal(next.assignee_id,null)
 })
 await t.test('SLA age and lease boundaries, eligibility filters, completion and release', async () => {
   // All statements see the same now(), so exact 15- and 5-minute cutoffs are deterministic.
   await db.exec('reset role; begin')
   try {
     const candidates = await sql(`with c as (
       insert into conversations(id,shop_id) select gen_random_uuid(),$1 from generate_series(1,9) returning id
     ), numbered as (select id,row_number() over () as n from c)
     insert into helpdesk_tickets(shop_id,conversation_id,summary,opened_at,priority,status,read_at,closed_at,sla_alerted_at,sla_claimed_at)
     select $1,id,n::text,now()-interval '15 minutes'+case n when 3 then interval '1 microsecond' else interval '0' end,
       case n when 4 then 'normal' else 'urgent' end,
       case n when 5 then 'closed' when 9 then 'in_progress' else 'open' end,
       case when n=6 then now() end, case when n=5 then now() end, case when n=7 then now() end,
       case n when 2 then now()-interval '5 minutes' when 8 then now()-interval '5 minutes'+interval '1 microsecond' end
     from numbered returning id,summary`,[shop])
     const cid = n => candidates.find(r => r.summary === String(n)).id
     await role('service_role')
     const batch = await sla(); assert.deepEqual(batch.map(r => r.id).sort(),[cid(1),cid(2),cid(9)].sort())
     assert.ok(batch.every(r => r.sla_claimed_at)); assert.deepEqual(await sla(),[])
     await sql('update helpdesk_tickets set sla_alerted_at=now(),sla_claimed_at=null where id=$1',[cid(1)])
     await sql('update helpdesk_tickets set sla_claimed_at=null where id=$1',[cid(2)])
     assert.deepEqual((await sla()).map(r => r.id),[cid(2)])
   } finally { await db.exec('rollback') }
 })
})
