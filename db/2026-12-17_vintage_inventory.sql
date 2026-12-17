-- HELD: do not apply until the owner says go live and no show is running.
-- Vintage inventory (Inventory > Vintage): one row per copy, each with a short code (DB-0001 for Dr. Baker)
-- and the source it belongs to. A consignor's share follows the book: when a sale carries a vintage code,
-- the sale takes that book's source, whatever the operator's Source box says, and the book leaves stock.
-- Canceling, deleting or turning the sale into an R puts it back.
-- vintage_items was empty and unused before this.

alter table public.vintage_items
  add column if not exists source_code text not null default 'DR-BAKER' references public.used_sources(code),
  add column if not exists min_price numeric check (min_price >= 0),
  add column if not exists added_by text,
  add column if not exists updated_at timestamptz not null default now();
create index if not exists vintage_items_status_idx on public.vintage_items (status);
create index if not exists sales_vintage_item_idx on public.sales (vintage_item_id) where vintage_item_id is not null;
-- one live sale per copy
create unique index if not exists sales_vintage_item_once on public.sales (vintage_item_id) where vintage_item_id is not null and status = 'sold';

-- ---------- codes ----------
create or replace function public.vintage_prefix(p_source text) returns text
 language sql immutable set search_path to 'public'
as $$ select case p_source when 'DR-BAKER' then 'DB' when '8TH-DAY' then 'ED' else 'VN' end $$;

create or replace function public.vintage_next_code(p_source text) returns text
 language plpgsql security definer set search_path to 'public'
as $$
declare pre text := vintage_prefix(p_source); n int;
begin
  perform pg_advisory_xact_lock(hashtext('vintage_code_' || pre));   -- two people adding at once never get the same code
  select coalesce(max(substr(house_code, 4)::int), 0) + 1 into n from vintage_items where house_code ~ ('^' || pre || '-[0-9]+$');
  return pre || '-' || case when n < 10000 then lpad(n::text, 4, '0') else n::text end;
end $$;
revoke all on function public.vintage_next_code(text) from public, anon, authenticated;

-- ---------- reading: all staff see the books; what we paid, the consignor's share and the sale price are owner/manager only ----------
create or replace function public.vintage_export() returns jsonb
 language plpgsql stable security definer set search_path to 'public'
as $$
declare m boolean := is_manager();
begin
  if not is_staff() then raise exception 'Sign in with a staff account'; end if;
  return jsonb_build_object(
    'can_edit', m,
    'sources', coalesce((select jsonb_agg(jsonb_build_object('code', code, 'name', name)
                 || case when m then jsonb_build_object('share', consignor_share) else '{}'::jsonb end
                 order by (code = 'DR-BAKER') desc, (consignor_share is not null) desc, name) from used_sources where active), '[]'),
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'id', v.id, 'code', v.house_code, 'title', v.title, 'author', v.author, 'year', v.year_published, 'condition', v.condition,
        'notes', v.notes, 'status', v.status, 'source', v.source_code, 'source_name', us.name, 'min', v.min_price, 'added', v.created_at,
        'rs', (select count(*) from rejects r where r.scan_code = v.house_code),
        'sold_show', sh.name, 'sold_on', sh.show_date)
      || case when m then jsonb_build_object('paid', v.price_paid, 'sold_price', s.sale_price, 'sold_share', case when s.cost_source = 'consignment' then s.unit_cost end) else '{}'::jsonb end
      order by v.id)
      from vintage_items v join used_sources us on us.code = v.source_code
      left join sales s on s.vintage_item_id = v.id and s.status = 'sold'
      left join shows sh on sh.id = s.show_id), '[]'));
end $$;

-- ---------- adding: one book or a list; "copies" makes one row (and one code) per copy ----------
create or replace function public.vintage_add(p_items jsonb) returns jsonb
 language plpgsql security definer set search_path to 'public'
as $$
declare it jsonb; n int; i int; v_src text; v_code text; codes jsonb := '[]'; v_title text;
begin
  if auth.uid() is not null and not is_manager() then raise exception 'Only an owner or manager can add vintage books'; end if;
  for it in select * from jsonb_array_elements(p_items) loop
    v_title := nullif(trim(coalesce(it->>'title', '')), '');
    if v_title is null then raise exception 'Every book needs a title'; end if;
    v_src := coalesce(nullif(it->>'source', ''), 'DR-BAKER');
    if not exists (select 1 from used_sources where code = v_src) then raise exception 'Pick where the book came from'; end if;
    if not exists (select 1 from loads where source_code = v_src) then raise exception 'That source isn''t set up for sales yet'; end if;
    n := coalesce(nullif(it->>'copies', '')::int, 1);
    if n < 1 or n > 200 then raise exception 'Copies has to be between 1 and 200'; end if;
    for i in 1 .. n loop
      v_code := vintage_next_code(v_src);
      insert into vintage_items (house_code, title, author, year_published, condition, notes, min_price, price_paid, source_code, status, added_by)
      values (v_code, v_title, nullif(trim(coalesce(it->>'author', '')), ''), nullif(it->>'year', '')::smallint, nullif(trim(coalesce(it->>'condition', '')), ''),
              nullif(trim(coalesce(it->>'notes', '')), ''), nullif(it->>'min', '')::numeric, nullif(it->>'paid', '')::numeric, v_src, 'in stock', current_staff_name());
      codes := codes || to_jsonb(v_code);
    end loop;
  end loop;
  return jsonb_build_object('added', jsonb_array_length(codes), 'codes', codes);
end $$;

-- ---------- editing. The source is fixed once a book has sold, so a past payout never changes by accident ----------
create or replace function public.vintage_save(p jsonb) returns void
 language plpgsql security definer set search_path to 'public'
as $$
declare v record; v_title text := nullif(trim(coalesce(p->>'title', '')), ''); v_src text; v_status text;
begin
  if not is_manager() then raise exception 'Only an owner or manager can change vintage books'; end if;
  select * into v from vintage_items where id = (p->>'id')::int for update;
  if v.id is null then raise exception 'That book wasn''t found'; end if;
  if v_title is null then raise exception 'Type the title'; end if;
  v_src := coalesce(nullif(p->>'source', ''), v.source_code); v_status := coalesce(nullif(p->>'status', ''), v.status);
  if v_src <> v.source_code then
    if exists (select 1 from sales where vintage_item_id = v.id) then raise exception 'This book has a sale, so where it came from can''t change'; end if;
    if not exists (select 1 from loads where source_code = v_src) then raise exception 'That source isn''t set up for sales yet'; end if;
  end if;
  if v_status <> v.status then
    if v.status = 'sold' or v_status not in ('in stock', 'removed') then
      raise exception 'Sold is set by the sale itself. Cancel the sale in Fulfillment to put the book back.'; end if;
  end if;
  update vintage_items set title = v_title, author = nullif(trim(coalesce(p->>'author', '')), ''), year_published = nullif(p->>'year', '')::smallint,
         condition = nullif(trim(coalesce(p->>'condition', '')), ''), notes = nullif(trim(coalesce(p->>'notes', '')), ''), min_price = nullif(p->>'min', '')::numeric,
         price_paid = nullif(p->>'paid', '')::numeric, source_code = v_src, status = v_status, updated_at = now() where id = v.id;
end $$;

-- ---------- sales ----------
-- Runs before every other sales trigger (they fire in name order), so costs and the consignor's share use the book's own source.
create or replace function public.vintage_sale_before() returns trigger
 language plpgsql security definer set search_path to 'public'
as $$
declare v record; v_load int;
begin
  if tg_op = 'INSERT' then
    if new.stock_type <> 'used' or new.scan_code is null or new.used_copy_id is not null then return new; end if;
    select * into v from vintage_items where house_code = new.scan_code for update;
    if v.id is null then return new; end if;
    -- already sold (logged twice): the sale still saves with the right source, but the copy stays with its first sale
    if new.vintage_item_id is null and new.status = 'sold' and v.status = 'in stock' then
      new.vintage_item_id := v.id;
      update vintage_items set status = 'sold', updated_at = now() where id = v.id;
    end if;
  else
    -- a cancellation undone after the same copy sold to someone else: the copy stays with the newer sale
    if new.vintage_item_id is not null and old.status = 'canceled' and new.status = 'sold'
       and not exists (select 1 from vintage_items where id = new.vintage_item_id and status = 'in stock') then
      new.vintage_item_id := null; end if;
    if new.scan_code is null or new.load_id is not distinct from old.load_id then return new; end if;
    select * into v from vintage_items where house_code = new.scan_code;
    if v.id is null then return new; end if;
  end if;
  select id into v_load from loads where source_code = v.source_code order by id limit 1;
  new.load_id := coalesce(v_load, new.load_id);
  if tg_op = 'INSERT' and new.unit_cost is null and v.price_paid is not null
     and not exists (select 1 from used_sources where code = v.source_code and consignor_share is not null) then
    new.unit_cost := v.price_paid; new.cost_source := 'manual';
  end if;
  return new;
end $$;

create or replace function public.vintage_sale_after() returns trigger
 language plpgsql security definer set search_path to 'public'
as $$
begin
  if tg_op = 'DELETE' then
    if old.vintage_item_id is not null and old.status = 'sold' then
      update vintage_items set status = 'in stock', updated_at = now() where id = old.vintage_item_id and status = 'sold'; end if;
    return old;
  end if;
  if new.vintage_item_id is not null and new.status is distinct from old.status then
    update vintage_items set status = case when new.status = 'canceled' then 'in stock' else 'sold' end, updated_at = now() where id = new.vintage_item_id;
  end if;
  return new;
end $$;

drop trigger if exists sales_a_vintage on public.sales;
create trigger sales_a_vintage before insert or update of load_id, status on public.sales for each row execute function public.vintage_sale_before();
drop trigger if exists sales_vintage_follow on public.sales;
create trigger sales_vintage_follow after delete or update of status on public.sales for each row execute function public.vintage_sale_after();

-- ---------- who can call what ----------
revoke all on function public.vintage_export(), public.vintage_add(jsonb), public.vintage_save(jsonb), public.vintage_sale_before(), public.vintage_sale_after() from public, anon;
revoke all on function public.vintage_sale_before(), public.vintage_sale_after() from authenticated;
grant execute on function public.vintage_export(), public.vintage_add(jsonb), public.vintage_save(jsonb) to authenticated;
revoke all on public.vintage_items from anon;
