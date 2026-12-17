-- Approved genres waiting to be written by shopify-fields: {"genre": ..., "subgenre"?: ..., "author"?: [...]}
alter table public.shopify_fields_items add column if not exists suggest jsonb;
create or replace function public.shopify_fields_suggest_next(n integer) returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('product_id', i.product_id, 'proposed', i.proposed, 'reasons', i.reasons, 'suggest', i.suggest)), '[]')
    from (select * from public.shopify_fields_items where status = 'review' and suggest is not null order by product_id limit n) i $$;
create or replace function public.shopify_fields_again_save(items jsonb, gone bigint[]) returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.shopify_fields_items t where t.status = 'review' and (t.product_id = any(gone)
     or t.product_id in (select (i->>'product_id')::bigint from jsonb_array_elements(items) i where jsonb_array_length(i->'reasons') = 0));
  update public.shopify_fields_items t set proposed = i->'proposed', reasons = array(select jsonb_array_elements_text(i->'reasons')), suggest = null, checked_at = now(), updated_at = now()
    from jsonb_array_elements(items) i where t.product_id = (i->>'product_id')::bigint and t.status = 'review';
  update public.shopify_fields_state set again_left = greatest(0, again_left - jsonb_array_length(items) - cardinality(gone)) where id and again_left is not null;   -- null must stay null
end $$;
revoke all on function public.shopify_fields_suggest_next(integer), public.shopify_fields_again_save(jsonb, bigint[]) from public, anon, authenticated;
grant execute on function public.shopify_fields_suggest_next(integer), public.shopify_fields_again_save(jsonb, bigint[]) to service_role;
