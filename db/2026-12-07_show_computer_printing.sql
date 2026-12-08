-- Show computers print their own sale chits (Page Reader 0.8.0), studios on shows, and one claim per chit.
-- Additive only: new columns and one new function. Nothing existing changes.

alter table public.live_shows add column if not exists studio text;          -- Studio 1 / Studio 2 (from the show computer)
alter table public.page_reader_status add column if not exists studio text;
alter table public.page_reader_status add column if not exists print_on boolean;     -- this show computer prints chits
alter table public.page_reader_status add column if not exists printer_ok boolean;   -- its chit printer program answered
alter table public.page_reader_status add column if not exists printer_name text;

-- The Ticket System's backup printer claims a chit before printing it; only the first claim wins,
-- so the show computer and a backup printer never both print the same chit.
create or replace function public.live_claim_chit(p_sale bigint, p_kind text)
returns boolean
language plpgsql
security definer
set search_path to 'public'
as $$
declare n int;
begin
  if not has_role('operator') then raise exception 'Your account can''t log show sales.'; end if;
  if p_kind = 'title' then
    update live_sales set title_chit_printed_at = now() where id = p_sale and title_chit_printed_at is null;
  else
    update live_sales set chit_printed_at = now() where id = p_sale and chit_printed_at is null;
  end if;
  get diagnostics n = row_count;
  return n > 0;
end $$;
revoke all on function public.live_claim_chit(bigint, text) from public, anon;
grant execute on function public.live_claim_chit(bigint, text) to authenticated;
