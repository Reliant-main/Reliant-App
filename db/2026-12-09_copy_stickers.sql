-- Update block 3 (2026-12-09): used-book copy stickers.
-- HELD: apply only at go-live (no show running).
--
-- What it does
--  1. A used copy added from now on gets a sticker code (U + its copy number, e.g. U48213) when another copy
--     of the same ISBN is already in stock. Copies already in boxes and totes get none and keep selling by ISBN.
--  2. A sale or R logged from a sticker takes that exact copy. A sale scanned by ISBN takes the oldest copy
--     WITHOUT a sticker first (the boxed copies), then a stickered one only if nothing else is left.
--  3. Undoing or deleting a used sale puts its copy back in stock (before, the copy stayed "sold").
--  4. Book Spotlight's book list also carries every in-stock used title (title, author, genre), so a scanned
--     used book shows its information instead of just the ISBN. New-book information always wins.
--  5. Lookups for Show Prep, Book Spotlight and the Copy stickers page.

begin;

-- ------------------------------------------------------------------ 1. sticker codes
alter table used_copies
  add column if not exists sticker_code text,
  add column if not exists sticker_printed_at timestamptz,
  add column if not exists sticker_prints integer not null default 0;
create unique index if not exists used_copies_sticker_code_key on used_copies (sticker_code) where sticker_code is not null;

create or replace function used_copy_sticker() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.sticker_code is null and coalesce(new.status, 'in stock') = 'in stock' and new.scan_code is not null
     and exists (select 1 from used_copies c where c.scan_code = new.scan_code and c.status = 'in stock') then
    new.sticker_code := 'U' || new.id;
  end if;
  return new;
end $$;
drop trigger if exists used_copies_sticker on used_copies;
create trigger used_copies_sticker before insert on used_copies for each row execute function used_copy_sticker();

-- sticker code -> the copy's ISBN (null if it isn't a sticker code)
create or replace function sticker_isbn(p_code text) returns text
language sql stable security definer set search_path = public as $$
  select c.scan_code from used_copies c
   where upper(trim(coalesce(p_code, ''))) ~ '^U[0-9]+$' and c.sticker_code = upper(trim(p_code)) limit 1;
$$;

-- ------------------------------------------------------------------ 2. sales and R's take the exact copy
alter table sales   add column if not exists sticker_code text;
alter table rejects add column if not exists sticker_code text;

create or replace function public.match_used_copy() returns trigger
language plpgsql security definer set search_path = public as $$
declare cp used_copies%rowtype; c numeric;
begin
  if new.stock_type = 'used' and new.sticker_code is not null and new.scan_code ~ '^U[0-9]+$' then
    new.scan_code := coalesce(sticker_isbn(new.scan_code), new.scan_code);   -- never keep the sticker as the "ISBN"
  end if;
  if new.stock_type = 'used' and new.used_copy_id is null and new.status = 'sold' then
    if new.sticker_code is not null then
      select * into cp from used_copies where sticker_code = upper(new.sticker_code) and status = 'in stock' for update skip locked;
    end if;
    if cp.id is null and new.scan_code is not null then
      -- by ISBN: the boxed copies (no sticker) go first, oldest first
      select * into cp from used_copies where scan_code = new.scan_code and status = 'in stock'
       order by (sticker_code is not null), scanned_at limit 1 for update skip locked;
    end if;
    if cp.id is not null then
      new.used_copy_id := cp.id;
      update used_copies set status = 'sold' where id = cp.id;
      if new.load_id is null then new.load_id := cp.load_id; end if;
      if new.isbn is null then new.isbn := cp.isbn; end if;
      if new.scan_code is null then new.scan_code := cp.scan_code; end if;
    end if;
  end if;
  if new.stock_type = 'used' and new.unit_cost is null and new.load_id is not null then
    select cost_per_kept_book into c from load_performance where load_id = new.load_id;
    if c is not null then new.unit_cost := c; new.cost_source := 'imported'; end if;
  end if;
  return new;
end $$;

create or replace function public.link_used_reject() returns trigger
language plpgsql security definer set search_path = public as $$
declare cp used_copies%rowtype;
begin
  if new.sticker_code is not null and new.scan_code ~ '^U[0-9]+$' then
    new.scan_code := coalesce(sticker_isbn(new.scan_code), new.scan_code);
  end if;
  if new.used_copy_id is null and new.scan_code is not null
     and exists (select 1 from shows s where s.id = new.show_id and s.show_type = 'used') then
    if new.sticker_code is not null then
      select * into cp from used_copies where sticker_code = upper(new.sticker_code) and status = 'in stock';
    end if;
    if cp.id is null then
      select * into cp from used_copies
       where scan_code = isbn13_norm(new.scan_code) and status = 'in stock' order by (sticker_code is not null), scanned_at limit 1;
    end if;
    if cp.id is not null then new.used_copy_id := cp.id; new.load_id := coalesce(new.load_id, cp.load_id); end if;
  end if;
  return new;
end $$;

-- ------------------------------------------------------------------ 3. a deleted used sale gives its copy back
create or replace function used_copy_sale_deleted() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.used_copy_id is not null and old.status = 'sold' then
    update used_copies c set status = 'in stock'
     where c.id = old.used_copy_id and c.status = 'sold'
       and not exists (select 1 from sales s where s.used_copy_id = old.used_copy_id and s.id <> old.id and s.status = 'sold');
  end if;
  return old;
end $$;
drop trigger if exists sales_used_copy_deleted on sales;
create trigger sales_used_copy_deleted after delete on sales for each row execute function used_copy_sale_deleted();

-- ------------------------------------------------------------------ Book Spotlight writes the sticker with the sale / R
-- (same as the live spot_sale, plus: an item's "copy" (sticker code) is saved, and a sticker scanned as the ISBN is turned into its ISBN)
create or replace function public.spot_sale(p_sid text, p_ref text, d jsonb)
 returns void language plpgsql security definer set search_path = public as $function$
declare sh record; shd jsonb; items jsonb; it jsonb; n int; i int; cents int; base int; v_price numeric; v_bundle int; v_isbn text; v_scan text; v_text text;
        v_notes text; v_cust text; v_load int; cur record; v_rate numeric; v_used boolean; ok text; v_stk text;
begin
  select * into sh from shows where spotlight_id = p_sid; if sh.id is null then return; end if;
  select data into shd from live_docs where path = 'shows/' || p_sid;
  if d is null and shd is not null and (shd->>'endedAt') is not null then return; end if;
  if d is null or coalesce((d->>'rejected')::boolean, false) or coalesce((d->>'noSale')::boolean, false) then
    delete from sales where show_id = sh.id and spotlight_ref = p_ref;
    delete from bundles where show_id = sh.id and spotlight_ref = p_ref;
    delete from giveaways where show_id = sh.id and spotlight_ref = p_ref;
  elsif spot_is_giveaway(d) then
    delete from sales where show_id = sh.id and spotlight_ref = p_ref;
    delete from bundles where show_id = sh.id and spotlight_ref = p_ref;
    perform spot_giveaway(sh.id, p_ref, d);
    if d#>>'{ts,show}' is not null then
      update live_shows set reliant_show_id = sh.id where id = (d#>>'{ts,show}')::bigint and reliant_show_id is null;
    end if;
  else
    delete from giveaways where show_id = sh.id and spotlight_ref = p_ref;
    items := coalesce(d->'items', '[]'); n := jsonb_array_length(items);
    if n = 0 then return; end if;
    cents := round(coalesce((d->>'total')::numeric, 0) * 100)::int; base := floor(cents::numeric / n);
    v_used := sh.show_type <> 'new';
    v_cust := nullif(trim(coalesce(d#>>'{ts,user}', '')), '');
    if n > 1 then
      insert into bundles (show_id, total_price, notes, spotlight_ref) values (sh.id, cents / 100.0, 'Book Spotlight lot', p_ref)
      on conflict (show_id, spotlight_ref) where spotlight_ref is not null do update set total_price = excluded.total_price returning id into v_bundle;
    else delete from bundles where show_id = sh.id and spotlight_ref = p_ref; end if;
    v_notes := nullif(concat_ws('; ', case when coalesce((d->>'dmg')::boolean, false) then 'DAMAGED copy' end,
                 case when v_used then case when sh.show_type = 'vintage' then 'Vintage show' else 'Used show' end end,
                 case when n > 1 then 'Bundle sale: $' || to_char(cents / 100.0, 'FM999990.00') || ' split across ' || n || ' books' end,
                 nullif(trim(coalesce(d->>'note', '')), '')), '');
    for i in 0 .. n - 1 loop
      it := items->i;
      v_price := (case when i = n - 1 then cents - base * (n - 1) else base end) / 100.0;
      v_isbn := null; v_scan := null; v_text := null; v_load := null; v_stk := null;
      if v_used or coalesce((it->>'used')::boolean, false) then
        v_scan := nullif(upper(trim(coalesce(it->>'isbn', ''))), '');
        v_stk := nullif(upper(trim(coalesce(it->>'copy', ''))), '');
        if v_scan ~ '^U[0-9]+$' and sticker_isbn(v_scan) is not null then v_stk := coalesce(v_stk, v_scan); v_scan := sticker_isbn(v_scan); end if;
        if v_stk is not null and v_stk !~ '^U[0-9]+$' then v_stk := null; end if;
        v_isbn := (select isbn from books where isbn = live_isbn13(v_scan));
        v_text := nullif(trim(coalesce(it->>'title', '')), '');
        if v_scan is null and v_text is null then v_text := 'Untitled used book'; end if;
        v_load := spot_load(it->>'src');
      else
        v_isbn := live_isbn13(it->>'isbn');
        ok := sync.ensure_book(v_isbn, it->>'title', it->>'author', case when coalesce(it->>'gr', '') ~ '^[0-9.]+$' then (it->>'gr')::numeric end, null);
        if ok = 'invalid' then
          perform spot_issue(sh.id, p_ref, 'Sale not saved: book not recognized (' || coalesce(nullif(it->>'isbn', ''), it->>'title', '?') || ')');
          delete from sales where show_id = sh.id and spotlight_ref = p_ref and spotlight_item = i;
          continue;
        end if;
      end if;
      select * into cur from sales where show_id = sh.id and spotlight_ref = p_ref and spotlight_item = i;
      if cur.id is not null and (cur.isbn is distinct from v_isbn or cur.scan_code is distinct from v_scan
                                 or cur.sticker_code is distinct from v_stk or cur.stock_type <> case when v_used then 'used' else 'new' end) then
        delete from sales where id = cur.id; cur := null;
      end if;
      if cur.id is null then
        insert into sales (show_id, stock_type, isbn, scan_code, sticker_code, item_text, sale_price, bundle_id, status, notes, logged_at, load_id, sale_round, condition,
                           customer, live_sale_id, spotlight_ref, spotlight_item, entered_by, sync_owned)
        values (sh.id, case when v_used then 'used' else 'new' end, v_isbn, v_scan, v_stk, v_text, v_price, v_bundle, 'sold', v_notes,
                to_timestamp(coalesce((d->>'loggedAt')::numeric, extract(epoch from now()) * 1000) / 1000.0), v_load,
                case when v_used then case when it->>'rnd' = 'Speed' then 'Speed' else 'Main' end end, case when v_used then nullif(it->>'cond', '') end,
                v_cust, nullif(d#>>'{ts,sale}', '')::bigint, p_ref, i, coalesce(current_staff_name(), 'Book Spotlight'), false);
      else
        update sales set sale_price = v_price, bundle_id = v_bundle, notes = v_notes, item_text = v_text, load_id = coalesce(v_load, load_id),
          sale_round = case when v_used then case when it->>'rnd' = 'Speed' then 'Speed' else 'Main' end end, condition = case when v_used then nullif(it->>'cond', '') end,
          customer = coalesce(v_cust, customer), live_sale_id = coalesce(nullif(d#>>'{ts,sale}', '')::bigint, live_sale_id)
         where id = cur.id;
      end if;
    end loop;
    delete from sales where show_id = sh.id and spotlight_ref = p_ref and spotlight_item >= n;
    select fixed_fee into v_rate from fee_rates where platform_code = sh.platform_code and starts_on <= sh.show_date order by starts_on desc limit 1;
    update sales set fixed_fee = round(coalesce(v_rate, 0) / n, 4) where show_id = sh.id and spotlight_ref = p_ref and fixed_fee is distinct from round(coalesce(v_rate, 0) / n, 4);
    if d#>>'{ts,show}' is not null then
      update live_shows set reliant_show_id = sh.id where id = (d#>>'{ts,show}')::bigint and reliant_show_id is null;
    end if;
  end if;
  perform spot_numbers(sh.id, p_sid);
  perform spot_rejects(sh.id, p_sid);
end $function$;

-- (same as the live spot_rejects; used shows now save the sticker and turn a sticker "ISBN" into the real one)
create or replace function public.spot_rejects(p_show integer, p_sid text)
 returns void language plpgsql security definer set search_path = public as $function$
declare sh record; rec record; it jsonb; k text; q jsonb := '{}'; arr jsonb; v_isbn text; ok text; i int; v_code text; v_stk text;
begin
  select * into sh from shows where id = p_show;
  delete from rejects where show_id = p_show and spotlight_ref is not null;
  if sh.show_type = 'new' then
    for rec in select substring(path from '[^/]+$') ref, data d from live_docs
               where parent = 'shows/' || p_sid || '/sales' and coalesce((data->>'noSale')::boolean, false) order by (data->>'loggedAt')::numeric loop
      for it in select * from jsonb_array_elements(coalesce(rec.d->'items', '[]')) loop
        v_isbn := live_isbn13(it->>'isbn');
        ok := sync.ensure_book(v_isbn, it->>'title', it->>'author', null, null);
        if ok = 'invalid' then perform spot_issue(p_show, rec.ref, 'R not saved: book not recognized (' || coalesce(nullif(it->>'isbn', ''), it->>'title', '?') || ')'); continue; end if;
        insert into rejects (show_id, isbn, playlist_position, round, logged_at, sold_later_recorded, spotlight_ref, entered_by)
        values (p_show, v_isbn, nullif(it->>'pos', '')::int, nullif(it->>'round', '')::smallint, to_timestamp((rec.d->>'loggedAt')::numeric / 1000.0),
                exists (select 1 from live_docs x, jsonb_array_elements(coalesce(x.data->'items', '[]')) y
                         where x.parent = 'shows/' || p_sid || '/sales' and not coalesce((x.data->>'rejected')::boolean, false)
                           and (x.data->>'loggedAt')::numeric > (rec.d->>'loggedAt')::numeric and live_isbn13(y->>'isbn') = v_isbn),
                rec.ref, 'Book Spotlight');
      end loop;
    end loop;
  else
    for rec in select substring(path from '[^/]+$') ref, data d from live_docs
               where parent = 'shows/' || p_sid || '/sales' and (coalesce((data->>'noSale')::boolean, false) or not coalesce((data->>'rejected')::boolean, false))
               order by (data->>'loggedAt')::numeric, path loop
      for it in select * from jsonb_array_elements(coalesce(rec.d->'items', '[]')) loop
        -- a stickered copy is tracked on its own; other copies by ISBN as before
        k := case when coalesce(it->>'copy', '') <> '' then 'c:' || upper(it->>'copy')
                  when coalesce(it->>'isbn', '') <> '' then 'i:' || upper(coalesce(sticker_isbn(it->>'isbn'), it->>'isbn'))
                  else 't:' || lower(coalesce(it->>'title', '')) end;
        arr := coalesce(q->k, '[]');
        if coalesce((rec.d->>'noSale')::boolean, false) then
          if it->>'rnd' = 'Speed' then
            if jsonb_array_length(arr) > 0 then arr := jsonb_set(arr, '{0,speed}', 'true'); end if;
          else
            arr := arr || jsonb_build_array(jsonb_build_object('it', it, 'at', rec.d->'loggedAt', 'ref', rec.ref, 'speed', false));
          end if;
        elsif jsonb_array_length(arr) > 0 then arr := arr - 0;
        end if;
        q := jsonb_set(q, array[k], arr);
      end loop;
    end loop;
    for arr in select value from jsonb_each(q) loop
      for i in 0 .. jsonb_array_length(arr) - 1 loop
        it := arr->i->'it';
        v_code := nullif(upper(it->>'isbn'), '');
        v_stk := nullif(upper(trim(coalesce(it->>'copy', ''))), '');
        if v_code ~ '^U[0-9]+$' and sticker_isbn(v_code) is not null then v_stk := coalesce(v_stk, v_code); v_code := sticker_isbn(v_code); end if;
        if v_stk is not null and v_stk !~ '^U[0-9]+$' then v_stk := null; end if;
        insert into rejects (show_id, isbn, scan_code, sticker_code, condition, went_to_speed_round, logged_at, notes, load_id, spotlight_ref, entered_by)
        values (p_show, (select isbn from books where isbn = live_isbn13(v_code)),
                coalesce(v_code, nullif(it->>'title', ''), 'Untitled'), v_stk, nullif(it->>'cond', ''), (arr->i->>'speed')::boolean,
                to_timestamp((arr->i->>'at')::numeric / 1000.0), case when coalesce(it->>'isbn', '') = '' then 'Typed title (no scan)' end,
                spot_load(it->>'src'), arr->i->>'ref', 'Book Spotlight');
      end loop;
    end loop;
  end if;
end $function$;

-- ------------------------------------------------------------------ Ticket System scan-to-sale: stickers and used titles
-- (same as the live live_attach_book, plus: a copy sticker finds its exact copy, and a used book's title comes
--  from the scan station's details when it has no Book Info)
create or replace function public.live_attach_book(p_show bigint, p_code text default null::text, p_isbn text default null::text, p_text text default null::text, p_same_sale boolean default false)
 returns jsonb language plpgsql security definer set search_path = public as $function$
declare
  v_sale bigint; v_isbn text; v_copy bigint; v_code text := nullif(trim(coalesce(p_code,'')), '');
  v_title text; v_in_list boolean := true; v_item bigint; v_method text := 'scan'; v_found text;
begin
  if not has_role('operator') then raise exception 'Your account can''t log show sales.'; end if;

  if p_same_sale then
    select i.live_sale_id into v_sale from live_sale_items i
    where i.live_show_id = p_show order by i.scanned_at desc, i.id desc limit 1;
    if v_sale is null then raise exception 'No sale has a book yet, so there''s nothing to add a second book to.'; end if;
  else
    select s.id into v_sale from live_sales s
    where s.live_show_id = p_show and coalesce(s.status,'') <> 'cancelled'
      and not exists (select 1 from live_sale_items i where i.live_sale_id = s.id)
    order by coalesce(s.order_created_at, s.received_at), s.id limit 1
    for update skip locked;
    if v_sale is null then raise exception 'Every sale already has a book. Wait for the next sale, or use Same sale for a lot.'; end if;
  end if;

  if p_isbn is not null then
    select isbn, title into v_isbn, v_title from books where isbn = p_isbn;
    v_method := 'typed';
  elsif v_code is not null then
    if upper(v_code) ~ '^U[0-9]+$' then   -- a copy sticker: that exact copy
      select c.id, c.isbn, c.scan_code into v_copy, v_isbn, v_found from used_copies c where c.sticker_code = upper(v_code) limit 1;
    end if;
    if v_found is null then
      select isbn, title into v_isbn, v_title from books where isbn = live_isbn13(v_code) or isbn = upper(v_code) limit 1;
      if v_isbn is null then
        select c.id, c.isbn, c.scan_code into v_copy, v_isbn, v_found from used_copies c where c.scan_code = v_code limit 1;
      else v_found := v_isbn; end if;
    end if;
    if v_found is not null and v_title is null then
      select coalesce(b.title, u.title) into v_title from (select 1) one left join books b on b.isbn = v_found left join used_titles u on u.isbn = v_found;
    end if;
    if v_found is null then v_in_list := false; end if;
  elsif nullif(trim(coalesce(p_text,'')),'') is not null then
    v_method := 'typed'; v_in_list := false; v_title := trim(p_text);
  else
    raise exception 'Scan a barcode or type the book.';
  end if;

  insert into live_sale_items (live_sale_id, live_show_id, isbn, scan_code, item_text, used_copy_id, entered_by, entry_method, in_book_list)
  values (v_sale, p_show, v_isbn, v_code, case when v_isbn is null then coalesce(nullif(trim(coalesce(p_text,'')),''), v_title, v_code) end,
          v_copy, current_staff_name(), v_method, v_in_list)
  returning id into v_item;

  return (select jsonb_build_object('item_id', v_item, 'sale_id', s.id, 'buyer_number', b.buyer_number,
                                    'username', b.username, 'title', coalesce(v_title, p_text, v_code), 'in_book_list', v_in_list)
          from live_sales s left join live_buyers b on b.id = s.live_buyer_id where s.id = v_sale);
end $function$;

-- ------------------------------------------------------------------ 4. Book Spotlight's list: add in-stock used titles
create or replace function public.show_book_list() returns jsonb
language sql stable set search_path = public as $function$
  -- Book Spotlight's book list, returned as one JSON array so the API's 1,000-row cap doesn't cut it off.
  -- The App's Book Info is the source; the frozen Nov-25 Tele-prompter copy only fills gaps.
  -- In-stock used titles (from the scan station's CashMonkey details) come last, only for ISBNs with no Book Info.
  select coalesce(jsonb_agg(jsonb_build_object('isbn', isbn, 'title', title, 'author', author, 'goodreads', goodreads, 'spice', spice,
           'genres', genres, 'tropes', tropes, 'description', description, 'series', series, 'pron', pron) order by o), '[]'::jsonb)
  from (
    select coalesce(t.row_num::bigint, 1000000 + row_number() over (order by b.title)) o,
           b.isbn, b.title,
           coalesce(nullif(trim(b.author), ''), nullif(t.author, '')) author,
           coalesce(b.gr_score::text, nullif(t.gr, '')) goodreads,
           coalesce(b.spice::text, nullif(t.spice, '')) spice,
           coalesce((select string_agg(g.name, ', ' order by g.sort_order nulls last, g.name) from book_genres bg join genres g on g.id = bg.genre_id where bg.isbn = b.isbn), nullif(t.genres, '')) genres,
           coalesce((select string_agg(tr.name, ', ' order by tr.name) from book_tropes bt join tropes tr on tr.id = bt.trope_id where bt.isbn = b.isbn), nullif(t.tropes, '')) tropes,
           coalesce(nullif(d.synopsis, ''), nullif(t.synopsis, '')) description,
           coalesce(nullif(d.series, ''), nullif(t.series, '')) series,
           coalesce(nullif(d.pronunciation, ''), nullif(t.pron, '')) pron
    from books b
    left join book_display_info d on d.isbn = b.isbn
    left join lateral (select * from teleprompter tp where tp.isbn13 = b.isbn order by tp.row_num limit 1) t on true
    where public.has_role('operator') and coalesce(b.title, '') <> ''
    union all
    select t.row_num::bigint, t.isbn, t.title, t.author, t.gr, t.spice, t.genres, t.tropes, t.synopsis, t.series, t.pron
    from teleprompter t
    where public.has_role('operator') and coalesce(t.title, '') <> ''
      and not exists (select 1 from books b where b.isbn = t.isbn13)
    union all
    select 3000000 + row_number() over (order by u.title), u.isbn, u.title, u.author, null, null,
           (select g.name from genres g where g.id = u.genre_id), null, null, null, null
    from used_titles u
    where public.has_role('operator') and coalesce(u.title, '') <> ''
      and exists (select 1 from used_copies c where c.scan_code = u.isbn and c.status = 'in stock')
      and not exists (select 1 from books b where b.isbn = u.isbn and coalesce(b.title, '') <> '')
      and not exists (select 1 from teleprompter tp where tp.isbn13 = u.isbn and coalesce(tp.title, '') <> '')
  ) z;
$function$;

-- ------------------------------------------------------------------ 5. lookups
-- every in-stock sticker -> its ISBN (Book Spotlight and Show Prep keep this list on hand)
create or replace function public.spot_stickers() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(c.sticker_code, c.scan_code), '{}'::jsonb)
    from used_copies c
   where public.has_role('operator') and c.sticker_code is not null and c.status = 'in stock';
$$;

-- one sticker or ISBN -> the copy and everything known about the title
create or replace function public.used_copy_lookup(p_code text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_code text := upper(trim(coalesce(p_code, ''))); v_isbn text; out_j jsonb;
begin
  if not is_staff() then raise exception 'Sign in with a staff account'; end if;
  v_isbn := coalesce(sticker_isbn(v_code), isbn13_norm(v_code));
  select jsonb_build_object(
    'isbn', v_isbn,
    'title', coalesce(b.title, u.title), 'author', coalesce(nullif(b.author, ''), u.author),
    'binding', u.binding, 'year', coalesce(extract(year from u.published_on)::text, left(u.published_text, 4)),
    'publisher', u.publisher, 'genre', (select g.name from genres g where g.id = u.genre_id),
    'goodreads', b.gr_score,
    'copy', (select jsonb_build_object('id', c.id, 'sticker', c.sticker_code, 'status', c.status, 'box', c.station_box,
                     'tag', case c.station_route when 'tt_then_back' then 'BE ACCEPT' when 'sbyb' then 'SBYB' end,
                     'load', l.name, 'added', c.scanned_at)
               from used_copies c left join loads l on l.id = c.load_id
              where c.sticker_code = v_code),
    'in_stock', (select count(*) from used_copies c where c.scan_code = v_isbn and c.status = 'in stock'),
    'stickered', (select count(*) from used_copies c where c.scan_code = v_isbn and c.status = 'in stock' and c.sticker_code is not null))
  into out_j
  from (select 1) one
  left join used_titles u on u.isbn = v_isbn
  left join books b on b.isbn = v_isbn;
  return out_j;
end $$;

-- the Copy stickers page: every in-stock stickered copy
create or replace function public.sticker_list() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id, 'sticker', c.sticker_code, 'isbn', c.scan_code,
           'title', coalesce(b.title, u.title), 'author', coalesce(nullif(b.author, ''), u.author),
           'added', c.scanned_at, 'printed', c.sticker_printed_at, 'prints', c.sticker_prints,
           'box', c.station_box, 'load', l.name,
           'copies', (select count(*) from used_copies x where x.scan_code = c.scan_code and x.status = 'in stock'))
         order by c.sticker_printed_at nulls first, c.scanned_at desc), '[]'::jsonb)
    from used_copies c
    left join used_titles u on u.isbn = c.scan_code
    left join books b on b.isbn = c.scan_code
    left join loads l on l.id = c.load_id
   where public.is_staff() and c.sticker_code is not null and c.status = 'in stock';
$$;

create or replace function public.sticker_printed(p_ids bigint[]) returns integer
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not is_staff() then raise exception 'Sign in with a staff account'; end if;
  update used_copies set sticker_printed_at = now(), sticker_prints = sticker_prints + 1
   where id = any(p_ids) and sticker_code is not null;
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function sticker_isbn(text), spot_stickers(), used_copy_lookup(text), sticker_list(), sticker_printed(bigint[]) from public, anon;
grant execute on function sticker_isbn(text), spot_stickers(), used_copy_lookup(text), sticker_list(), sticker_printed(bigint[]) to authenticated, service_role;

commit;
