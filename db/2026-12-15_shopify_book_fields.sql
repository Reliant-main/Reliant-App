-- Applied 2026-12-15; the cron.schedule timer at the end was turned on 2026-12-16 (owner approved, shows included).
-- Shopify book fields: progress, review list, and the 5-minute start signal for the shopify-fields function.
-- Starts in mode 'off'. Adds new tables only; no existing table, show or sale is touched.
create extension if not exists pg_net;

create table if not exists public.shopify_fields_state (
  id boolean primary key default true check (id),
  mode text not null default 'off' check (mode in ('off','preview','write')),
  last_id bigint not null default 0,               -- starts at the beginning: the first 100 (done by hand 2026-12-15) only get their blanks filled
  remaining integer default 0,                     -- how many more listings it may do; null = no limit
  seen bigint not null default 0, filled bigint not null default 0, skipped bigint not null default 0,
  running_since timestamptz, last_run timestamptz, last_error text
);
insert into public.shopify_fields_state default values on conflict do nothing;

create table if not exists public.shopify_fields_items (
  product_id bigint primary key, title text, sku text,
  status text not null check (status in ('preview','review','done')),
  proposed jsonb not null, reasons text[] not null default '{}', updated_at timestamptz not null default now()
);
alter table public.shopify_fields_state enable row level security;
alter table public.shopify_fields_items enable row level security;
create policy owners_read on public.shopify_fields_state for select using (is_owner());
create policy owners_change on public.shopify_fields_state for update using (is_owner()) with check (is_owner());
create policy owners_all on public.shopify_fields_items for all using (is_owner()) with check (is_owner());
revoke all on public.shopify_fields_state, public.shopify_fields_items from anon, authenticated;
grant select, update on public.shopify_fields_state to authenticated;
grant select, insert, update, delete on public.shopify_fields_items to authenticated;
grant all on public.shopify_fields_state, public.shopify_fields_items to service_role;

select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'shopify_fields_key')
 where not exists (select 1 from vault.secrets where name = 'shopify_fields_key');

create or replace function public.shopify_fields_key_ok(k text) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from vault.decrypted_secrets where name = 'shopify_fields_key' and length(k) = 64 and decrypted_secret = k) $$;

create or replace function public.shopify_fields_claim() returns jsonb language sql security definer set search_path = '' as $$
  update public.shopify_fields_state s set running_since = now(), last_run = now()
   where s.mode <> 'off' and (s.remaining is null or s.remaining > 0) and (s.running_since is null or s.running_since < now() - interval '10 minutes')
  returning jsonb_build_object('mode', s.mode, 'last_id', s.last_id, 'remaining', s.remaining) $$;

create or replace function public.shopify_fields_save(items jsonb, s jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.shopify_fields_items (product_id, title, sku, status, proposed, reasons)
  select (i->>'product_id')::bigint, i->>'title', i->>'sku', i->>'status', i->'proposed', array(select jsonb_array_elements_text(i->'reasons'))
    from jsonb_array_elements(items) i
  on conflict (product_id) do update set title = excluded.title, sku = excluded.sku, status = excluded.status, proposed = excluded.proposed, reasons = excluded.reasons, updated_at = now();
  update public.shopify_fields_state t set last_id = greatest(t.last_id, (s->>'last_id')::bigint), seen = t.seen + (s->>'seen')::int, filled = t.filled + (s->>'filled')::int,
         skipped = t.skipped + (s->>'skipped')::int, remaining = (s->>'remaining')::int where t.id;
end $$;

create or replace function public.shopify_fields_release(err text) returns void language sql security definer set search_path = '' as $$
  update public.shopify_fields_state set running_since = null, last_error = err where id $$;

revoke all on function public.shopify_fields_key_ok(text), public.shopify_fields_claim(), public.shopify_fields_save(jsonb, jsonb), public.shopify_fields_release(text) from public, anon, authenticated;
grant execute on function public.shopify_fields_key_ok(text), public.shopify_fields_claim(), public.shopify_fields_save(jsonb, jsonb), public.shopify_fields_release(text) to service_role;

select cron.schedule('shopify-book-fields', '*/5 * * * *', $cron$
  select net.http_post(url := 'https://vmpysxfmfyvwheqbuicj.supabase.co/functions/v1/shopify-fields', body := '{}'::jsonb, timeout_milliseconds := 145000,
    headers := jsonb_build_object('content-type', 'application/json', 'x-run-key', (select decrypted_secret from vault.decrypted_secrets where name = 'shopify_fields_key')))
  where exists (select 1 from public.shopify_fields_state where mode <> 'off' and (remaining is null or remaining > 0)) $cron$);

-- To take it all back: select cron.unschedule('shopify-book-fields'); then drop the two tables and four functions above.
