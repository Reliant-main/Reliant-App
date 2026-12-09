-- A sale marked "Damaged" (Book Spotlight sales ledger, or Damaged copy in Fulfillment) now comes off the
-- title's DAMAGED copies instead of its good copies. The total on hand is unchanged.
-- Damaged on hand never goes below 0 (a damaged sale with no damaged copy on record comes off good copies).
-- New column damaged_sold_since added at the end; every existing column keeps its name and order.
create or replace view public.inventory_status with (security_invoker = true) as
 WITH fc AS ( SELECT app_settings.value::date AS d FROM app_settings WHERE app_settings.key = 'full_count_date'::text ),
 cnt AS ( SELECT stock_counts.isbn, stock_counts.count_date, sum(stock_counts.qty) AS qty, sum(stock_counts.damaged_qty) AS dqty,
          row_number() OVER (PARTITION BY stock_counts.isbn ORDER BY stock_counts.count_date DESC) AS rn
          FROM stock_counts GROUP BY stock_counts.isbn, stock_counts.count_date ),
 base AS ( SELECT b.isbn, b.title, b.author, c.isbn IS NOT NULL AS counted, COALESCE(c.count_date, fc.d) AS count_date,
          COALESCE(c.qty, 0::bigint) AS counted_qty, COALESCE(c.dqty, 0::bigint) AS counted_damaged
          FROM books b CROSS JOIN fc LEFT JOIN cnt c ON c.isbn = b.isbn AND c.rn = 1 ),
 calc AS ( SELECT base.isbn, base.title, base.author, base.counted, base.count_date, base.counted_qty, base.counted_damaged,
   COALESCE(( SELECT sum(r.qty) FROM receipts r JOIN order_lines ol ON ol.id = r.order_line_id WHERE ol.isbn = base.isbn AND r.received_on >= base.count_date), 0::bigint) AS received_since,
   COALESCE(( SELECT count(*) FROM sales s JOIN shows sh ON sh.id = s.show_id WHERE s.isbn = base.isbn AND s.status = 'sold'::text AND s.stock_type = 'new'::text AND sh.show_date >= base.count_date), 0::bigint) AS sold_since,
   COALESCE(( SELECT count(*) FROM sales s JOIN shows sh ON sh.id = s.show_id WHERE s.isbn = base.isbn AND s.status = 'sold'::text AND s.stock_type = 'new'::text AND sh.show_date >= base.count_date AND s.notes ~ 'DAMAGED copy'), 0::bigint) AS damaged_sold_since,
   COALESCE(( SELECT sum(g.qty) FROM giveaways g WHERE g.isbn = base.isbn AND g.given_on >= base.count_date), 0::bigint) AS given_since,
   COALESCE(( SELECT sum(a.qty) FROM stock_adjustments a WHERE a.isbn = base.isbn AND a.adjusted_on >= base.count_date), 0::bigint) AS adjusted_since,
   COALESCE(( SELECT sum(d.qty * t.total_change) FROM damaged_stock d JOIN damage_types t ON t.name = d.damage_type WHERE d.isbn = base.isbn AND d.logged_on >= base.count_date), 0::bigint) AS damage_total_change,
   COALESCE(( SELECT sum(d.qty * t.damaged_change) FROM damaged_stock d JOIN damage_types t ON t.name = d.damage_type WHERE d.isbn = base.isbn AND d.logged_on >= base.count_date), 0::bigint) AS damage_damaged_change,
   COALESCE(( SELECT sum(abs(a.qty)) FROM stock_adjustments a JOIN adjustment_reasons ar ON ar.name = a.reason WHERE a.isbn = base.isbn AND ar.written_off), 0::bigint)
     + COALESCE(( SELECT sum(d.qty) FROM damaged_stock d JOIN damage_types t ON t.name = d.damage_type WHERE d.isbn = base.isbn AND t.written_off), 0::bigint) AS written_off,
   COALESCE(( SELECT sum(ls.qty_en_route) FROM order_line_status ls WHERE ls.isbn = base.isbn), 0::bigint) AS en_route,
   COALESCE(( SELECT sum(ls.qty_short) FROM order_line_status ls WHERE ls.isbn = base.isbn AND COALESCE(ls.short_status, 'waiting'::text) = 'waiting'::text), 0::numeric) AS possibly_coming,
   COALESCE(( SELECT pc.avg_landed_cost FROM book_purchase_cost pc WHERE pc.isbn = base.isbn), ( SELECT mc.unit_cost FROM manual_costs mc WHERE mc.isbn = base.isbn)) AS unit_cost
   FROM base ),
 tot AS ( SELECT calc.*,
   calc.counted_qty + calc.received_since - calc.sold_since - calc.given_since + calc.adjusted_since + calc.damage_total_change AS oh,
   GREATEST(0::bigint, calc.counted_damaged + calc.damage_damaged_change - calc.damaged_sold_since) AS dmg
   FROM calc )
 SELECT isbn, title, author, counted, count_date, counted_qty, received_since, sold_since, given_since, adjusted_since, damage_total_change,
   oh AS on_hand,
   dmg AS damaged_on_hand,
   oh - dmg AS good_on_hand,
   en_route, possibly_coming, written_off, unit_cost,
   round(oh::numeric * unit_cost, 2) AS value_on_hand,
   damaged_sold_since
 FROM tot
 WHERE counted OR received_since <> 0 OR sold_since <> 0 OR given_since <> 0 OR adjusted_since <> 0 OR damage_total_change <> 0 OR en_route <> 0;
