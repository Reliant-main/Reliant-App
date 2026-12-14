-- Store purchases from First Book: pass each line's front-end number through to receiving.
-- Before this, store_purchase_create received every line with no front-end number, so a
-- First Book store purchase always failed with "Enter the front-end number for every First Book title".
-- Only change from the 2026-12-09 version: the FB check up front, and 'front' added to the receive lines.
create or replace function public.store_purchase_create(p jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_sub numeric := 0; v_tax numeric := 0; v_lines numeric := 0; v_rate numeric; v_num text; v_n int;
  r jsonb; l jsonb; v_payload jsonb; v_made jsonb; v_order bigint; v_recv jsonb;
  v_fb boolean := upper(trim(coalesce(p->>'store_code', ''))) = 'FB';
begin
  if not is_manager() then raise exception 'Only an owner or manager can add store purchases'; end if;
  if jsonb_array_length(coalesce(p->'receipts', '[]')) = 0 then raise exception 'Add at least one receipt'; end if;
  if jsonb_array_length(coalesce(p->'lines', '[]')) = 0 then raise exception 'Add the books from the receipt'; end if;
  if (p->>'date') is null then raise exception 'Enter the purchase date'; end if;
  if (p->>'date')::date > current_date then raise exception 'The purchase date can''t be in the future'; end if;
  for r in select * from jsonb_array_elements(p->'receipts') loop
    if coalesce((r->>'subtotal')::numeric, -1) < 0 then raise exception 'Every receipt needs its subtotal'; end if;
    v_sub := v_sub + (r->>'subtotal')::numeric; v_tax := v_tax + coalesce((r->>'tax')::numeric, 0);
  end loop;
  for l in select * from jsonb_array_elements(p->'lines') loop
    v_lines := v_lines + coalesce((l->>'qty')::int, 0) * coalesce((l->>'price')::numeric, 0);
    if v_fb and coalesce((l->>'qty')::int, 0) > 0 then
      if nullif(l->>'front', '') is null then raise exception 'Enter the front-end number for every First Book title (0 if none)'; end if;
      if (l->>'front')::int < 0 or (l->>'front')::int > (l->>'qty')::int then
        raise exception 'Front end for "%" must be between 0 and %', coalesce(l->>'title', l->>'isbn'), (l->>'qty')::int; end if;
    end if;
  end loop;
  if abs(v_lines - v_sub) >= 0.02 then
    raise exception 'The books add up to $% but the receipt subtotals add up to $%. Fix the lines or the subtotals.', round(v_lines, 2), round(v_sub, 2);
  end if;
  v_rate := case when v_sub > 0 then v_tax / v_sub else 0 end;
  v_num := nullif(trim(p->>'order_number'), '');
  if v_num is null then
    v_num := upper(coalesce(nullif(trim(p->>'store_code'), ''), 'STORE')) || '-' || (p->>'date');
    select count(*) into v_n from orders where order_number = v_num or order_number like v_num || '-%';
    if v_n > 0 then v_num := v_num || '-' || (v_n + 1); end if;
  end if;
  v_payload := jsonb_build_object(
    'order_number', v_num, 'supplier_code', p->>'store_code', 'supplier_name', p->>'store_name', 'order_date', p->>'date',
    'shipping', 0, 'invoice_total', round(v_sub + v_tax, 2),
    'notes', concat_ws(' · ', 'Store purchase' || coalesce(' at ' || nullif(trim(p->>'location'), ''), ''),
                       jsonb_array_length(p->'receipts') || ' receipt' || case when jsonb_array_length(p->'receipts') = 1 then '' else 's' end,
                       'tax $' || round(v_tax, 2) || ' included in cost', nullif(trim(p->>'notes'), '')),
    'lines', (select jsonb_agg(jsonb_build_object('isbn', x->>'isbn', 'house', coalesce((x->>'house')::boolean, false), 'title', x->>'title', 'author', x->>'author',
                     'qty', (x->>'qty')::int, 'unit', (x->>'price')::numeric, 'landed', round((x->>'price')::numeric * (1 + v_rate), 4)))
              from jsonb_array_elements(p->'lines') x));
  v_made := order_create(v_payload);
  v_order := (v_made->>'order_id')::bigint;
  update orders set kind = 'store', store_location = nullif(trim(p->>'location'), '') where id = v_order;
  insert into order_receipts (order_id, seq, subtotal, tax)
  select v_order, coalesce((r2->>'seq')::int, ord::int), (r2->>'subtotal')::numeric, coalesce((r2->>'tax')::numeric, 0)
  from jsonb_array_elements(p->'receipts') with ordinality as t(r2, ord);

  -- books in hand: received on the purchase date. order_create skips qty <= 0 lines and inserts the rest
  -- in order, so the n-th kept input line is the n-th order line by id.
  v_recv := order_receive(jsonb_build_object('order_id', v_order, 'date', p->>'date',
    'lines', (select jsonb_agg(jsonb_build_object('line_id', ol.id, 'recv', ol.qty_ordered) || case when v_fb then jsonb_build_object('front', (x.ln->>'front')::int) else '{}'::jsonb end order by ol.id)
              from (select id, qty_ordered, row_number() over (order by id) rn from order_lines where order_id = v_order) ol
              left join (select ln, row_number() over (order by ord) rn
                         from jsonb_array_elements(p->'lines') with ordinality as t(ln, ord)
                         where coalesce((ln->>'qty')::int, 0) > 0) x on x.rn = ol.rn)));
  return v_made || jsonb_build_object('order_number', v_num, 'received', v_recv->'books', 'tax_rate', round(v_rate, 5));
end $function$;
