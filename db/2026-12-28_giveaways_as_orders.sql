-- Applied 2026-12-29 (migration giveaways_as_orders_2026_12_29), with no show running. Fulfillment shows giveaways like purchases: the winner's cubby, buyer number and the time they won,
-- in the order things happened in the show.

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

-- Which App show a giveaway was won in, when one stream ran several (e.g. 12/24 used Shows 2-3, then new Show 4):
-- the show most recently started when it was won. Used shows give used books and new shows give new books (Rico, 12/29).
create index if not exists sales_live_sale_id_idx on public.sales (live_sale_id) where live_sale_id is not null;

create or replace function public.live_stream_shows(p_stream bigint)
 returns table(show_id integer, started timestamptz) language sql stable security definer set search_path to 'public'
as $function$
  with c as (
    select l.reliant_show_id as id, null::timestamptz as first_sale from live_shows l where l.id = p_stream and l.reliant_show_id is not null
    union all
    select s.show_id, min(coalesce(x.order_created_at, x.received_at)) from live_sales x join sales s on s.live_sale_id = x.id where x.live_show_id = p_stream group by s.show_id)
  select sh.id, coalesce((select to_timestamp((d.data->>'startedAt')::numeric / 1000) from live_docs d where d.path = 'shows/' || sh.spotlight_id), min(c.first_sale))
    from c join shows sh on sh.id = c.id group by sh.id, sh.spotlight_id
$function$;
revoke all on function public.live_stream_shows(bigint) from public, anon, authenticated;
grant execute on function public.live_stream_shows(bigint) to service_role;

create or replace function public.ful_pending_gifts(p_show integer)
 returns jsonb language sql stable security definer set search_path to 'public'
as $function$
  with streams as materialized (   -- streams this show ran on; a stream not linked to any show counts for that day's shows
    select l.id, (select jsonb_agg(jsonb_build_object('s', t.show_id, 'at', t.started)) from live_stream_shows(l.id) t) as sh
      from live_shows l join shows p on p.id = p_show and l.platform_code = p.platform_code and not l.is_practice
     where l.reliant_show_id = p_show
        or l.id in (select x.live_show_id from sales s join live_sales x on x.id = s.live_sale_id where s.show_id = p_show)
        or (l.reliant_show_id is null and (l.created_at at time zone 'America/Chicago')::date = p.show_date))
  select coalesce(jsonb_agg(jsonb_build_object('id', ls.id, 'user', coalesce(b.username, b.display_name, 'Unknown'), 'buyer', b.buyer_number,
           'time', to_char(coalesce(ls.order_created_at, ls.received_at) at time zone 'America/Chicago', 'FMHH12:MI AM'),
           'prize', coalesce(ls.raw->>'item_title', ''), 'show', p_show) order by ls.received_at), '[]')
  from streams st
  join live_sales ls on ls.live_show_id = st.id and ls.transaction_type = 'giveaway' and coalesce(ls.status, '') <> 'cancelled'
  left join live_buyers b on b.id = ls.live_buyer_id
  where (st.sh is null or p_show = (
          select (e->>'s')::integer from jsonb_array_elements(st.sh) e
           order by ((e->>'at')::timestamptz <= coalesce(ls.order_created_at, ls.received_at)) desc nulls last,
                    case when (e->>'at')::timestamptz <= coalesce(ls.order_created_at, ls.received_at) then (e->>'at')::timestamptz end desc nulls last,
                    (e->>'at')::timestamptz limit 1))
    and not exists (select 1 from giveaways g where g.live_sale_id = ls.id)
    and not exists (select 1 from used_giveaways u where u.live_sale_id = ls.id)
$function$;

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
                union select (p->>'id')::bigint from unnest(p_shows) sid, jsonb_array_elements(ful_pending_gifts(sid)) p)),
    'sections', (select coalesce(jsonb_agg(jsonb_build_object('letter', letter, 'size', size) order by position), '[]'::jsonb) from cubby_sections));
end $function$;
reset lock_timeout;

-- To undo: put back the earlier ful_cubbies (db history), then
-- drop function public.ful_set_gifts_done(text[], boolean), public.ful_gifts_done_list(integer[]); drop table public.ful_gifts_done; drop function public.live_stream_shows(bigint) (after putting back the earlier ful_pending_gifts).
