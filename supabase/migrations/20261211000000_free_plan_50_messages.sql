-- Free plan: 50 AI messages / month (was 100), and track when the shop owner last
-- opened the dashboard so idle Free shops can be paused (src/lib/billing/trial.ts).
-- New shops still get 14 days / 300 messages first.
UPDATE public.plans
SET messages = 50,
    features = ARRAY['ข้อความ AI 50 ข้อความ/เดือน', 'ตอบแชท LINE OA และ Messenger', 'ระบบแชทสด (Inbox)']
WHERE key = 'free';

ALTER TABLE public.shops ADD COLUMN IF NOT EXISTS owner_last_seen_at timestamptz;

-- Start every existing shop's clock now so none is paused on day one
UPDATE public.shops SET owner_last_seen_at = now() WHERE owner_last_seen_at IS NULL;
