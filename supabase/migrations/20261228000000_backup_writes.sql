-- Make cloud backup writes possible.
--
-- The app saves with ON CONFLICT (item_id, user_id), but nothing made that pair
-- unique, so Postgres rejected every save with 42P10.
--
-- If a database already holds duplicate pairs, this fails and changes nothing.
-- That is deliberate: which copy to keep is a decision for whoever owns the data.
ALTER TABLE public.user_collection
  ADD CONSTRAINT user_collection_item_user_key UNIQUE (item_id, user_id);

-- Sets are listed before they are released. Under the old ceiling, one of next
-- year's sets on a wishlist failed the whole batch it was saved in.
ALTER TABLE public.catalog_cache
  DROP CONSTRAINT IF EXISTS catalog_cache_year_check;

ALTER TABLE public.catalog_cache
  ADD CONSTRAINT catalog_cache_year_check
  CHECK (year = 0 OR (year >= 1932 AND year <= EXTRACT(YEAR FROM now())::INT + 2));
