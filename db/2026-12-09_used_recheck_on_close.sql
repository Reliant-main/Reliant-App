-- Re-check a used show's sales against the used inventory when the show is closed (Rico, 2026-12-09).
-- A used sale normally takes its copy out of stock the moment it's saved. A sale that didn't
-- (its ISBN was added or fixed later, or the copy was missed) is matched again at Close show, when the
-- record is final: the oldest in-stock copy with the same code that was ALREADY in stock when the sale
-- happened (a copy scanned in after the sale is a different copy and is left alone). Each copy is used once.
-- used_recheck(show, false) = what it would do (for the closing summary); (show, true) = do it.
-- Held for the go-live block. Safe to run more than once.

create or replace function used_recheck(p_show integer, p_apply boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare s record; cp record; taken bigint[] := '{}'; out jsonb := '[]'::jsonb;
begin
  if auth.uid() is not null and not is_staff() then raise exception 'Sign in with a staff account'; end if;
  if p_apply and auth.uid() is not null and not is_manager() then raise exception 'Only an owner or manager can close a show'; end if;
  for s in
    select x.id, x.sale_number, x.scan_code, x.isbn, coalesce(x.logged_at, x.created_at) sold_at
      from sales x
     where x.show_id = p_show and x.stock_type = 'used' and x.status = 'sold' and x.used_copy_id is null
       and coalesce(x.scan_code, x.isbn) is not null
     order by coalesce(x.logged_at, x.created_at), x.id
  loop
    select c.id, c.scan_code, coalesce(t.title, '') title into cp
      from used_copies c left join used_titles t on t.isbn = c.scan_code
     where c.status = 'in stock' and not (c.id = any(taken))
       and (c.scan_code = s.scan_code or c.scan_code = s.isbn or (c.isbn is not null and c.isbn = s.isbn))
       and c.scanned_at <= s.sold_at
     order by c.scanned_at, c.id
     limit 1
     for update of c skip locked;
    if cp.id is null then continue; end if;
    taken := taken || cp.id;
    out := out || jsonb_build_array(jsonb_build_object('sale', s.id, 'sale_number', s.sale_number, 'copy', cp.id, 'isbn', cp.scan_code, 'title', cp.title));
    if p_apply then
      update sales set used_copy_id = cp.id where id = s.id and used_copy_id is null;
      update used_copies set status = 'sold' where id = cp.id and status = 'in stock';
    end if;
  end loop;
  return jsonb_build_object('count', jsonb_array_length(out), 'copies', out);
end $$;

revoke all on function used_recheck(integer, boolean) from public, anon;
grant execute on function used_recheck(integer, boolean) to authenticated;

-- Close show now runs the re-check first, and saves what it did in the closing summary.
create or replace function close_show(p_show integer)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v jsonb; r jsonb; rc jsonb;
begin
  if not is_manager() then raise exception 'Only an owner or manager can close a show'; end if;
  perform ful_guard(p_show);
  rc := used_recheck(p_show, true);       -- used shows: sales that never took their copy out of stock do it now
  v := close_preview(p_show);
  if rc is not null and (rc->>'count')::int > 0 then v := jsonb_set(coalesce(v, '{}'::jsonb), '{inventory_recheck}', rc, true); end if;
  r := used_route_apply(p_show);          -- used shows: unsold books leave stream inventory for their next stop
  if r is not null then v := jsonb_set(coalesce(v, '{}'::jsonb), '{routing}', r, true); end if;
  update shows set status = 'closed', closed_at = now(), closed_by = auth.uid() where id = p_show;
  insert into show_close_log (show_id, action, summary) values (p_show, 'closed', v);
  return v;
end $$;
