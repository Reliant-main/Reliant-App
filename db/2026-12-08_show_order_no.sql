-- Per-show order number (1, 2, 3 ...) printed in the chit's bottom-right corner. Applied Dec 8, 2026.
-- live_sales.show_order_no: backfilled for every existing sale; new sales get the next number for their show
-- (trigger live_sales_order_no). reader_panel now returns it as "order" for the sidebar's "Print another chit".
alter table public.live_sales add column if not exists show_order_no integer;
update public.live_sales s set show_order_no = q.n
from (select id, row_number() over (partition by live_show_id order by coalesce(order_created_at, received_at), id) n
      from public.live_sales where live_show_id is not null) q
where q.id = s.id and s.show_order_no is null;
create unique index if not exists live_sales_show_order_no_uq on public.live_sales (live_show_id, show_order_no) where show_order_no is not null;
create or replace function public.live_sales_assign_order_no() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  if new.live_show_id is null then return new; end if;
  if tg_op = 'UPDATE' and new.live_show_id is not distinct from old.live_show_id and new.show_order_no is not null then return new; end if;
  perform pg_advisory_xact_lock(hashtext('live_sales_order_no'), new.live_show_id::int);
  select coalesce(max(show_order_no), 0) + 1 into new.show_order_no from public.live_sales where live_show_id = new.live_show_id and id <> new.id;
  return new;
end $$;
drop trigger if exists live_sales_order_no on public.live_sales;
create trigger live_sales_order_no before insert or update of live_show_id on public.live_sales
for each row execute function public.live_sales_assign_order_no();
-- reader_panel: same as before plus 'order', s.show_order_no in each sale (see the live database for the full body)
