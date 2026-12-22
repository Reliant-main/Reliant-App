-- TikTok buyers who win a giveaway first were saved under their display name (e.g. "Turd Ferguson") and kept it
-- for the whole show, so their books couldn't be found by username (heropearce) in Fulfillment.
-- Now: (1) a giveaway win uses the username the same TikTok account had in an earlier show, when there is one;
--      (2) the first auction the buyer wins corrects the name. Whatnot and eBay are unchanged.
-- Buyer numbers, tickets, prices and chits work as before. HELD: apply only when no show is running.
-- Finds a buyer's earlier shows quickly.
create index if not exists live_buyers_platform_buyer_idx on public.live_buyers (platform_buyer_id);

CREATE OR REPLACE FUNCTION public.record_live_order(p_platform text, p_order jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_show_id bigint; v_buyer_id bigint; v_buyer_number integer; v_sale_id bigint;
  v_buyer jsonb := p_order->'buyer'; v_flag text;
  v_page boolean := coalesce(p_order->>'id', '') like 'PAGE-%';
  v_off text := nullif(p_order->>'official_order_id', '');
  v_amt numeric := nullif(p_order#>>'{amounts,subtotal,amount}', '')::numeric;
  v_rank jsonb := '{"awaiting_payment":1,"page_reader":1,"payment_failed":1.5,"paid":2,"cancelled":3}';
  cur record;
  v_user text := nullif(trim(v_buyer->>'username'), ''); v_disp text := nullif(trim(v_buyer->>'display_name'), '');
begin
  if p_order->>'show_id' is null then return jsonb_build_object('skipped', 'not a live show order'); end if;

  insert into live_shows (platform_code, platform_show_id) values (p_platform, p_order->>'show_id')
  on conflict (platform_code, platform_show_id) do nothing;
  select id into v_show_id from live_shows where platform_code = p_platform and platform_show_id = p_order->>'show_id' for update;

  if v_buyer is null or jsonb_typeof(v_buyer) = 'null' or v_buyer->>'id' is null then
    v_flag := 'buyer missing';
  else
    select id, buyer_number into v_buyer_id, v_buyer_number from live_buyers where live_show_id = v_show_id and platform_buyer_id = v_buyer->>'id';
    if v_buyer_id is null then
      -- TikTok's giveaway window gives only the display name: use the username this same account had in an earlier show
      if p_platform = 'TT' and p_order->>'transaction_type' = 'giveaway' and v_user is not distinct from v_disp then
        v_user := coalesce((select b.username from live_buyers b join live_shows s on s.id = b.live_show_id
                             where s.platform_code = 'TT' and b.platform_buyer_id = v_buyer->>'id' and b.username is distinct from b.display_name
                               and nullif(b.username, '') is not null order by b.id desc limit 1), v_user);
      end if;
      update live_shows set next_buyer_number = next_buyer_number + 1 where id = v_show_id returning next_buyer_number - 1 into v_buyer_number;
      insert into live_buyers (live_show_id, buyer_number, platform_buyer_id, username, display_name, customer_id)
      values (v_show_id, v_buyer_number, v_buyer->>'id', v_user, v_buyer->>'display_name',
              (select c.id from customers c where c.platform_code = p_platform and lower(c.username) = lower(v_user) limit 1))
      returning id into v_buyer_id;
    elsif p_platform = 'TT' and p_order->>'transaction_type' is distinct from 'giveaway' and v_user is not null and v_user is distinct from v_disp then
      -- the buyer was first seen through a giveaway, under the display name: an auction carries the real username
      update live_buyers b set username = v_user,
             customer_id = coalesce(b.customer_id, (select c.id from customers c where c.platform_code = p_platform and lower(c.username) = lower(v_user) limit 1))
       where b.id = v_buyer_id and b.username is distinct from v_user and (b.username is null or b.username is not distinct from b.display_name);
    end if;
  end if;

  if p_platform = 'WN' then
    if v_page then
      -- this page event already has a ticket (its own, or the official order it was matched to)
      select * into cur from live_sales where platform_code = 'WN' and (platform_order_id = p_order->>'id' or page_event_id = p_order->>'id') limit 1;
      if cur.id is null and v_off is not null then
        select * into cur from live_sales where platform_code = 'WN' and (platform_order_id = v_off or official_order_id = v_off) limit 1;
      end if;
      if cur.id is null and v_buyer_id is not null then   -- the official order got here first
        select s.* into cur from live_sales s where s.live_show_id = v_show_id and s.platform_code = 'WN' and s.page_event_id is null
           and s.platform_order_id not like 'PAGE-%' and s.live_buyer_id = v_buyer_id and s.subtotal = v_amt and s.received_at > now() - interval '20 minutes'
         order by s.received_at limit 1;
      end if;
      if cur.id is not null then
        update live_sales set
          page_event_id = coalesce(page_event_id, case when platform_order_id <> p_order->>'id' then p_order->>'id' end),
          official_order_id = coalesce(official_order_id, v_off, case when platform_order_id not like 'PAGE-%' then platform_order_id end),
          -- the page's payment status only counts until Whatnot's own order is attached
          status = case when official_order_id is null and platform_order_id like 'PAGE-%'
                         and coalesce((v_rank->>(p_order->>'status'))::numeric, 0) >= coalesce((v_rank->>status)::numeric, 0)
                        then p_order->>'status' else status end,
          pay_note = case when p_order->>'status' = 'payment_failed' then nullif(p_order->>'pay_note', '') when p_order->>'status' = 'paid' then null else pay_note end,
          live_buyer_id = coalesce(live_buyer_id, v_buyer_id),
          flag = case when coalesce(live_buyer_id, v_buyer_id) is null then 'buyer missing' when flag = 'buyer missing' then null else flag end
         where id = cur.id
        returning id, live_buyer_id into v_sale_id, v_buyer_id;
        select buyer_number into v_buyer_number from live_buyers where id = v_buyer_id;
        return jsonb_build_object('sale_id', v_sale_id, 'buyer_number', v_buyer_number, 'matched', true);
      end if;
    else
      -- an official order: does a page ticket already stand for it?
      select * into cur from live_sales where platform_code = 'WN' and official_order_id = p_order->>'id' limit 1;
      if cur.id is null and v_buyer_id is not null then
        select s.* into cur from live_sales s where s.live_show_id = v_show_id and s.platform_code = 'WN' and s.platform_order_id like 'PAGE-%'
           and s.official_order_id is null and s.live_buyer_id = v_buyer_id and s.subtotal = v_amt and s.received_at > now() - interval '20 minutes'
         order by s.received_at limit 1;
      end if;
      if cur.id is not null then
        update live_sales set official_order_id = p_order->>'id', status = p_order->>'status', pay_note = null,
               transaction_type = coalesce(p_order->>'transaction_type', transaction_type),
               subtotal = coalesce(v_amt, subtotal), total = coalesce(nullif(p_order#>>'{amounts,total,amount}', '')::numeric, total),
               order_created_at = coalesce(nullif(p_order->>'created_at', '')::timestamptz, order_created_at),
               raw = raw || jsonb_build_object('official', p_order)
         where id = cur.id returning id into v_sale_id;
        select buyer_number into v_buyer_number from live_buyers where id = cur.live_buyer_id;
        return jsonb_build_object('sale_id', v_sale_id, 'buyer_number', v_buyer_number, 'matched', true);
      end if;
    end if;
  end if;

  insert into live_sales (platform_code, platform_order_id, live_show_id, live_buyer_id, transaction_type,
                          subtotal, total, currency, status, order_created_at, flag, raw, official_order_id, page_event_id, pay_note)
  values (p_platform, p_order->>'id', v_show_id, v_buyer_id, p_order->>'transaction_type',
          v_amt, nullif(p_order#>>'{amounts,total,amount}','')::numeric, p_order#>>'{amounts,total,currency}', p_order->>'status',
          nullif(p_order->>'created_at','')::timestamptz, v_flag, p_order,
          case when p_platform = 'WN' and v_page then v_off end, case when v_page then p_order->>'id' end,
          case when p_order->>'status' = 'payment_failed' then nullif(p_order->>'pay_note', '') end)
  on conflict (platform_code, platform_order_id) do update
    -- page-read tickets: a later read never moves a payment status backwards (e.g. eBay shows old lots without "Paid" after a reload)
    set status = case when v_page and coalesce((v_rank->>excluded.status)::numeric, 0) < coalesce((v_rank->>live_sales.status)::numeric, 0)
                      then live_sales.status else excluded.status end,
        raw = case when live_sales.live_buyer_id is null then excluded.raw else live_sales.raw end,
        live_buyer_id = coalesce(live_sales.live_buyer_id, excluded.live_buyer_id),
        flag = case when coalesce(live_sales.live_buyer_id, excluded.live_buyer_id) is null then 'buyer missing'
                    when live_sales.flag = 'buyer missing' then null else live_sales.flag end
  returning id, live_buyer_id into v_sale_id, v_buyer_id;

  select buyer_number into v_buyer_number from live_buyers where id = v_buyer_id;
  return jsonb_build_object('sale_id', v_sale_id, 'buyer_number', v_buyer_number,
                            'flag', case when v_buyer_id is null then 'buyer missing' end);
end;
$function$;
