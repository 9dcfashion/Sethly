-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 3 (composition): billing tablets after the switch to regular GST (D28)
-- ════════════════════════════════════════════════════════════════════════════
-- A registered tablet numbers its own bills from its own series (invoice_series.pos_device_id;
-- one series per device per year, unique index invoice_series_device_uniq). When the business
-- leaves composition, that series must stop: tax invoices come from new series.
--   * switch_to_regular (re-created, same signature) now also gives every active tablet a
--     successor: a new pos_devices row with its own series under a new prefix (INT1, INT2 …
--     from the bill prefix). The successor's key is a placeholder until the tablet picks it up,
--     so nobody can bill on it yet. The old tablet row keeps its series and is renamed
--     "… · composition bills": bills it printed before the switch still sync into it.
--     device_series_rolls records old → new.
--   * pickup_device_roll(old device, key hash): the tablet, on its next online refresh, proves it
--     holds the old key (checked by the app server) and takes over the successor with a key
--     derived from its own (sha256 sent by the app server). Idempotent. Service role only.
--   * A bill of supply printed offline BEFORE the switch that syncs after it is still a
--     composition bill: the app server marks it meta.composition_period.made_at and this
--     trigger dates its row (created_at) to that moment, so the GST pack leaves it out and
--     CMP-08 counts it (both split on created_at at the switch).
-- Bills printed by a tablet that had not heard of the switch (bills of supply made after it) are
-- turned into tax invoices by the app server (lib/gst/composition-sync.ts), not here.
-- Additive: one table (RLS), two new functions, one re-created function, one trigger.

create table if not exists public.device_series_rolls (
  old_device_id   uuid primary key references public.pos_devices (id) on delete cascade,
  new_device_id   uuid not null unique references public.pos_devices (id) on delete cascade,
  business_id     uuid not null references public.businesses (id) on delete cascade,
  outlet_id       uuid not null references public.outlets (id) on delete cascade,
  old_series_id   uuid not null references public.invoice_series (id) on delete cascade,
  new_series_id   uuid not null references public.invoice_series (id) on delete cascade,
  new_prefix      text not null,
  switch_at       timestamptz not null,
  effective_from  date not null,
  picked_up_at    timestamptz,
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now()
);
create index if not exists device_series_rolls_business_idx on public.device_series_rolls (business_id);
create index if not exists device_series_rolls_outlet_idx on public.device_series_rolls (outlet_id);
create index if not exists device_series_rolls_old_series_idx on public.device_series_rolls (old_series_id);
create index if not exists device_series_rolls_new_series_idx on public.device_series_rolls (new_series_id);
alter table public.device_series_rolls enable row level security;
drop policy if exists device_series_rolls_select on public.device_series_rolls;
create policy device_series_rolls_select on public.device_series_rolls for select to authenticated
  using (public.has_perm(business_id, 'settings.manage') or public.has_perm(business_id, 'reports.view'));
revoke all on public.device_series_rolls from anon, authenticated;
grant select on public.device_series_rolls to authenticated;

-- ── switch_to_regular: the 20261221010300 body + successor tablets ──────────
create or replace function public.switch_to_regular(p_business_id uuid, p_prefix text default 'INV')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business public.businesses;
  v_fy text := public.financial_year(public.ist_today());
  v_prefix text := upper(trim(coalesce(p_prefix, 'INV')));
  v_outlet record;
  v_old public.invoice_series;
  v_new_prefix text;
  v_n integer := 0;
  v_series jsonb := '[]'::jsonb;
  v_turnover bigint;
  v_dev record;
  v_k integer;
  v_cand text;
  v_new_device uuid;
  v_new_series uuid;
  v_devices jsonb := '[]'::jsonb;
begin
  if not public.has_perm(p_business_id, 'settings.manage') then
    raise exception 'Only the owner can change the GST registration' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = p_business_id for update;
  if v_business.gst_scheme <> 'composition' then
    raise exception 'This business is not under the composition scheme';
  end if;
  if v_prefix !~ '^[A-Z0-9]([A-Z0-9-]{0,1}[A-Z0-9])?$' then
    raise exception 'The bill prefix can be 1 to 3 letters or digits (for example INV)';
  end if;
  v_turnover := (public.composition_status(p_business_id, null) ->> 'turnover_paise')::bigint;

  for v_outlet in
    select o.id from public.outlets o where o.business_id = p_business_id order by o.created_at, o.id
  loop
    v_n := v_n + 1;
    v_new_prefix := case when v_n = 1 then v_prefix else v_prefix || v_n::text end;
    if exists (select 1 from public.invoice_series s
               where s.business_id = p_business_id and s.prefix = v_new_prefix and s.financial_year = v_fy) then
      raise exception 'Bills starting % already exist this year. Choose another prefix.', v_new_prefix;
    end if;
    select * into v_old from public.invoice_series s
    where s.business_id = p_business_id and s.outlet_id = v_outlet.id and s.document_type = 'invoice'
      and s.financial_year = v_fy and s.pos_device_id is null and s.is_active
    for update;
    if found then
      update public.invoice_series set is_active = false where id = v_old.id;
    end if;
    insert into public.invoice_series (business_id, outlet_id, document_type, prefix, financial_year, next_number,
                                       number_format, created_by)
    values (p_business_id, v_outlet.id, 'invoice', v_new_prefix, v_fy, 1, v_old.number_format, auth.uid());
    v_series := v_series || jsonb_build_object('outlet_id', v_outlet.id, 'prefix', v_new_prefix, 'old_prefix', v_old.prefix);
    v_old := null;
  end loop;

  -- wave 3: every active tablet with a series this year gets a successor with a new series.
  for v_dev in
    select d.id, d.outlet_id, d.name, s.id as series_id, s.prefix as old_prefix, s.number_format
    from public.pos_devices d
    join public.invoice_series s on s.pos_device_id = d.id and s.document_type = 'invoice'
                                and s.financial_year = v_fy and s.is_active
    where d.business_id = p_business_id and d.is_active
      and not exists (select 1 from public.device_series_rolls r where r.old_device_id = d.id or r.new_device_id = d.id)
    order by d.created_at, d.id
  loop
    v_k := 0;
    loop
      v_k := v_k + 1;
      if v_k > 99 then
        raise exception 'No free bill prefix is left for the billing tablets. Choose another prefix.';
      end if;
      v_cand := case when v_k < 10 then left(v_prefix, 2) || 'T' || v_k::text else left(v_prefix, 1) || 'T' || v_k::text end;
      exit when not exists (select 1 from public.invoice_series s
                            where s.business_id = p_business_id and s.prefix = v_cand and s.financial_year = v_fy);
    end loop;
    v_new_device := gen_random_uuid();
    insert into public.pos_devices (id, business_id, outlet_id, name, device_key_hash, created_by, is_active)
    values (v_new_device, p_business_id, v_dev.outlet_id, v_dev.name, 'roll:' || v_dev.id::text, auth.uid(), true);
    insert into public.invoice_series (business_id, outlet_id, pos_device_id, document_type, prefix, financial_year,
                                       next_number, number_format, created_by)
    values (p_business_id, v_dev.outlet_id, v_new_device, 'invoice', v_cand, v_fy, 1, v_dev.number_format, auth.uid())
    returning id into v_new_series;
    update public.pos_devices set name = left(v_dev.name, 80) || ' · composition bills' where id = v_dev.id;
    insert into public.device_series_rolls (old_device_id, new_device_id, business_id, outlet_id, old_series_id, new_series_id,
                                            new_prefix, switch_at, effective_from, created_by)
    values (v_dev.id, v_new_device, p_business_id, v_dev.outlet_id, v_dev.series_id, v_new_series,
            v_cand, now(), public.ist_today(), auth.uid());
    v_devices := v_devices || jsonb_build_object('device_id', v_dev.id, 'new_device_id', v_new_device,
                                                 'old_prefix', v_dev.old_prefix, 'prefix', v_cand);
  end loop;

  update public.businesses set gst_scheme = 'regular' where id = p_business_id;
  insert into public.gst_scheme_changes (business_id, from_scheme, to_scheme, effective_from, effective_at, invoice_prefix,
                                         turnover_paise, created_by)
  values (p_business_id, 'composition', 'regular', public.ist_today(), now(), v_prefix, v_turnover, auth.uid());
  perform public.write_audit(p_business_id, auth.uid(), 'gst.scheme_switched', 'businesses', p_business_id,
    jsonb_build_object('gst_scheme', 'composition'),
    jsonb_build_object('gst_scheme', 'regular', 'effective_from', public.ist_today(), 'series', v_series,
                       'devices', v_devices, 'turnover_paise', v_turnover));
  return jsonb_build_object('effective_from', public.ist_today(), 'series', v_series, 'devices', v_devices);
end;
$$;
revoke execute on function public.switch_to_regular(uuid, text) from public, anon;
grant execute on function public.switch_to_regular(uuid, text) to authenticated;

-- ── The tablet takes over its successor (app server, after checking the old key) ─
create or replace function public.pickup_device_roll(p_old_device_id uuid, p_key_hash text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_roll public.device_series_rolls;
  v_series public.invoice_series;
begin
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid device key';
  end if;
  select * into v_roll from public.device_series_rolls r where r.old_device_id = p_old_device_id for update;
  if not found then
    return null;
  end if;
  update public.pos_devices
  set device_key_hash = p_key_hash, last_seen_at = now()
  where id = v_roll.new_device_id
    and (device_key_hash = 'roll:' || p_old_device_id::text or device_key_hash = p_key_hash);
  if not found then
    raise exception 'This tablet''s new bill series was taken by another device. Register the tablet again in Settings → POS devices.'
      using hint = 'device_invalid';
  end if;
  update public.device_series_rolls set picked_up_at = coalesce(picked_up_at, now()) where old_device_id = p_old_device_id;
  select * into v_series from public.invoice_series s where s.id = v_roll.new_series_id;
  return jsonb_build_object('device_id', v_roll.new_device_id, 'prefix', v_series.prefix, 'fy', v_series.financial_year,
                            'next', v_series.next_number, 'switch_at', v_roll.switch_at);
end;
$$;
revoke execute on function public.pickup_device_roll(uuid, text) from public, anon, authenticated;
grant execute on function public.pickup_device_roll(uuid, text) to service_role;

-- ── A bill of supply printed before the switch, synced after it ─────────────
create or replace function public.composition_late_bill_time()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_change public.gst_scheme_changes;
  v_made timestamptz;
begin
  if new.source is distinct from 'pos_offline' or new.document_type <> 'bill_of_supply' then
    return new;
  end if;
  v_change := public.composition_last_switch(new.business_id);
  if v_change.id is null or new.created_at < v_change.effective_at then
    return new;
  end if;
  begin
    v_made := nullif(new.meta -> 'composition_period' ->> 'made_at', '')::timestamptz;
  exception when others then
    v_made := null;
  end;
  if (v_made is not null and v_made >= v_change.effective_at)
     or (v_made is null and new.invoice_date >= v_change.effective_from) then
    raise exception 'Bill % was made after the switch to regular GST: it must be a tax invoice.', new.invoice_number
      using hint = 'invalid';
  end if;
  new.created_at := least(coalesce(v_made, v_change.effective_at - interval '1 second'), v_change.effective_at - interval '1 second');
  return new;
end;
$$;
revoke execute on function public.composition_late_bill_time() from public, anon, authenticated;

drop trigger if exists sales_invoices_composition_late on public.sales_invoices;
create trigger sales_invoices_composition_late
  before insert on public.sales_invoices
  for each row
  when (new.meta ? 'composition_period')
  execute function public.composition_late_bill_time();
