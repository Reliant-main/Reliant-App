-- Store purchases (Ollie's and other in-person buys) and keeping supplier order files.
-- Held for the go-live block: apply only when no show is running.
-- Safe to run more than once.

-- 1. Orders: what kind of order, and where a store purchase was made
alter table orders add column if not exists kind text not null default 'supplier';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'orders_kind_check') then
    alter table orders add constraint orders_kind_check check (kind in ('supplier', 'store'));
  end if;
end $$;
alter table orders add column if not exists store_location text;

-- 2. Files kept with an order: the supplier's file, and receipt photos for store purchases
create table if not exists order_files (
  id          bigint generated always as identity primary key,
  order_id    bigint not null references orders(id) on delete cascade,
  kind        text not null check (kind in ('supplier_file', 'receipt_photo')),
  path        text not null unique,          -- inside the private "order-files" storage folder: <order id>/<name>
  file_name   text not null,
  size_bytes  bigint,
  uploaded_at timestamptz not null default now(),
  uploaded_by uuid default auth.uid()
);
create index if not exists order_files_order on order_files(order_id);

-- 3. Receipts on a store purchase (one purchase can have several receipts)
create table if not exists order_receipts (
  id            bigint generated always as identity primary key,
  order_id      bigint not null references orders(id) on delete cascade,
  seq           int not null,
  subtotal      numeric(10,2) not null,
  tax           numeric(10,2) not null default 0,
  photo_file_id bigint references order_files(id) on delete set null,
  unique (order_id, seq)
);

alter table order_files enable row level security;
alter table order_receipts enable row level security;
drop policy if exists order_files_read on order_files;
create policy order_files_read on order_files for select to authenticated using (is_manager());
drop policy if exists order_receipts_read on order_receipts;
create policy order_receipts_read on order_receipts for select to authenticated using (is_manager());
-- rows are only added through the functions below

-- 4. The private storage folder: owners and managers upload and download; nobody changes or deletes from the App
drop policy if exists order_files_upload on storage.objects;
create policy order_files_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'order-files' and is_manager());
drop policy if exists order_files_download on storage.objects;
create policy order_files_download on storage.objects for select to authenticated
  using (bucket_id = 'order-files' and is_manager());

-- 5. Record a file that was just uploaded for an order (optionally as the photo of receipt #seq)
create or replace function order_attach_file(p_order bigint, p_kind text, p_path text, p_name text, p_size bigint default null, p_receipt_seq int default null)
returns bigint language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  if not is_manager() then raise exception 'Only an owner or manager can add files to an order'; end if;
  if not exists (select 1 from orders where id = p_order) then raise exception 'That order wasn''t found'; end if;
  if p_path is null or split_part(p_path, '/', 1) <> p_order::text then raise exception 'The file isn''t in this order''s folder'; end if;
  insert into order_files (order_id, kind, path, file_name, size_bytes) values (p_order, p_kind, p_path, p_name, p_size)
  on conflict (path) do update set file_name = excluded.file_name returning id into v_id;
  if p_receipt_seq is not null then
    update order_receipts set photo_file_id = v_id where order_id = p_order and seq = p_receipt_seq;
  end if;
  return v_id;
end $$;

-- 6. A store purchase: receipts + lines, checked, tax spread into each book's cost, saved as received
-- p = { store_code, store_name, location, date, order_number (optional), notes,
--       receipts: [{ seq, subtotal, tax }], lines: [{ isbn, house, title, author, qty, price }] }
create or replace function store_purchase_create(p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_sub numeric := 0; v_tax numeric := 0; v_lines numeric := 0; v_rate numeric; v_num text; v_n int;
  r jsonb; l jsonb; v_payload jsonb; v_made jsonb; v_order bigint; v_recv jsonb;
begin
  if not is_manager() then raise exception 'Only an owner or manager can add store purchases'; end if;
  if jsonb_array_length(coalesce(p->'receipts', '[]')) = 0 then raise exception 'Add at least one receipt'; end if;
  if jsonb_array_length(coalesce(p->'lines', '[]')) = 0 then raise exception 'Add the books from the receipt'; end if;
  if (p->>'date') is null then raise exception 'Enter the purchase date'; end if;
  if (p->>'date')::date > current_date then raise exception 'The purchase date can''t be in the future'; end if;
  for r in select * from jsonb_array_elements(p->'receipts') loop
    if coalesce((r->>'subtotal')::numeric, -1) < 0 then raise exception 'Every receipt needs its subtotal'; end if;
    v_sub := v_sub + (r->>'subtotal')::numeric; v_tax := v_tax + coalesce((r->>'tax')::numeric, 0);
  end loop;
  for l in select * from jsonb_array_elements(p->'lines') loop
    v_lines := v_lines + coalesce((l->>'qty')::int, 0) * coalesce((l->>'price')::numeric, 0);
  end loop;
  if abs(v_lines - v_sub) >= 0.02 then
    raise exception 'The books add up to $% but the receipt subtotals add up to $%. Fix the lines or the subtotals.', round(v_lines, 2), round(v_sub, 2);
  end if;
  v_rate := case when v_sub > 0 then v_tax / v_sub else 0 end;   -- tax goes into each book's cost, in proportion to its price

  v_num := nullif(trim(p->>'order_number'), '');
  if v_num is null then
    v_num := upper(coalesce(nullif(trim(p->>'store_code'), ''), 'STORE')) || '-' || (p->>'date');
    select count(*) into v_n from orders where order_number = v_num or order_number like v_num || '-%';
    if v_n > 0 then v_num := v_num || '-' || (v_n + 1); end if;
  end if;

  v_payload := jsonb_build_object(
    'order_number', v_num, 'supplier_code', p->>'store_code', 'supplier_name', p->>'store_name', 'order_date', p->>'date',
    'shipping', 0, 'invoice_total', round(v_sub + v_tax, 2),
    'notes', concat_ws(' · ', 'Store purchase' || coalesce(' at ' || nullif(trim(p->>'location'), ''), ''),
                       jsonb_array_length(p->'receipts') || ' receipt' || case when jsonb_array_length(p->'receipts') = 1 then '' else 's' end,
                       'tax $' || round(v_tax, 2) || ' included in cost', nullif(trim(p->>'notes'), '')),
    'lines', (select jsonb_agg(jsonb_build_object('isbn', x->>'isbn', 'house', coalesce((x->>'house')::boolean, false), 'title', x->>'title', 'author', x->>'author',
                     'qty', (x->>'qty')::int, 'unit', (x->>'price')::numeric, 'landed', round((x->>'price')::numeric * (1 + v_rate), 4)))
              from jsonb_array_elements(p->'lines') x));
  v_made := order_create(v_payload);
  v_order := (v_made->>'order_id')::bigint;
  update orders set kind = 'store', store_location = nullif(trim(p->>'location'), '') where id = v_order;
  insert into order_receipts (order_id, seq, subtotal, tax)
  select v_order, coalesce((r2->>'seq')::int, ord::int), (r2->>'subtotal')::numeric, coalesce((r2->>'tax')::numeric, 0)
  from jsonb_array_elements(p->'receipts') with ordinality as t(r2, ord);

  -- books in hand: received on the purchase date
  v_recv := order_receive(jsonb_build_object('order_id', v_order, 'date', p->>'date',
    'lines', (select jsonb_agg(jsonb_build_object('line_id', id, 'recv', qty_ordered)) from order_lines where order_id = v_order)));
  return v_made || jsonb_build_object('order_number', v_num, 'received', v_recv->'books', 'tax_rate', round(v_rate, 5));
end $$;

revoke all on function order_attach_file(bigint, text, text, text, bigint, int) from public, anon;
revoke all on function store_purchase_create(jsonb) from public, anon;
grant execute on function order_attach_file(bigint, text, text, text, bigint, int) to authenticated;
grant execute on function store_purchase_create(jsonb) to authenticated;

-- 7. Data for this update block
insert into suppliers (code, name) values ('ING', 'Ingram') on conflict (code) do nothing;
insert into cubby_sections (letter, size, position) values ('D', 180, 4), ('E', 120, 5), ('F', 90, 6)
  on conflict do nothing;
update orders set supplier_code = 'OL' where id = 647 and order_number = 'OLLIES-2026-11-10' and supplier_code = 'OTHER';
