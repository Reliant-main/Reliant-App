-- Second try for books on the Shopify list that were filled while Google's daily allowance was used up.
-- checked_at: when both book sites last answered for this book. Empty = worth asking again.
alter table public.shopify_fields_items add column if not exists checked_at timestamptz;
alter table public.shopify_fields_state add column if not exists again_left integer default 0;   -- how many more second tries; null = no limit, 0 = off
-- Google was answering for everything except Dec 16 4:40 PM to Dec 17 7:00 AM Central.
update public.shopify_fields_items set checked_at = updated_at where checked_at is null and (updated_at < '2026-12-16T22:40Z' or updated_at > '2026-12-17T13:00Z');

create or replace function public.shopify_fields_save(items jsonb, s jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.shopify_fields_items (product_id, title, sku, status, proposed, reasons, checked_at)
  select (i->>'product_id')::bigint, i->>'title', i->>'sku', i->>'status', i->'proposed', array(select jsonb_array_elements_text(i->'reasons')), case when (i->>'checked')::boolean is not false then now() end
    from jsonb_array_elements(items) i
  on conflict (product_id) do update set title = excluded.title, sku = excluded.sku, status = excluded.status, proposed = excluded.proposed, reasons = excluded.reasons, checked_at = excluded.checked_at, updated_at = now();
  update public.shopify_fields_state t set last_id = greatest(t.last_id, (s->>'last_id')::bigint), seen = t.seen + (s->>'seen')::int, filled = t.filled + (s->>'filled')::int,
         skipped = t.skipped + (s->>'skipped')::int, remaining = (s->>'remaining')::int where t.id;
  if (s->>'filled')::int > 0 then
    insert into public.shopify_fields_days as d (day, seen, filled) values ((now() at time zone 'America/Chicago')::date, (s->>'seen')::int, (s->>'filled')::int)
    on conflict (day) do update set seen = d.seen + excluded.seen, filled = d.filled + excluded.filled;
  end if;
end $$;

create or replace function public.shopify_fields_again_next(n integer) returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('product_id', i.product_id, 'proposed', i.proposed, 'reasons', i.reasons)), '[]') from (
    select * from public.shopify_fields_items where status = 'review' and checked_at is null and proposed ? 'isbn' and reasons && array['NEEDS AUTHOR', 'NEEDS GENRE']
     order by product_id limit least(n, (select coalesce(again_left, n) from public.shopify_fields_state where id))) i $$;

-- Updates only rows still on the list, so a book the owner answers in the meantime stays answered. Books with nothing left to check come off.
create or replace function public.shopify_fields_again_save(items jsonb, gone bigint[]) returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.shopify_fields_items t where t.status = 'review' and (t.product_id = any(gone)
     or t.product_id in (select (i->>'product_id')::bigint from jsonb_array_elements(items) i where jsonb_array_length(i->'reasons') = 0));
  update public.shopify_fields_items t set proposed = i->'proposed', reasons = array(select jsonb_array_elements_text(i->'reasons')), checked_at = now(), updated_at = now()
    from jsonb_array_elements(items) i where t.product_id = (i->>'product_id')::bigint and t.status = 'review';
  update public.shopify_fields_state set again_left = greatest(0, again_left - jsonb_array_length(items) - cardinality(gone)) where id and again_left is not null;   -- greatest() ignores nulls: null must stay null
end $$;
revoke all on function public.shopify_fields_save(jsonb, jsonb), public.shopify_fields_again_next(integer), public.shopify_fields_again_save(jsonb, bigint[]) from public, anon, authenticated;
grant execute on function public.shopify_fields_save(jsonb, jsonb), public.shopify_fields_again_next(integer), public.shopify_fields_again_save(jsonb, bigint[]) to service_role;
