-- Applied 2026-12-28 (migration used_copy_lookup_indexes_2026_12_28), with no show running.
-- Lookup indexes for taking a scanned used book back out (used-scan "undo"). Each undo read every row of used_scans
-- twice: once to clear the scan's link, once for the foreign key check when the copy is deleted. That tied up
-- the database and held up chits during live shows. Adds indexes only: no data, permissions or functions change.
-- sales and rejects already have theirs.
set lock_timeout = '5s';
create index if not exists used_scans_used_copy_id_idx on public.used_scans (used_copy_id) where used_copy_id is not null;
create index if not exists used_scans_accept_copy_id_idx on public.used_scans (accept_copy_id) where accept_copy_id is not null;
create index if not exists live_sale_items_used_copy_id_idx on public.live_sale_items (used_copy_id) where used_copy_id is not null;
reset lock_timeout;

-- To undo:
-- drop index if exists public.used_scans_used_copy_id_idx, public.used_scans_accept_copy_id_idx, public.live_sale_items_used_copy_id_idx;
