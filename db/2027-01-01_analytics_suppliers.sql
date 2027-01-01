-- Analytics > Overview > New: margin and average cost by supplier.
-- NOT APPLIED YET: run this before merging the supplier-margins branch. It only adds two functions; no data changes.
-- New-book sales don't record a supplier, so each sale is matched to the shipments received for that ISBN, oldest first
-- (giveaways use up copies too). Catch-all / manual entries (supplier OTHER) mean "no purchase record".
-- est = true when the match is a best guess: more copies sold than received, the matched shipment is dated after the
-- sale, or the title was ordered but nothing was checked in.

create or replace function app.sale_suppliers()
returns table (sale_id bigint, supplier text, est boolean)
language sql stable set search_path = public as $$
  with rc as materialized (
    select ol.isbn, o.supplier_code sup, r.received_on d, r.id,
           sum(r.qty) over w - r.qty lo, sum(r.qty) over w hi,
           lead(r.received_on) over w nxt
    from receipts r join order_lines ol on ol.id = r.order_line_id join orders o on o.id = ol.order_id
    where r.qty > 0
    window w as (partition by ol.isbn order by r.received_on, r.id)),
  one as materialized (select isbn, count(distinct sup) n, min(sup) sup from rc group by 1),
  ord as materialized (select ol.isbn, count(distinct o.supplier_code) n, min(o.supplier_code) sup
          from order_lines ol join orders o on o.id = ol.order_id group by 1),
  ev as (
    select s.id sale_id, null::bigint gid, s.isbn, sh.show_date d, s.logged_at t, 1 q
    from sales s join shows sh on sh.id = s.show_id
    where s.stock_type = 'new' and s.status = 'sold'
    union all
    select null, g.id, g.isbn, g.given_on, null, g.qty from giveaways g where g.isbn is not null and g.qty > 0),
  e as materialized (select ev.*, sum(q) over (partition by isbn order by d, t nulls last, sale_id nulls last, gid) pos from ev)
  select e.sale_id,
         nullif(case when one.n = 1 then one.sup
                     when one.n > 1 then case when a.d <= e.d then a.sup else coalesce(l.sup, a.sup) end
                     when ord.n = 1 then ord.sup end, 'OTHER'),
         case when one.n = 1 then false
              when one.n > 1 then coalesce(a.d > e.d, true)
              else coalesce(ord.n = 1 and ord.sup <> 'OTHER', false) end
  from e
  left join one on one.isbn = e.isbn
  left join ord on ord.isbn = e.isbn
  left join rc a on one.n > 1 and a.isbn = e.isbn and e.pos > a.lo and e.pos <= a.hi
  left join rc l on one.n > 1 and l.isbn = e.isbn and l.d <= e.d and (l.nxt is null or l.nxt > e.d)   -- newest shipment by then
  where e.sale_id is not null
$$;
revoke all on function app.sale_suppliers() from public, anon, authenticated;

-- { supplier name: { s: [sale ids], e: [sale ids that are best guesses] } }; sales with no purchase record are left out.
create or replace function public.analytics_suppliers()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_manager() then raise exception 'Analytics is for owners and managers'; end if;
  return (select coalesce(jsonb_object_agg(name, jsonb_build_object('s', s, 'e', e)), '{}') from (
    select coalesce(su.name, x.supplier) name,
           coalesce(jsonb_agg(x.sale_id) filter (where not x.est), '[]') s,
           coalesce(jsonb_agg(x.sale_id) filter (where x.est), '[]') e
    from app.sale_suppliers() x left join suppliers su on su.code = x.supplier
    where x.supplier is not null group by 1) q);
end $$;
revoke all on function public.analytics_suppliers() from public, anon;
grant execute on function public.analytics_suppliers() to authenticated;
