-- The customer's sales checklist (8 Dec 2026).
--
-- Shops that turn on the finish check (shops.features.finish_check = true) get one extra
-- model call per reply: it judges whether the reply helped the customer as far as the bot
-- can go, and keeps a short checklist of the customer's goal across messages
-- (src/lib/ai/finishCheck.ts). The checklist is stored here and shown to the bot on the
-- customer's next message:
--   { "goal": "...", "done": ["..."], "todo": ["..."] }
-- It names items only ("ได้เบอร์โทรแล้ว"), never their values; the server masks phone,
-- email and long digit runs before saving.
--
-- Until this runs, the bot reads no checklist and the save logs a warning; replies are unaffected.
-- Safe to run more than once.

ALTER TABLE public.conversations ADD COLUMN IF NOT EXISTS sales_checklist JSONB;
