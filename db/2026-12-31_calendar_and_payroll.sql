-- HELD: Executive calendar (repeats, one-date changes, hosts, payments) and Payroll. Apply only at go-live.
-- Everything here is owners only. Nothing existing is removed; exec_events and exec_event_done gain columns.

-- ============ 1. Hosts, pay rates, payroll settings ============
create table public.pay_hosts (
  id integer generated always as identity primary key,
  name text not null check (length(trim(name)) between 1 and 80),
  staff_id uuid references public.staff(id),
  color text not null default '#3987e5' check (color ~ '^#[0-9a-fA-F]{6}$'),
  active boolean not null default true,
  notes text,
  created_at timestamptz not null default now()
);
create unique index pay_hosts_name on public.pay_hosts (lower(trim(name)));

create table public.pay_rates (
  id integer generated always as identity primary key,
  host_id integer not null references public.pay_hosts(id),
  starts_on date not null,
  pay_type text not null check (pay_type in ('hourly','percent','none')),
  hourly_rate numeric(8,2) check (hourly_rate > 0 and hourly_rate < 1000),
  percent numeric(5,2) check (percent > 0 and percent <= 100),
  created_by_name text default current_staff_name(),
  created_at timestamptz not null default now(),
  unique (host_id, starts_on),
  check ((pay_type = 'hourly') = (hourly_rate is not null)),
  check ((pay_type = 'percent') = (percent is not null))
);

create table public.pay_settings (
  id smallint primary key default 1 check (id = 1),
  week_starts smallint not null default 0 check (week_starts between 0 and 6),   -- 0 Sunday
  setup_before smallint not null default 0 check (setup_before between 0 and 240),
  setup_after smallint not null default 0 check (setup_after between 0 and 240),
  setup_confirmed boolean not null default false,
  business_name text not null default 'Reliant Distribution'
);
insert into public.pay_settings (id) values (1);

-- ============ 2. Calendar ============
alter table public.exec_events
  add column repeat_every smallint not null default 1 check (repeat_every between 1 and 12),
  add column repeat_days smallint[] check (repeat_days <@ array[0,1,2,3,4,5,6]::smallint[] and cardinality(repeat_days) > 0),
  add column studio text;
alter table public.exec_event_done
  add column paid_on date,
  add column paid_amount numeric(12,2) check (paid_amount >= 0);

create table public.exec_event_hosts (
  event_id bigint not null references public.exec_events(id) on delete cascade,
  host_id integer not null references public.pay_hosts(id),
  primary key (event_id, host_id)
);
-- one date of a repeating event moved, changed or canceled. A blank column means "same as the series".
create table public.exec_event_changes (
  event_id bigint not null references public.exec_events(id) on delete cascade,
  occ_date date not null,
  canceled boolean not null default false,
  new_date date, start_time time, end_time time,
  title text, platform_code text references public.platforms(code), studio text, amount numeric, notes text,
  hosts integer[],
  changed_by_name text default current_staff_name(),
  changed_at timestamptz not null default now(),
  primary key (event_id, occ_date)
);

create or replace function public.exec_occurs(e public.exec_events, d date) returns boolean
language sql immutable set search_path = public as $$
  select d >= e.start_date and (e.repeat = 'none' or e.repeat_until is null or d <= e.repeat_until) and case e.repeat
    when 'none' then d = e.start_date
    when 'weekly' then extract(dow from d)::smallint = any(coalesce(e.repeat_days, array[extract(dow from e.start_date)::smallint]))
      and (((d - extract(dow from d)::int) - (e.start_date - extract(dow from e.start_date)::int)) / 7) % e.repeat_every = 0
    when 'monthly' then ((extract(year from d) - extract(year from e.start_date)) * 12 + extract(month from d) - extract(month from e.start_date))::int % e.repeat_every = 0
      and extract(day from d) = least(extract(day from e.start_date), extract(day from date_trunc('month', d) + interval '1 month - 1 day'))
    when 'yearly' then (extract(year from d) - extract(year from e.start_date))::int % e.repeat_every = 0
      and extract(month from d) = extract(month from e.start_date)
      and extract(day from d) = least(extract(day from e.start_date), extract(day from date_trunc('month', d) + interval '1 month - 1 day'))
  end $$;

-- every date an event falls on between two days, with one-date changes applied. occ = the original date (its key).
create or replace function public.exec_calendar(p_from date, p_to date)
returns table (event_id bigint, occ date, day date, end_day date, start_time time, end_time time, title text, category text, color text,
  platform_code text, studio text, amount numeric, money_dir text, significant boolean, repeat text, remind_days smallint, notes text,
  hosts integer[], canceled boolean, changed boolean, done boolean, paid_on date, paid_amount numeric)
language sql stable set search_path = public as $$
  with cand as (
    select e.id, d::date d from exec_events e, generate_series(p_from - coalesce(e.end_date - e.start_date, 0), p_to, interval '1 day') d
    union
    select c.event_id, c.occ_date from exec_event_changes c
      join exec_events e on e.id = c.event_id
      where c.new_date between p_from - coalesce(e.end_date - e.start_date, 0) and p_to
  )
  select e.id, k.d, x.day, x.day + coalesce(e.end_date - e.start_date, 0),
    coalesce(c.start_time, e.start_time), coalesce(c.end_time, e.end_time), coalesce(c.title, e.title), e.category, e.color,
    coalesce(c.platform_code, e.platform_code), coalesce(c.studio, e.studio), coalesce(c.amount, e.amount), e.money_dir, e.significant,
    e.repeat, e.remind_days, coalesce(c.notes, e.notes),
    coalesce(c.hosts, (select array_agg(h.host_id order by h.host_id) from exec_event_hosts h where h.event_id = e.id), '{}'),
    coalesce(c.canceled, false), c.event_id is not null and not c.canceled, dn.event_id is not null, dn.paid_on, dn.paid_amount
  from cand k join exec_events e on e.id = k.id
  left join exec_event_changes c on c.event_id = e.id and c.occ_date = k.d
  left join exec_event_done dn on dn.event_id = e.id and dn.occ_date = k.d
  cross join lateral (select coalesce(c.new_date, k.d) as day) x
  where exec_occurs(e, k.d) and x.day <= p_to and x.day + coalesce(e.end_date - e.start_date, 0) >= p_from
$$;

-- Save an event. scope: 'all' (or a new event), 'one' (only the date p_occ), 'later' (p_occ and every later date).
create or replace function public.exec_event_save(p_id bigint, p_occ date, p_scope text, p_row jsonb, p_hosts integer[])
returns bigint language plpgsql security definer set search_path = public as $$
declare e exec_events; n exec_events; v_id bigint; v_start date; v_cut date; h int[] := coalesce(p_hosts, '{}'); old_h int[];
begin
  if not is_owner() then raise exception 'Only an owner can change the calendar'; end if;
  n := jsonb_populate_record(null::exec_events, p_row);
  n.repeat := coalesce(n.repeat, 'none'); n.repeat_every := coalesce(n.repeat_every, 1);
  if nullif(trim(coalesce(n.title, '')), '') is null then raise exception 'Give it a title'; end if;
  if n.start_date is null then raise exception 'Pick a date'; end if;
  if n.category = 'show' and n.start_time is null then raise exception 'A show needs a start time'; end if;
  if n.repeat <> 'weekly' then n.repeat_days := null; end if;
  if n.repeat = 'none' then n.repeat_until := null; n.repeat_every := 1; end if;
  if p_id is not null then
    select * into e from exec_events where id = p_id for update;
    if e.id is null then raise exception 'That event was deleted. Refresh the calendar.'; end if;
    if p_scope = 'later' and (e.repeat = 'none' or p_occ <= (select min(d)::date from generate_series(e.start_date, e.start_date + 400, interval '1 day') d where exec_occurs(e, d::date))) then
      p_scope := 'all';
    end if;
    if p_scope = 'one' and e.repeat = 'none' then p_scope := 'all'; end if;
  end if;

  if p_id is not null and p_scope = 'one' then
    if not exec_occurs(e, p_occ) then raise exception 'That date isn''t part of this event any more. Refresh the calendar.'; end if;
    old_h := coalesce((select array_agg(host_id order by host_id) from exec_event_hosts where event_id = p_id), '{}');
    insert into exec_event_changes as c (event_id, occ_date, canceled, new_date, start_time, end_time, title, platform_code, studio, amount, notes, hosts, changed_by_name, changed_at)
    values (p_id, p_occ, false, nullif(n.start_date, p_occ), nullif(n.start_time, e.start_time), nullif(n.end_time, e.end_time),
      nullif(trim(n.title), e.title), nullif(n.platform_code, e.platform_code), nullif(n.studio, e.studio), nullif(n.amount, e.amount),
      nullif(coalesce(n.notes, ''), coalesce(e.notes, '')),
      case when (select coalesce(array_agg(u order by u), '{}') from unnest(h) u) is distinct from old_h then h end, current_staff_name(), now())
    on conflict (event_id, occ_date) do update set canceled = false, new_date = excluded.new_date, start_time = excluded.start_time, end_time = excluded.end_time,
      title = excluded.title, platform_code = excluded.platform_code, studio = excluded.studio, amount = excluded.amount, notes = excluded.notes,
      hosts = excluded.hosts, changed_by_name = excluded.changed_by_name, changed_at = now();
    return p_id;
  end if;

  -- the first date of a weekly event is the first chosen weekday on or after its start
  if n.repeat = 'weekly' and n.repeat_days is not null then
    select min(d)::date into v_start from generate_series(n.start_date, n.start_date + 6, interval '1 day') d where extract(dow from d)::smallint = any(n.repeat_days);
    n.start_date := coalesce(v_start, n.start_date);
  end if;
  if n.repeat_until is not null and n.repeat_until < n.start_date then raise exception 'The repeat ends before it starts'; end if;

  if p_id is not null and p_scope = 'later' then
    v_cut := least(p_occ, n.start_date);     -- moved earlier: the old series stops before the new one starts, so no date shows twice
    update exec_events set repeat_until = v_cut - 1, updated_by_name = current_staff_name() where id = p_id;
  end if;
  if p_id is null or p_scope = 'later' then
    insert into exec_events (title, category, color, platform_code, studio, start_date, end_date, start_time, end_time, amount, money_dir, significant,
      repeat, repeat_every, repeat_days, repeat_until, remind_days, notes)
    values (trim(n.title), coalesce(n.category, 'other'), n.color, n.platform_code, n.studio, n.start_date, n.end_date, n.start_time, n.end_time, n.amount, n.money_dir,
      coalesce(n.significant, false), n.repeat, n.repeat_every, n.repeat_days, n.repeat_until, n.remind_days, n.notes) returning id into v_id;
    if p_id is not null then     -- later one-date changes and paid marks follow the new series
      update exec_event_changes set event_id = v_id where event_id = p_id and occ_date >= v_cut;
      update exec_event_done set event_id = v_id where event_id = p_id and occ_date >= v_cut;
      delete from exec_events where id = p_id and repeat_until < start_date;
    end if;
  else
    v_id := p_id;
    update exec_events set title = trim(n.title), category = coalesce(n.category, 'other'), color = n.color, platform_code = n.platform_code, studio = n.studio,
      start_date = n.start_date, end_date = n.end_date, start_time = n.start_time, end_time = n.end_time, amount = n.amount, money_dir = n.money_dir,
      significant = coalesce(n.significant, false), repeat = n.repeat, repeat_every = n.repeat_every, repeat_days = n.repeat_days, repeat_until = n.repeat_until,
      remind_days = n.remind_days, notes = n.notes, updated_by_name = current_staff_name() where id = v_id;
    delete from exec_event_hosts where event_id = v_id;
  end if;
  insert into exec_event_hosts (event_id, host_id) select v_id, u from (select distinct unnest(h) u) q;
  return v_id;
end $$;

-- scope: 'one' cancels that date (it stays on the calendar, crossed out), 'later' ends the series the day before, 'all' deletes it.
create or replace function public.exec_event_remove(p_id bigint, p_occ date, p_scope text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_owner() then raise exception 'Only an owner can change the calendar'; end if;
  if p_scope = 'one' then
    insert into exec_event_changes (event_id, occ_date, canceled) values (p_id, p_occ, true)
    on conflict (event_id, occ_date) do update set canceled = true, changed_by_name = current_staff_name(), changed_at = now();
  elsif p_scope = 'later' then
    if p_occ <= (select start_date from exec_events where id = p_id) then delete from exec_events where id = p_id;
    else
      update exec_events set repeat_until = p_occ - 1, updated_by_name = current_staff_name() where id = p_id;
      delete from exec_event_changes where event_id = p_id and occ_date >= p_occ;
    end if;
  elsif p_scope = 'all' then delete from exec_events where id = p_id;
  else raise exception 'Unknown choice'; end if;
end $$;
-- puts a canceled or changed date back to the way the series has it
create or replace function public.exec_event_restore(p_id bigint, p_occ date) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_owner() then raise exception 'Only an owner can change the calendar'; end if;
  -- un-canceling keeps any earlier move; a second press clears the move too
  if exists (select 1 from exec_event_changes where event_id = p_id and occ_date = p_occ and canceled
      and num_nonnulls(new_date, start_time, end_time, title, platform_code, studio, amount, notes, hosts) > 0) then
    update exec_event_changes set canceled = false, changed_at = now(), changed_by_name = current_staff_name() where event_id = p_id and occ_date = p_occ;
  else delete from exec_event_changes where event_id = p_id and occ_date = p_occ; end if;
end $$;

-- ============ 3. What each show earned and how long it ran ============
-- Times come from the platform's own orders. Sales come from the App's show records; a stream the App has no show for is listed by itself.
create or replace function public.pay_show_figures(p_from date, p_to date)
returns table (ref text, show_id integer, name text, platform_code text, show_type text, work_date date, first_at timestamptz, last_at timestamptz,
  books bigint, sales numeric, fees numeric, net numeric, closed boolean, orders bigint, stream_sales numeric, max_gap integer, top_price numeric,
  running boolean, streams bigint[], sales_with_canceled numeric)
language sql stable security definer set search_path = public as $$
  with app as materialized (
    select s.id, s.name, s.platform_code p, s.show_type t, s.show_date, s.status = 'closed' closed,
      coalesce(to_timestamp((ld.data->>'startedAt')::numeric / 1000), f.f) st,
      coalesce(to_timestamp((ld.data->>'endedAt')::numeric / 1000), case when s.status = 'closed' or ld.path is null then f.l else now() end) en,
      ld.path is not null and ld.data->>'endedAt' is null and s.status <> 'closed' running, f.*
    from shows s
    left join live_docs ld on ld.path = 'shows/' || s.spotlight_id
    left join lateral (select min(x.logged_at) f, max(x.logged_at) l, count(*) filter (where x.status = 'sold') n,
        coalesce(sum(x.sale_price) filter (where x.status = 'sold'), 0) gross, coalesce(sum(x.sale_price), 0) all_gross,
        coalesce(sum(x.net_proceeds) filter (where x.status = 'sold'), 0) net
      from sale_figures x where x.show_id = s.id) f on true
    where not s.is_test and s.show_date between p_from - 1 and p_to + 1
  ), o as materialized (
    select v.id, v.live_show_id ls, ls.platform_code p, v.order_created_at t, coalesce(v.adj_price, v.subtotal, 0) amt,
      v.status not in ('cancelled', 'canceled', 'payment_failed', 'refunded') good, ls.reliant_show_id linked,
      dl.show_id direct
    from live_sales v join live_shows ls on ls.id = v.live_show_id
    left join (select s.live_sale_id, min(s.show_id) show_id from sales s join app a on a.id = s.show_id where s.live_sale_id is not null group by 1) dl on dl.live_sale_id = v.id
    where not ls.is_practice and v.transaction_type <> 'giveaway'
      and v.order_created_at >= ((p_from - 1)::timestamp at time zone 'America/Chicago') and v.order_created_at < ((p_to + 2)::timestamp at time zone 'America/Chicago')
  ), inwin as materialized (    -- the App show whose Book Spotlight window holds the order (the latest started, when shows ran back to back)
    select o.*, coalesce((select a.id from app a where a.id = o.direct),
      (select a.id from app a where a.p = o.p and o.t >= a.st and o.t <= a.en + interval '2 minutes' order by a.st desc limit 1)) sid from o
  ), touch as (select distinct ls, sid from inwin where sid is not null union select distinct o.ls, o.linked from o where o.linked is not null),
  early as materialized (                    -- orders from before Book Spotlight was opened, in the same stream
    select w.*, coalesce(w.sid, (select a.id from app a join touch k on k.sid = a.id and k.ls = w.ls
      where a.st > w.t and a.st - w.t < interval '4 hours' order by a.st limit 1)) sid2 from inwin w
  ), loose as (select ls, count(*) n, min(t) f from early where sid2 is null group by ls),
  placed as materialized (                   -- a few stray orders after the end stay with that stream's last show
    select e.*, coalesce(e.sid2, case when l.n < 5 then (select a.id from app a join touch k on k.sid = a.id and k.ls = e.ls where a.st <= e.t order by a.st desc limit 1) end) show
    from early e left join loose l on l.ls = e.ls
  ), g as (
    select show, case when show is null then ls end ls, min(t) f, max(t) l, count(*) n, sum(amt) filter (where good) amt, max(amt) filter (where good) top,
      count(*) filter (where good) good_n, max(gap) gap, array_agg(distinct ls) streams
    from (select *, extract(epoch from t - lag(t) over (partition by coalesce('s' || show, 'L' || ls) order by t, id))::int / 60 gap from placed) q group by 1, 2
  )
  select 's:' || a.id, a.id, a.name, a.p, a.t, a.show_date, coalesce(g.f, a.f), coalesce(g.l, a.l), a.n, a.gross, a.gross - round(a.net, 2), round(a.net, 2), a.closed,
    coalesce(g.n, 0), case when g.n is null then null else coalesce(g.amt, 0) end, g.gap, null::numeric, a.running, g.streams, a.all_gross
  from app a left join g on g.show = a.id
  where a.show_date between p_from and p_to and (a.n > 0 or g.n > 0 or a.running)
  union all
  select 'L:' || g.ls, null, 'Not in the App''s shows', ls.platform_code, null, (g.f at time zone 'America/Chicago' - interval '4 hours')::date, g.f, g.l,
    g.good_n, coalesce(g.amt, 0), z.fee, coalesce(g.amt, 0) - z.fee, null, g.n, null, g.gap, g.top, now() - g.l < interval '30 minutes', g.streams, null::numeric
  from g join live_shows ls on ls.id = g.ls
  cross join lateral (select round(coalesce(sum(o.amt * r.percent_fee + r.fixed_fee), 0), 2) fee from placed o
     join lateral (select fr.percent_fee, fr.fixed_fee from fee_rates fr where fr.platform_code = o.p and fr.starts_on <= (o.t at time zone 'America/Chicago')::date order by fr.starts_on desc limit 1) r on true
     where o.ls = g.ls and o.show is null and o.good) z
  where g.show is null and (g.f at time zone 'America/Chicago' - interval '4 hours')::date between p_from and p_to
$$;

-- ============ 4. Payroll records ============
create table public.pay_shows (       -- what an owner decided about a show, when it differs from the calendar
  ref text primary key check (ref ~ '^[sL]:[0-9]+$'),
  hosts_set boolean not null default false,
  excluded boolean not null default false,
  note text,
  ok_net numeric, ok_first timestamptz, ok_last timestamptz, ok_by text, ok_at timestamptz,   -- "Looks right", and the figures it was said about
  updated_by_name text default current_staff_name(), updated_at timestamptz not null default now()
);
create table public.pay_show_hosts (
  ref text not null references public.pay_shows(ref) on delete cascade,
  host_id integer not null references public.pay_hosts(id),
  hours numeric(5,2) check (hours between 0 and 24),
  share numeric(5,2) check (share between 0 and 100),
  primary key (ref, host_id)
);
create table public.pay_extras (
  id bigint generated always as identity primary key,
  week_start date not null, host_id integer not null references public.pay_hosts(id),
  label text not null check (length(trim(label)) between 1 and 120), amount numeric(10,2) not null check (amount <> 0),
  created_by_name text default current_staff_name(), created_at timestamptz not null default now()
);
create table public.pay_runs (
  id bigint generated always as identity primary key,
  week_start date not null, week_end date not null,
  approved_at timestamptz not null default now(), approved_by text not null default current_staff_name(),
  total numeric(12,2) not null, refs text[] not null, data jsonb not null,
  paid_on date, voided_at timestamptz, voided_by text, void_reason text
);
create unique index pay_runs_week on public.pay_runs (week_start) where voided_at is null;
create table public.pay_lines (
  id bigint generated always as identity primary key,
  run_id bigint not null references public.pay_runs(id),
  host_id integer not null references public.pay_hosts(id),
  kind text not null check (kind in ('show', 'adjust', 'extra')),
  ref text, work_date date, label text,
  pay_type text, hours numeric, rate numeric, percent numeric, share numeric, basis numeric, amount numeric(10,2) not null
);
create index pay_lines_run on public.pay_lines (run_id);
create index pay_lines_ref on public.pay_lines (ref);

create or replace function public.pay_approved(p_ref text) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from pay_runs where voided_at is null and p_ref = any(refs)) $$;

create or replace function public.pay_week_of(d date) returns date language sql stable security definer set search_path = public as $$
  select d - ((extract(dow from d)::int - (select week_starts from pay_settings where id = 1) + 7) % 7) $$;

-- one pay week: an approved week gives back exactly what was approved; any other week is worked out fresh.
create or replace function public.pay_week(p_day date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare w date; we date; st pay_settings; last_w date; first_w date; r pay_runs; items jsonb; adj jsonb; ext jsonb; miss jsonb; v_from date; hold jsonb; tot jsonb;
begin
  if not is_owner() then raise exception 'Payroll is for owner accounts only'; end if;
  select * into st from pay_settings where id = 1;
  w := pay_week_of(p_day); we := w + 6;
  select * into r from pay_runs where week_start = w and voided_at is null;
  if r.id is not null then
    return r.data || jsonb_build_object('run', jsonb_build_object('id', r.id, 'approved_at', r.approved_at, 'approved_by', r.approved_by, 'paid_on', r.paid_on,
      'latest', not exists (select 1 from pay_runs x where x.voided_at is null and x.week_start > r.week_start)));
  end if;
  select max(week_start), min(week_start) into last_w, first_w from pay_runs where voided_at is null;
  v_from := case when last_w is not null and w = last_w + 7 then greatest(first_w, w - 35) else w end;

  with fig as materialized (
    select f.*, f.work_date < w late from pay_show_figures(v_from - 1, we) f
  ), cal as materialized (
    select c.event_id, c.occ, c.day, c.title, c.platform_code, c.hosts, c.studio,
      (c.day + c.start_time) at time zone 'America/Chicago' s,
      (c.day + coalesce(c.end_time, c.start_time + interval '2 hours')::time + case when coalesce(c.end_time, c.start_time + interval '2 hours') <= c.start_time then interval '1 day' else interval '0' end) at time zone 'America/Chicago' e
    from exec_calendar(v_from - 2, we + 1) c where c.category = 'show' and not c.canceled and c.start_time is not null
  ), cand as (
    select f.ref, c.*, extract(epoch from least(f.last_at, c.e) - greatest(f.first_at, c.s)) ov, extract(epoch from greatest(f.last_at - f.first_at, interval '1 minute')) len
    from fig f join cal c on (c.platform_code is null or c.platform_code = f.platform_code) and f.first_at < c.e + interval '90 minutes' and f.last_at > c.s - interval '90 minutes'
  ), slot as (select distinct on (ref) * from cand order by ref, ov desc, s),
  clash as (select x.ref from cand x join slot s on s.ref = x.ref and (s.event_id, s.occ) <> (x.event_id, x.occ) where x.ov > x.len * 0.5 and x.hosts <> s.hosts group by x.ref),
  who as (
    select f.ref, h.host_id, h.hours, h.share, 'set' src from fig f join pay_shows p on p.ref = f.ref and p.hosts_set join pay_show_hosts h on h.ref = f.ref
    union all
    select s.ref, u, null, null, 'calendar' from slot s left join pay_shows p on p.ref = s.ref, unnest(s.hosts) u where not coalesce(p.hosts_set, false)
  ), rated as (
    select a.*, f.work_date, f.first_at - make_interval(mins => st.setup_before) s0, f.last_at + make_interval(mins => st.setup_after) e0, f.net, rt.pay_type, rt.hourly_rate, rt.percent, coalesce(p.excluded, false) excluded
    from who a join fig f on f.ref = a.ref left join pay_shows p on p.ref = a.ref
    left join lateral (select * from pay_rates x where x.host_id = a.host_id and x.starts_on <= f.work_date order by x.starts_on desc limit 1) rt on true
  ), timed as (    -- setup time between two back-to-back shows is counted once
    select q.*, coalesce(q.hours, round((greatest(0, extract(epoch from e0 - greatest(s0, coalesce(prev, s0)))) / 3600)::numeric, 2)) hrs,
      coalesce(q.share, round(100.0 / nullif(count(*) filter (where pay_type = 'percent') over (partition by ref), 0), 2)) shr
    from (select x.*, max(e0) filter (where not excluded) over (partition by host_id order by s0, e0, ref rows between unbounded preceding and 1 preceding) prev from rated x) q
  ), paid as (
    select t.*, case when excluded then 0 when pay_type = 'hourly' then round(hrs * hourly_rate, 2) when pay_type = 'percent' then round(net * percent / 100 * shr / 100, 2) when pay_type = 'none' then 0 end pay from timed t
  ), out as (
    select f.*, coalesce(p.excluded, false) excluded, p.note, p.ok_by, coalesce(p.hosts_set, false) hosts_set,
      p.ok_at is not null and p.ok_net = f.net and p.ok_first is not distinct from f.first_at and p.ok_last is not distinct from f.last_at ok,
      s.title slot_title, s.studio, s.s slot_start, s.e slot_end,
      coalesce((select jsonb_agg(jsonb_build_object('host_id', d.host_id, 'name', h.name, 'pay_type', d.pay_type, 'rate', d.hourly_rate, 'percent', d.percent, 'share', d.shr, 'hours', d.hrs,
        'hours_set', d.hours, 'share_set', d.share, 'src', d.src, 'pay', d.pay) order by h.name) from paid d join pay_hosts h on h.id = d.host_id where d.ref = f.ref), '[]') hosts,
      array_remove(array[
        case when f.running then 'running' end,
        case when not coalesce(p.excluded, false) and not exists (select 1 from paid d where d.ref = f.ref) then 'no_host' end,
        case when not coalesce(p.excluded, false) and exists (select 1 from paid d where d.ref = f.ref and d.pay_type is null) then 'no_rate' end], null) must,
      array_remove(array[
        case when f.show_id is not null and not f.closed and not f.running then 'open' end,
        case when f.show_id is null then 'not_logged' end,
        case when f.show_id is not null and f.orders = 0 then 'no_orders' end,
        case when f.stream_sales is not null and greatest(f.stream_sales - f.sales_with_canceled, f.sales - f.stream_sales) > greatest(10, f.sales * 0.01) then 'mismatch' end,
        case when f.max_gap >= 45 then 'gap' end,
        case when f.top_price > 200 then 'price' end,
        case when exists (select 1 from clash c where c.ref = f.ref) and not coalesce(p.hosts_set, false) then 'two_slots' end,
        case when f.show_id is not null and exists (select 1 from pay_runs x, unnest(f.streams) u where x.voided_at is null and 'L:' || u = any(x.refs)) then 'maybe_paid' end,
        case when f.last_at - f.first_at > interval '9 hours' then 'long' end], null) look
    from fig f left join pay_shows p on p.ref = f.ref left join slot s on s.ref = f.ref
    where f.work_date >= w or (f.late and f.work_date >= v_from and v_from < w and not pay_approved(f.ref))
  )
  select coalesce(jsonb_agg(jsonb_build_object('ref', ref, 'show_id', show_id, 'name', name, 'platform', platform_code, 'type', show_type, 'date', work_date, 'late', late,
      'first', first_at, 'last', last_at, 'books', books, 'sales', sales, 'fees', fees, 'net', net, 'stream_sales', stream_sales, 'gap', max_gap, 'top', top_price, 'excluded', excluded, 'note', note,
      'ok', ok, 'ok_by', ok_by, 'hosts_set', hosts_set, 'hosts', hosts, 'slot', case when slot_title is not null then jsonb_build_object('title', slot_title, 'start', slot_start, 'end', slot_end, 'studio', studio) end,
      'must', to_jsonb(must), 'look', case when ok then '[]'::jsonb else to_jsonb(look) end) order by first_at, ref), '[]') into items from out;

  select coalesce(jsonb_agg(jsonb_build_object('title', c.title, 'day', c.day, 'start', c.start_time, 'platform', c.platform_code, 'event_id', c.event_id, 'occ', c.occ, 'hosts', to_jsonb(c.hosts)) order by c.day, c.start_time), '[]') into miss
  from exec_calendar(w, we) c where c.category = 'show' and not c.canceled and c.start_time is not null
    and (c.day + c.start_time) at time zone 'America/Chicago' < now() - interval '3 hours'
    and not exists (select 1 from jsonb_array_elements(items) i where (c.platform_code is null or c.platform_code = i->>'platform')
      and (i->>'first')::timestamptz < ((c.day + coalesce(c.end_time, c.start_time + interval '2 hours')::time) at time zone 'America/Chicago') + case when c.end_time <= c.start_time then interval '1 day' else interval '0' end + interval '90 minutes'
      and (i->>'last')::timestamptz > ((c.day + c.start_time) at time zone 'America/Chicago') - interval '90 minutes');

  -- sales canceled or corrected after a week was approved: the difference goes in the next week
  adj := '[]';
  if last_w is not null and w = last_w + 7 then
    select coalesce(jsonb_agg(jsonb_build_object('host_id', q.host_id, 'name', h.name, 'ref', q.ref, 'show', s.name, 'date', s.show_date, 'platform', s.platform_code, 'percent', q.percent, 'share', q.share,
        'was', q.basis, 'now', n.net, 'pay', round((n.net - q.basis) * q.percent / 100 * q.share / 100, 2)) order by s.show_date), '[]') into adj
    from (select l.host_id, l.ref, sum(l.basis) basis, max(l.percent) percent, max(l.share) share from pay_lines l join pay_runs x on x.id = l.run_id and x.voided_at is null
        where l.pay_type = 'percent' and l.ref like 's:%' and l.kind in ('show', 'adjust') and x.week_start >= w - 91 group by 1, 2) q
    join shows s on s.id = substr(q.ref, 3)::int join pay_hosts h on h.id = q.host_id
    cross join lateral (select round(coalesce(sum(f.net_proceeds) filter (where f.status = 'sold'), 0), 2) net from sale_figures f where f.show_id = s.id) n
    where round((n.net - q.basis) * q.percent / 100 * q.share / 100, 2) <> 0;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'host_id', x.host_id, 'name', h.name, 'label', x.label, 'pay', x.amount) order by x.id), '[]') into ext
  from pay_extras x join pay_hosts h on h.id = x.host_id where x.week_start = w;

  select coalesce(jsonb_agg(jsonb_build_object('host_id', host_id, 'name', name, 'shows', n, 'hours', hrs, 'show_pay', sp, 'adjust', ap, 'extra', ep, 'total', sp + ap + ep) order by name), '[]') into tot
  from (select host_id, max(name) name, count(*) filter (where k = 's') n, coalesce(sum(hrs), 0) hrs, coalesce(sum(p) filter (where k = 's'), 0) sp,
      coalesce(sum(p) filter (where k = 'a'), 0) ap, coalesce(sum(p) filter (where k = 'e'), 0) ep
    from (select (h->>'host_id')::int host_id, h->>'name' name, 's' k, (h->>'hours')::numeric hrs, coalesce((h->>'pay')::numeric, 0) p from jsonb_array_elements(items) i, jsonb_array_elements(i->'hosts') h where not (i->>'excluded')::boolean
      union all select (a->>'host_id')::int, a->>'name', 'a', 0, (a->>'pay')::numeric from jsonb_array_elements(adj) a
      union all select (a->>'host_id')::int, a->>'name', 'e', 0, (a->>'pay')::numeric from jsonb_array_elements(ext) a) z group by host_id) y;

  hold := to_jsonb(array_remove(array[
    case when we >= (now() at time zone 'America/Chicago')::date then 'This week isn''t over yet.' end,
    case when not st.setup_confirmed then 'Set the setup minutes before and after a show in Hosts & pay setup.' end,
    (select count(*) || ' show' || case when count(*) = 1 then ' needs' else 's need' end || ' a host, a pay rate or a look.' from jsonb_array_elements(items) i where jsonb_array_length(i->'must') + jsonb_array_length(i->'look') > 0 having count(*) > 0)], null));
  return jsonb_build_object('week_start', w, 'week_end', we, 'items', items, 'adjust', adj, 'extras', ext, 'missing', miss, 'totals', tot,
    'total', (select coalesce(sum((t->>'total')::numeric), 0) from jsonb_array_elements(tot) t), 'hold', hold, 'last_approved', last_w,
    'settings', jsonb_build_object('before', st.setup_before, 'after', st.setup_after, 'week_starts', st.week_starts, 'business', st.business_name));
end $$;

create or replace function public.pay_show_save(p_ref text, p_hosts jsonb, p_excluded boolean, p_note text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_owner() then raise exception 'Payroll is for owner accounts only'; end if;
  if pay_approved(p_ref) then raise exception 'This show is in an approved week. Unlock the week first.'; end if;
  insert into pay_shows (ref, hosts_set, excluded, note) values (p_ref, p_hosts is not null, coalesce(p_excluded, false), nullif(trim(coalesce(p_note, '')), ''))
  on conflict (ref) do update set hosts_set = excluded.hosts_set, excluded = excluded.excluded, note = excluded.note, updated_by_name = current_staff_name(), updated_at = now();
  delete from pay_show_hosts where ref = p_ref;
  if p_hosts is not null then
    if (select coalesce(sum(nullif(h->>'share', '')::numeric), 0) from jsonb_array_elements(p_hosts) h) > 100.05 then raise exception 'The shares add up to more than 100%%'; end if;
    insert into pay_show_hosts (ref, host_id, hours, share)
      select p_ref, (h->>'host_id')::int, nullif(h->>'hours', '')::numeric, nullif(h->>'share', '')::numeric from jsonb_array_elements(p_hosts) h;
  end if;
end $$;

-- "Looks right": remembered with the figures it was said about, so a later change asks again
create or replace function public.pay_show_ok(p_ref text, p_net numeric, p_first timestamptz, p_last timestamptz, p_ok boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_owner() then raise exception 'Payroll is for owner accounts only'; end if;
  if pay_approved(p_ref) then raise exception 'This show is in an approved week.'; end if;
  insert into pay_shows (ref, ok_net, ok_first, ok_last, ok_by, ok_at)
  values (p_ref, case when p_ok then p_net end, case when p_ok then p_first end, case when p_ok then p_last end, case when p_ok then current_staff_name() end, case when p_ok then now() end)
  on conflict (ref) do update set ok_net = excluded.ok_net, ok_first = excluded.ok_first, ok_last = excluded.ok_last, ok_by = excluded.ok_by, ok_at = excluded.ok_at;
end $$;

create or replace function public.pay_approve(p_week date, p_total numeric) returns bigint
language plpgsql security definer set search_path = public as $$
declare d jsonb; v bigint;
begin
  if not is_owner() then raise exception 'Payroll is for owner accounts only'; end if;
  perform pg_advisory_xact_lock(hashtext('pay_approve'));
  d := pay_week(p_week);
  if d ? 'run' then raise exception 'This week is already approved'; end if;
  if jsonb_array_length(d->'hold') > 0 then raise exception '%', d->'hold'->>0; end if;
  if (d->>'last_approved')::date > (d->>'week_start')::date then raise exception 'A later week is already approved. Unlock it first, so weeks stay in order.'; end if;
  if (d->>'total')::numeric <> p_total then raise exception 'The numbers changed since this page loaded. Refresh and check them again.'; end if;
  insert into pay_runs (week_start, week_end, total, refs, data)
  values ((d->>'week_start')::date, (d->>'week_end')::date, p_total, array(select i->>'ref' from jsonb_array_elements(d->'items') i), d - 'hold') returning id into v;
  insert into pay_lines (run_id, host_id, kind, ref, work_date, label, pay_type, hours, rate, percent, share, basis, amount)
    select v, (h->>'host_id')::int, 'show', i->>'ref', (i->>'date')::date, i->>'name', h->>'pay_type', (h->>'hours')::numeric, (h->>'rate')::numeric, (h->>'percent')::numeric, (h->>'share')::numeric, (i->>'net')::numeric, (h->>'pay')::numeric
    from jsonb_array_elements(d->'items') i, jsonb_array_elements(i->'hosts') h where not (i->>'excluded')::boolean
    union all select v, (a->>'host_id')::int, 'adjust', a->>'ref', (a->>'date')::date, a->>'show', 'percent', null, null, (a->>'percent')::numeric, (a->>'share')::numeric, (a->>'now')::numeric - (a->>'was')::numeric, (a->>'pay')::numeric from jsonb_array_elements(d->'adjust') a
    union all select v, (a->>'host_id')::int, 'extra', null, null, a->>'label', null, null, null, null, null, null, (a->>'pay')::numeric from jsonb_array_elements(d->'extras') a;
  return v;
end $$;

create or replace function public.pay_mark_paid(p_run bigint, p_on date) returns void language plpgsql security definer set search_path = public as $$
begin
  if not is_owner() then raise exception 'Payroll is for owner accounts only'; end if;
  update pay_runs set paid_on = p_on where id = p_run and voided_at is null;
end $$;

create or replace function public.pay_unlock(p_run bigint, p_reason text) returns void language plpgsql security definer set search_path = public as $$
declare r pay_runs;
begin
  if not is_owner() then raise exception 'Payroll is for owner accounts only'; end if;
  select * into r from pay_runs where id = p_run and voided_at is null for update;
  if r.id is null then raise exception 'That week isn''t approved'; end if;
  if r.paid_on is not null then raise exception 'This week is marked paid. Corrections go on the next week, or clear the paid date first.'; end if;
  if exists (select 1 from pay_runs where voided_at is null and week_start > r.week_start) then raise exception 'Unlock the later week first'; end if;
  if nullif(trim(coalesce(p_reason, '')), '') is null then raise exception 'Say why it''s being unlocked'; end if;
  update pay_runs set voided_at = now(), voided_by = current_staff_name(), void_reason = trim(p_reason) where id = p_run;
end $$;

create or replace function public.pay_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare w date;
begin
  if tg_table_name = 'pay_extras' then
    w := case when tg_op = 'DELETE' then old.week_start else new.week_start end;
    if exists (select 1 from pay_runs where voided_at is null and week_start = w) then raise exception 'This week is approved. Unlock it first.'; end if;
  elsif new.week_starts <> old.week_starts and exists (select 1 from pay_runs where voided_at is null) then
    raise exception 'The first day of the pay week can''t change once a week is approved.';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger pay_extras_guard before insert or update or delete on public.pay_extras for each row execute function public.pay_guard();
create trigger pay_settings_guard before update on public.pay_settings for each row execute function public.pay_guard();

-- ============ 5. Owners only ============
do $$ declare t text; begin
  foreach t in array array['pay_hosts','pay_rates','pay_settings','exec_event_hosts','exec_event_changes','pay_shows','pay_show_hosts','pay_extras','pay_runs','pay_lines'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    if t in ('pay_runs','pay_lines','pay_shows','pay_show_hosts','exec_event_changes','exec_event_hosts') then   -- changed only through the functions above
      execute format('create policy owners_read on public.%I for select to authenticated using ((select is_owner()))', t);
      execute format('grant select on public.%I to authenticated', t);
    else
      execute format('create policy owners_all on public.%I for all to authenticated using ((select is_owner())) with check ((select is_owner()))', t);
      execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    end if;
  end loop; end $$;
do $$ declare f regprocedure; begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
    and p.proname in ('exec_occurs','exec_calendar','exec_event_save','exec_event_remove','exec_event_restore','pay_show_figures','pay_approved','pay_week_of','pay_week','pay_show_save','pay_show_ok','pay_approve','pay_mark_paid','pay_unlock','pay_guard') loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    if f::text !~ '^(public\.)?(pay_show_figures|pay_approved|pay_week_of|pay_guard)\(' then execute format('grant execute on function %s to authenticated', f); end if;
  end loop; end $$;
