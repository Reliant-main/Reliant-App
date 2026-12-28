-- HELD, not live. Fulfillment shows giveaways like purchases: the winner's cubby, buyer number and the time they won,
-- in the order things happened in the show. Apply first (the current page keeps working with it), then merge the branch.
-- Only when no show is running.
set lock_timeout = '5s';

-- Giveaways marked Complete (purchases keep using ful_done). ref: 'n' + giveaways.id, or 'u' + used_giveaways.id.
create table if not exists public.ful_gifts_done (
  ref text primary key,
  done_at timestamptz not null default now(),
  done_by text default current_staff_name()
);
alter table public.ful_gifts_done enable row level security;
revoke all on public.ful_gifts_done from anon, authenticated;

create or replace function public.ful_set_gifts_done(p_refs text[], p_done boolean)
 returns integer language plpgsql security definer set search_path to 'public'
as $function$
declare n integer;
begin
  if not has_role('operator') then raise exception 'Sign in as an operator, manager or owner'; end if;
  if p_done then
    insert into ful_gifts_done (ref)
      select 'n' || g.id from giveaways g where 'n' || g.id = any(p_refs)
      union select 'u' || u.id from used_giveaways u where 'u' || u.id = any(p_refs)
    on conflict (ref) do nothing;
  else
    delete from ful_gifts_done where ref = any(p_refs);
  end if;
  get diagnostics n = row_count;
  return n;
end $function$;

create or replace function public.ful_gifts_done_list(p_shows integer[])
 returns jsonb language plpgsql stable security definer set search_path to 'public'
as $function$
begin
  if not has_role('operator') then raise exception 'Sign in as an operator, manager or owner'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('ref', d.ref, 'at', d.done_at, 'by', coalesce(d.done_by, ''))), '[]'::jsonb)
          from ful_gifts_done d
          where d.ref in (select 'n' || g.id from giveaways g where g.show_id = any(p_shows)
                          union all select 'u' || u.id from used_giveaways u where u.show_id = any(p_shows)));
end $function$;
revoke all on function public.ful_set_gifts_done(text[], boolean), public.ful_gifts_done_list(integer[]) from public, anon;
grant execute on function public.ful_set_gifts_done(text[], boolean), public.ful_gifts_done_list(integer[]) to authenticated, service_role;

-- Same as before, plus: 'ot' (the platform's order time) on each sale, and 'gifts' (every giveaway ticket in the picked shows).
create or replace function public.ful_cubbies(p_shows integer[])
 returns jsonb language plpgsql stable security definer set search_path to 'public'
as $function$
begin
  if not has_role('operator') then raise exception 'Sign in as an operator, manager or owner'; end if;
  return jsonb_build_object(
    'streams', (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'plat', l.platform_code, 'start', coalesce(l.cubby_start, (select x.cubby_start from shows x where x.id = l.reliant_show_id)), 'at', l.created_at,
                  'buyers', (select count(*) from live_buyers b where b.live_show_id = l.id),
                  'last', cubby_at(coalesce(l.cubby_start, (select x.cubby_start from shows x where x.id = l.reliant_show_id)), (select max(b.buyer_number) from live_buyers b where b.live_show_id = l.id))) order by l.created_at), '[]'::jsonb)
                from live_shows l
                where l.id in (select distinct x.live_show_id from sales s join live_sales x on x.id = s.live_sale_id where s.show_id = any(p_shows))),
    'sales', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'stream', x.live_show_id, 'buyer', b.buyer_number, 'ot', x.order_created_at,
                  'cubby', cubby_at(coalesce(l.cubby_start, (select x.cubby_start from shows x where x.id = l.reliant_show_id)), b.buyer_number))), '[]'::jsonb)
              from sales s join live_sales x on x.id = s.live_sale_id join live_shows l on l.id = x.live_show_id
              left join live_buyers b on b.id = x.live_buyer_id
              where s.show_id = any(p_shows)),
    'gifts', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'stream', x.live_show_id, 'buyer', b.buyer_number, 'user', coalesce(b.username, b.display_name, ''),
                  'dname', coalesce(b.display_name, ''), 'at', coalesce(x.order_created_at, x.received_at),
                  'cubby', cubby_at(coalesce(l.cubby_start, (select y.cubby_start from shows y where y.id = l.reliant_show_id)), b.buyer_number))), '[]'::jsonb)
              from live_sales x join live_shows l on l.id = x.live_show_id left join live_buyers b on b.id = x.live_buyer_id
              where x.id in (
                select g.live_sale_id from giveaways g where g.show_id = any(p_shows) and g.live_sale_id is not null
                union select u.live_sale_id from used_giveaways u where u.show_id = any(p_shows) and u.live_sale_id is not null
                union select t.id from shows sh   -- waiting ones: the same shows ful_pending_gifts looks in
                  join live_shows ls on ls.platform_code = sh.platform_code and not ls.is_practice
                   and (ls.reliant_show_id = sh.id or (ls.reliant_show_id is null and (ls.created_at at time zone 'America/Chicago')::date = sh.show_date))
                  join live_sales t on t.live_show_id = ls.id and t.transaction_type = 'giveaway'
                  where sh.id = any(p_shows))),
    'sections', (select coalesce(jsonb_agg(jsonb_build_object('letter', letter, 'size', size) order by position), '[]'::jsonb) from cubby_sections));
end $function$;
reset lock_timeout;

-- To undo: put back the earlier ful_cubbies (db history), then
-- drop function public.ful_set_gifts_done(text[], boolean), public.ful_gifts_done_list(integer[]); drop table public.ful_gifts_done;
