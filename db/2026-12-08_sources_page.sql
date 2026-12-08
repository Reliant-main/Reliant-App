-- Used Books > Sources: owners and managers add and edit book sources themselves (applied 2026-12-08)
-- A source (used_sources) is where books come from: its cost per book, or a consignor's share.
-- Every source also needs a load (loads) so the scanning stations can pick it; source_save makes one if there's none.

create or replace function public.sources_admin()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not is_staff() then raise exception 'Sign in with a staff account'; end if;
  return jsonb_build_object(
    'manager', is_manager(),
    'sources', (select coalesce(jsonb_agg(jsonb_build_object(
        'code', us.code, 'name', us.name, 'cost', us.cost_per_book, 'share', us.consignor_share,
        'active', us.active, 'notes', coalesce(us.notes, ''),
        'loads', (select count(*) from loads l where l.source_code = us.code),
        'sold', (select count(*) from sales s join loads l on l.id = s.load_id where l.source_code = us.code and s.status = 'sold'))
      order by us.active desc, us.name), '[]') from used_sources us)
  );
end $$;

create or replace function public.source_save(p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_new   boolean := coalesce((p->>'new')::boolean, false);
  v_name  text    := nullif(trim(coalesce(p->>'name', '')), '');
  v_code  text    := upper(nullif(trim(coalesce(p->>'code', '')), ''));
  v_share numeric := nullif(p->>'share', '')::numeric;
  v_cost  numeric := nullif(p->>'cost', '')::numeric;
  v_notes text    := nullif(trim(coalesce(p->>'notes', '')), '');
  v_act   boolean := coalesce((p->>'active')::boolean, true);
  old     record;
begin
  if not is_manager() then raise exception 'Only an owner or manager can add or change sources'; end if;
  if v_name is null then raise exception 'Type the source''s name'; end if;
  if length(v_name) > 60 then raise exception 'Keep the name under 60 characters'; end if;
  if v_share is not null then
    if v_share > 1 then v_share := v_share / 100; end if;          -- accept 50 or 0.5
    if v_share <= 0 or v_share >= 1 then raise exception 'A consignor''s share has to be between 1%% and 99%%'; end if;
    v_share := round(v_share, 4);
    v_cost := 0;                                                    -- consignment: the share is the cost, set on each sale
  else
    if v_cost is null or v_cost < 0 or v_cost > 500 then raise exception 'Type the cost per book ($0 or more)'; end if;
    v_cost := round(v_cost, 4);
  end if;

  if v_new then
    if v_code is null then
      v_code := left(trim(both '-' from regexp_replace(upper(v_name), '[^A-Z0-9]+', '-', 'g')), 16);
    end if;
    v_code := regexp_replace(v_code, '[^A-Z0-9-]+', '-', 'g');
    if v_code = '' then raise exception 'Type a short code using letters and numbers'; end if;
    if exists (select 1 from used_sources where lower(code) = lower(v_code)) then raise exception 'The code % is already used. Pick another.', v_code; end if;
    if exists (select 1 from used_sources where lower(name) = lower(v_name)) then raise exception 'There''s already a source called %', v_name; end if;
    insert into used_sources (code, name, notes, cost_per_book, active, consignor_share)
    values (v_code, v_name, v_notes, v_cost, v_act, v_share);
  else
    select * into old from used_sources where code = v_code;
    if old.code is null then raise exception 'That source wasn''t found'; end if;
    if exists (select 1 from used_sources where lower(name) = lower(v_name) and code <> v_code) then raise exception 'There''s already a source called %', v_name; end if;
    update used_sources set name = v_name, notes = v_notes, cost_per_book = v_cost, active = v_act, consignor_share = v_share where code = v_code;
    -- keep the loads this page made in step with the source
    update loads set name = v_name || case when v_share is not null then ' (consignment)' else '' end, fixed_cost_per_book = v_cost
     where source_code = v_code and notes like 'Made on the Sources page%';
  end if;

  if not exists (select 1 from loads where source_code = v_code) then
    insert into loads (name, source_code, fixed_cost_per_book, notes)
    values (v_name || case when v_share is not null then ' (consignment)' else '' end, v_code, v_cost,
            'Made on the Sources page' || case when v_share is not null then '. Consignment: cost is the consignor''s share, set on each sale.' else '.' end);
  end if;

  return jsonb_build_object('code', v_code);
end $$;

revoke all on function public.sources_admin() from public, anon;
revoke all on function public.source_save(jsonb) from public, anon;
grant execute on function public.sources_admin() to authenticated;
grant execute on function public.source_save(jsonb) to authenticated;
