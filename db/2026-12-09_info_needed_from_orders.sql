-- Titles needing Teleprompter information, straight from recent orders.
-- Every book on an order that is still on the way, or was received in the last p_days days (default 30),
-- and is missing essential TV info: author, Goodreads score, genre (and spice for romance).
-- The synopsis is a bonus, not essential, so it doesn't put a book on this list (Rico, 2026-12-09).
-- Always current: it reads the orders and the book info each time, so an order added in Buying shows up here at once. Used by Shows > Teleprompter information > "From recent orders",
-- by the message after saving an order, and by Claude when asked to fill in the list.
-- Held for the go-live block. Safe to run more than once.

create or replace function info_needed_from_orders(p_days int default 30)
returns jsonb language sql stable security definer set search_path = public as $$
  with recursive g(id, spice) as (
    select id, needs_spice from genres where parent_id is null
    union all select c.id, g.spice or c.needs_spice from genres c join g on c.parent_id = g.id),
  lines as (
    select ols.order_id, ols.order_number, ols.supplier_code, ols.order_date, ols.isbn,
           sum(ols.qty_en_route)::int qty_en_route, sum(ols.qty_received)::int qty_received, max(ols.last_received_on) last_received_on
    from order_line_status ols
    group by 1, 2, 3, 4, 5
    having sum(ols.qty_en_route) > 0 or max(ols.last_received_on) >= current_date - greatest(coalesce(p_days, 30), 0)),
  books_missing as (
    select b.isbn, b.title, coalesce(b.author, '') author,
      array_remove(array[
        case when coalesce(b.author, '') = '' then 'author' end,
        case when b.gr_score is null then 'Goodreads' end,
        case when not exists (select 1 from book_genres bg where bg.isbn = b.isbn) then 'genre' end,
        case when b.spice is null and exists (select 1 from book_genres bg join g on g.id = bg.genre_id where bg.isbn = b.isbn and g.spice) then 'spice' end
      ], null) missing
    from books b left join book_display_info d on d.isbn = b.isbn
    where b.isbn in (select isbn from lines))
  select case when is_staff() then coalesce((
    select jsonb_agg(jsonb_build_object(
      'isbn', m.isbn, 'title', m.title, 'author', m.author, 'missing', to_jsonb(m.missing),
      'orders', (select jsonb_agg(jsonb_build_object('order_id', l.order_id, 'order', l.order_number, 'supplier', l.supplier_code,
                   'ordered', l.order_date, 'en_route', l.qty_en_route, 'received', l.qty_received, 'received_on', l.last_received_on)
                   order by l.order_date desc)
                 from lines l where l.isbn = m.isbn))
      order by m.title)
    from books_missing m where cardinality(m.missing) > 0), '[]'::jsonb) end
$$;

revoke all on function info_needed_from_orders(int) from public, anon;
grant execute on function info_needed_from_orders(int) to authenticated;

-- Book Depot: flag an order late only after 16 days (Rico, 2026-12-09; was 10)
update suppliers set late_after_days = 16 where code = 'BD';
