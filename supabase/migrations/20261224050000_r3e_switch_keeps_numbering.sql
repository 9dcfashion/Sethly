-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · run 3 group e · D28: the switch to regular GST keeps the shop's own numbering
-- ════════════════════════════════════════════════════════════════════════════
-- A composition shop that carried on its paper numbering at sign-up ("BOS/2627/4812")
-- has a series whose format holds its letters literally: 'BOS/{FY}/{N:4}'. The switch
-- copied that format into the new INV series, so its first number was BOS/2627/0001,
-- the overlap guard refused it ("Numbers like BOS/2627/0001 could clash with series
-- BOS") and the owner could not switch at all: every bill after the limit was refused.
-- Now the new series takes the old layout with the new prefix: 'BOS/{FY}/{N:4}' gives
-- 'INV/2627/0001' (D28: INV/25-26/0001). A format that already uses {P}, or none, is
-- kept as it was.
--
-- RE-CREATES public.switch_to_regular (same signature and body as
-- 20261223060100_composition_device_roll.sql, one line changed). The live app calls it
-- the same way.

create or replace function public.regular_series_format(p_format text, p_old_prefix text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_format is null or position('{P}' in p_format) > 0 then p_format
    when coalesce(p_old_prefix, '') <> '' and left(p_format, length(p_old_prefix)) = p_old_prefix
      then '{P}' || substr(p_format, length(p_old_prefix) + 1)
    else null
  end;
$$;

revoke execute on function public.regular_series_format(text, text) from public, anon;
grant execute on function public.regular_series_format(text, text) to authenticated;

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
    values (p_business_id, v_outlet.id, 'invoice', v_new_prefix, v_fy, 1,
            public.regular_series_format(v_old.number_format, v_old.prefix), auth.uid());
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
