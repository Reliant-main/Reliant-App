-- HELD: apply with the Listings to check page, when the owner says go live.
-- Daily totals for the page. Adds one table and updates the program's own save step; nothing else is touched.
create table if not exists public.shopify_fields_days (day date primary key, seen integer not null default 0, filled integer not null default 0);
alter table public.shopify_fields_days enable row level security;
create policy owners_read on public.shopify_fields_days for select using (is_owner());
revoke all on public.shopify_fields_days from anon, authenticated;
grant select on public.shopify_fields_days to authenticated;
grant all on public.shopify_fields_days to service_role;

create or replace function public.shopify_fields_save(items jsonb, s jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.shopify_fields_items (product_id, title, sku, status, proposed, reasons)
  select (i->>'product_id')::bigint, i->>'title', i->>'sku', i->>'status', i->'proposed', array(select jsonb_array_elements_text(i->'reasons'))
    from jsonb_array_elements(items) i
  on conflict (product_id) do update set title = excluded.title, sku = excluded.sku, status = excluded.status, proposed = excluded.proposed, reasons = excluded.reasons, updated_at = now();
  update public.shopify_fields_state t set last_id = greatest(t.last_id, (s->>'last_id')::bigint), seen = t.seen + (s->>'seen')::int, filled = t.filled + (s->>'filled')::int,
         skipped = t.skipped + (s->>'skipped')::int, remaining = (s->>'remaining')::int where t.id;
  if (s->>'filled')::int > 0 then
    insert into public.shopify_fields_days as d (day, seen, filled) values ((now() at time zone 'America/Chicago')::date, (s->>'seen')::int, (s->>'filled')::int)
    on conflict (day) do update set seen = d.seen + excluded.seen, filled = d.filled + excluded.filled;
  end if;
end $$;
