-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · GST pack 3: e-invoice setting and e-way bill / ship-to details
-- ════════════════════════════════════════════════════════════════════════════
-- * business_gst_settings: one row per business. "E-invoicing" (turnover above
--   ₹5 crore) switches on the e-invoice JSON download (IRP schema 1.1) for B2B
--   bills and credit notes. No IRP or e-way bill API is called.
-- * invoice_transport_details: the ship-to (consignee) and transport details of a
--   bill, for the e-way bill and the e-invoice's EwbDtls. Kept apart from the bill
--   because a posted bill never changes, while the vehicle number of an e-way bill
--   may legitimately be added or changed after the bill is made.

create table public.business_gst_settings (
  business_id                uuid primary key references public.businesses (id) on delete cascade,
  einvoice_enabled           boolean not null default false,
  -- E-way bill needed above this consignment value (tax included). ₹50,000 by default; some states differ inside the state.
  eway_bill_threshold_paise  bigint not null default 5000000 check (eway_bill_threshold_paise between 0 and 100000000000),
  updated_by                 uuid references auth.users (id) on delete set null,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now()
);

create trigger business_gst_settings_set_updated_at before update on public.business_gst_settings
  for each row execute function public.set_updated_at();

alter table public.business_gst_settings enable row level security;

create policy business_gst_settings_select on public.business_gst_settings for select to authenticated
  using (public.is_member(business_id));

-- Written only through save_gst_settings (owner, audited).
revoke all on public.business_gst_settings from anon, authenticated;
grant select on public.business_gst_settings to authenticated;
grant all on public.business_gst_settings to service_role;

create or replace function public.save_gst_settings(p_business_id uuid, p_einvoice_enabled boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_before jsonb;
begin
  if not public.has_perm(p_business_id, 'settings.manage') then
    raise exception 'Only the owner can change GST settings' using errcode = '42501';
  end if;
  select jsonb_build_object('einvoice_enabled', s.einvoice_enabled) into v_before
  from public.business_gst_settings s where s.business_id = p_business_id;

  insert into public.business_gst_settings as s (business_id, einvoice_enabled, updated_by)
  values (p_business_id, coalesce(p_einvoice_enabled, false), auth.uid())
  on conflict (business_id) do update set einvoice_enabled = excluded.einvoice_enabled, updated_by = excluded.updated_by;

  perform public.write_audit(p_business_id, auth.uid(), 'gst.settings_changed', 'business_gst_settings', p_business_id,
    v_before, jsonb_build_object('einvoice_enabled', coalesce(p_einvoice_enabled, false)));
end;
$$;

revoke execute on function public.save_gst_settings(uuid, boolean) from public, anon, authenticated;
grant execute on function public.save_gst_settings(uuid, boolean) to authenticated;

create table public.invoice_transport_details (
  invoice_id            uuid primary key references public.sales_invoices (id) on delete cascade,
  business_id           uuid not null references public.businesses (id) on delete cascade,
  -- Ship to (consignee), when the goods go somewhere other than the billing address.
  ship_to_name          text check (ship_to_name is null or length(ship_to_name) between 1 and 100),
  ship_to_gstin         text check (ship_to_gstin is null or ship_to_gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  ship_to_address       text check (ship_to_address is null or length(ship_to_address) between 1 and 200),
  ship_to_city          text check (ship_to_city is null or length(ship_to_city) between 1 and 50),
  ship_to_pincode       text check (ship_to_pincode is null or ship_to_pincode ~ '^[1-9][0-9]{5}$'),
  ship_to_state_code    text check (ship_to_state_code is null or ship_to_state_code ~ '^[0-9]{2}$'),
  -- Transport (e-way bill part A/B).
  transporter_id        text check (transporter_id is null or transporter_id ~ '^[0-9A-Z]{15}$'),
  transporter_name      text check (transporter_name is null or length(transporter_name) between 1 and 100),
  transport_mode        text check (transport_mode is null or transport_mode in ('road', 'rail', 'air', 'ship')),
  vehicle_number        text check (vehicle_number is null or vehicle_number ~ '^[A-Z0-9]{4,20}$'),
  vehicle_type          text not null default 'regular' check (vehicle_type in ('regular', 'odc')),
  distance_km           integer check (distance_km is null or distance_km between 0 and 4000),
  transport_doc_number  text check (transport_doc_number is null or length(transport_doc_number) between 1 and 15),
  transport_doc_date    date,
  -- Filled in by hand once the e-way bill is generated on the portal, so it shows on the bill page.
  eway_bill_number      text check (eway_bill_number is null or eway_bill_number ~ '^[0-9]{12}$'),
  updated_by            uuid references auth.users (id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create index invoice_transport_details_business_idx on public.invoice_transport_details (business_id);
create trigger invoice_transport_details_set_updated_at before update on public.invoice_transport_details
  for each row execute function public.set_updated_at();

alter table public.invoice_transport_details enable row level security;

-- Visible exactly when the bill is (the bill's own policy applies inside the subquery).
create policy invoice_transport_details_select on public.invoice_transport_details for select to authenticated
  using (exists (select 1 from public.sales_invoices i where i.id = invoice_id));

revoke all on public.invoice_transport_details from anon, authenticated;
grant select on public.invoice_transport_details to authenticated;
grant all on public.invoice_transport_details to service_role;

-- Save (or replace) the ship-to and transport details of a posted bill.
create or replace function public.save_invoice_transport(p_invoice_id uuid, p jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inv public.sales_invoices;
  v_before jsonb;
  v_after public.invoice_transport_details;
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id;
  if not found
     or not public.has_perm(v_inv.business_id, 'sales.create')
     or not public.can_access_outlet(v_inv.outlet_id)
     or not (public.has_perm(v_inv.business_id, 'sales.view_all') or v_inv.created_by = auth.uid()) then
    raise exception 'You are not allowed to change this bill''s transport details' using errcode = '42501';
  end if;
  if v_inv.status = 'cancelled' then
    raise exception 'This bill is cancelled';
  end if;

  select to_jsonb(t) into v_before from public.invoice_transport_details t where t.invoice_id = p_invoice_id;

  insert into public.invoice_transport_details as t (
    invoice_id, business_id, ship_to_name, ship_to_gstin, ship_to_address, ship_to_city, ship_to_pincode,
    ship_to_state_code, transporter_id, transporter_name, transport_mode, vehicle_number, vehicle_type,
    distance_km, transport_doc_number, transport_doc_date, eway_bill_number, updated_by
  ) values (
    p_invoice_id, v_inv.business_id,
    nullif(trim(coalesce(p ->> 'ship_to_name', '')), ''),
    nullif(upper(trim(coalesce(p ->> 'ship_to_gstin', ''))), ''),
    nullif(trim(coalesce(p ->> 'ship_to_address', '')), ''),
    nullif(trim(coalesce(p ->> 'ship_to_city', '')), ''),
    nullif(trim(coalesce(p ->> 'ship_to_pincode', '')), ''),
    nullif(trim(coalesce(p ->> 'ship_to_state_code', '')), ''),
    nullif(upper(trim(coalesce(p ->> 'transporter_id', ''))), ''),
    nullif(trim(coalesce(p ->> 'transporter_name', '')), ''),
    nullif(p ->> 'transport_mode', ''),
    nullif(upper(regexp_replace(coalesce(p ->> 'vehicle_number', ''), '[^A-Za-z0-9]', '', 'g')), ''),
    coalesce(nullif(p ->> 'vehicle_type', ''), 'regular'),
    nullif(p ->> 'distance_km', '')::integer,
    nullif(trim(coalesce(p ->> 'transport_doc_number', '')), ''),
    nullif(p ->> 'transport_doc_date', '')::date,
    nullif(regexp_replace(coalesce(p ->> 'eway_bill_number', ''), '\s', '', 'g'), ''),
    auth.uid()
  )
  on conflict (invoice_id) do update set
    ship_to_name = excluded.ship_to_name, ship_to_gstin = excluded.ship_to_gstin,
    ship_to_address = excluded.ship_to_address, ship_to_city = excluded.ship_to_city,
    ship_to_pincode = excluded.ship_to_pincode, ship_to_state_code = excluded.ship_to_state_code,
    transporter_id = excluded.transporter_id, transporter_name = excluded.transporter_name,
    transport_mode = excluded.transport_mode, vehicle_number = excluded.vehicle_number,
    vehicle_type = excluded.vehicle_type, distance_km = excluded.distance_km,
    transport_doc_number = excluded.transport_doc_number, transport_doc_date = excluded.transport_doc_date,
    eway_bill_number = excluded.eway_bill_number, updated_by = excluded.updated_by
  returning * into v_after;

  perform public.write_audit(v_inv.business_id, auth.uid(), 'sale.transport_saved', 'sales_invoices', p_invoice_id,
    v_before, to_jsonb(v_after) - 'business_id' - 'created_at' - 'updated_at');
end;
$$;

revoke execute on function public.save_invoice_transport(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.save_invoice_transport(uuid, jsonb) to authenticated;
