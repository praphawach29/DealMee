-- Drop the legacy COD columns on shops (3 Dec 2026).
--
-- Whether a shop takes cash on delivery lives in shops.cod_enabled, with the fee in
-- cod_fee_type / cod_fee_amount. The settings form writes those and the bot reads them
-- (src/lib/ai/codPolicy.ts). The older payment_cod / payment_cod_fee columns are read and
-- written by nothing, yet they could disagree with cod_enabled and mislead anyone looking
-- at the table. At the time of writing two shops disagreed:
--   JackShop     cod_enabled = true,  payment_cod = false  (cod_enabled is what the bot uses)
--   Bliss Aurae  cod_enabled = false, payment_cod = true   (ask the owner whether COD is meant to be on)
--
-- Check before running (lists every shop whose two values disagree):
--   SELECT id, name, cod_enabled, payment_cod, payment_cod_fee
--   FROM public.shops
--   WHERE coalesce(cod_enabled, false) IS DISTINCT FROM coalesce(payment_cod, false)
--      OR payment_cod_fee IS NOT NULL;
--
-- Safe to run more than once.

ALTER TABLE public.shops DROP COLUMN IF EXISTS payment_cod;
ALTER TABLE public.shops DROP COLUMN IF EXISTS payment_cod_fee;
