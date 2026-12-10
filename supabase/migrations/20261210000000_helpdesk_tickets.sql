-- Helpdesk Phase 2. Open/action return one ticket; claim_sla returns a set.
-- A finite UTC sentinel works with both Postgres and the JS Date-based pause check.
begin;

-- A composite FK prevents even service-side writes from mixing tenants.
create unique index conversations_helpdesk_id_shop on public.conversations(id, shop_id);
create table public.helpdesk_tickets (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references public.shops(id) on delete cascade,
  conversation_id uuid not null,
  status text not null default 'open' check (status in ('open','in_progress','closed')),
  priority text not null check (priority in ('urgent','normal')),
  tags text[] not null default '{}',
  summary text not null,
  opened_at timestamptz not null default now(),
  read_at timestamptz,
  assignee_id uuid references public.users(id) on delete set null,
  closed_at timestamptz,
  sla_alerted_at timestamptz,
  sla_claimed_at timestamptz,
  foreign key (conversation_id, shop_id) references public.conversations(id, shop_id) on delete cascade,
  check ((status = 'closed') = (closed_at is not null))
);
create unique index helpdesk_one_active on public.helpdesk_tickets(conversation_id) where status <> 'closed';
create index helpdesk_shop_queue on public.helpdesk_tickets(shop_id, opened_at desc);
create index helpdesk_sla_queue on public.helpdesk_tickets(opened_at)
  where priority = 'urgent' and status <> 'closed' and read_at is null and sla_alerted_at is null;

alter table public.helpdesk_tickets enable row level security;
create policy helpdesk_read_own_shop on public.helpdesk_tickets for select to authenticated
  using (shop_id in (select workspace_id from public.users where id = (select auth.uid())));
revoke all on public.helpdesk_tickets from public, anon, authenticated, service_role;
grant select on public.helpdesk_tickets to authenticated, service_role;
grant update (sla_claimed_at,sla_alerted_at) on public.helpdesk_tickets to service_role;

create function public.helpdesk_open(p_shop_id uuid, p_conversation_id uuid, p_summary text, p_priority text, p_tags text[])
returns public.helpdesk_tickets language plpgsql security definer set search_path = '' as $$
declare ticket public.helpdesk_tickets;
begin
  -- Take the same parent row lock as action before touching the child row.
  update public.conversations set status='human', ai_mode='manual', paused_until=timestamptz '9999-12-31 00:00:00+00'
    where id=p_conversation_id and shop_id=p_shop_id;
  if not found then raise exception 'Conversation not found in shop' using errcode='P0002'; end if;
  insert into public.helpdesk_tickets as t (shop_id,conversation_id,summary,priority,tags)
    values (p_shop_id,p_conversation_id,p_summary,p_priority,coalesce(p_tags,'{}'))
    on conflict (conversation_id) where status <> 'closed' do update set
      summary=excluded.summary,
      priority=case when t.priority='urgent' then t.priority else excluded.priority end,
      tags=array(select distinct tag from unnest(t.tags || excluded.tags) tag order by tag)
    returning * into ticket;
  return ticket;
end $$;

create function public.helpdesk_action(p_shop_id uuid, p_conversation_id uuid, p_action text)
returns public.helpdesk_tickets language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); ticket public.helpdesk_tickets;
begin
  if not exists (select from public.users where id=actor and workspace_id=p_shop_id) then
    raise exception 'Not a member of this shop' using errcode='42501';
  end if;
  if p_action is null or p_action not in ('read','claim','close') then
    raise exception 'Unknown helpdesk action' using errcode='22023';
  end if;
  perform 1 from public.conversations where id=p_conversation_id and shop_id=p_shop_id for update;
  if not found then raise exception 'Conversation not found in shop' using errcode='P0002'; end if;
  update public.helpdesk_tickets set
    read_at=coalesce(read_at,now()),
    assignee_id=case when p_action='claim' then actor else assignee_id end,
    status=case p_action when 'claim' then 'in_progress' when 'close' then 'closed' else status end,
    closed_at=case when p_action='close' then now() else closed_at end
    where conversation_id=p_conversation_id and shop_id=p_shop_id and status <> 'closed'
      and (p_action <> 'claim' or assignee_id is null or assignee_id=actor)
    returning * into ticket;
  if not found then raise exception 'No actionable ticket' using errcode='P0002'; end if;
  if p_action='close' then
    update public.conversations set status='ai', ai_mode='auto', paused_until=null where id=p_conversation_id and shop_id=p_shop_id;
  end if;
  return ticket;
end $$;

-- Reject a stale cron/webhook resume or an inbox write that shortens a ticket pause.
-- Callers must not proceed as though a rejected resume succeeded. Close marks the
-- ticket closed BEFORE resuming, in the same transaction and under the same lock.
create function public.helpdesk_guard_pause() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select from public.helpdesk_tickets where conversation_id=old.id and status <> 'closed') then
    raise exception 'Close the active helpdesk ticket before changing its pause' using errcode='23514';
  end if;
  return new;
end $$;
create trigger helpdesk_guard_pause before update of status, ai_mode, paused_until on public.conversations
  for each row when (old.paused_until = timestamptz '9999-12-31 00:00:00+00' and
    (new.status is distinct from 'human' or new.ai_mode is distinct from 'manual' or new.paused_until is distinct from old.paused_until))
  execute function public.helpdesk_guard_pause();

-- Take a bounded batch, oldest first. Workers finish/release only if id AND the
-- returned sla_claimed_at still match; a crashed worker's lease expires in 5 min.
create function public.helpdesk_claim_sla() returns setof public.helpdesk_tickets
language sql security definer set search_path = '' as $$
  with due as (
    select id from public.helpdesk_tickets
    where status <> 'closed' and priority='urgent' and read_at is null and sla_alerted_at is null
      and opened_at <= now()-interval '15 minutes'
      and (sla_claimed_at is null or sla_claimed_at <= now()-interval '5 minutes')
    order by opened_at,id limit 50 for update skip locked
  ) update public.helpdesk_tickets as t set sla_claimed_at=now() from due where t.id=due.id returning t.*;
$$;

revoke all on function public.helpdesk_guard_pause(), public.helpdesk_claim_sla(),
  public.helpdesk_open(uuid,uuid,text,text,text[]), public.helpdesk_action(uuid,uuid,text)
  from public, anon, authenticated, service_role;
grant execute on function public.helpdesk_open(uuid,uuid,text,text,text[]), public.helpdesk_claim_sla() to service_role;
grant execute on function public.helpdesk_action(uuid,uuid,text) to authenticated;
commit;
