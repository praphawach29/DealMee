-- Keep SLA sends independent of the follow-up job and its 60s function budget.
-- Requires the existing pg_cron / pg_net setup (20261030000000_pg_cron_follow_up).
-- Deploy POST /api/cron/helpdesk-sla and the ticket claim RPC before enabling.
-- Vault keys are shared with follow-up. Missing keys never trigger a request.
-- Stop: select cron.unschedule('dealmee-helpdesk-sla');
-- Inspect net._http_response for HTTP results; cron success only means queued.
-- Poll inside the 5-minute lease so a failed oldest batch doesn't block the next batch.
select cron.schedule('dealmee-helpdesk-sla', '*/2 * * * *', $job$
  select net.http_post(
    url := rtrim(trim(origin.decrypted_secret), '/') || '/api/cron/helpdesk-sla',
    headers := jsonb_build_object('Authorization', 'Bearer ' || trim(token.decrypted_secret),
                                  'Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  )
  from vault.decrypted_secrets origin cross join vault.decrypted_secrets token
  where origin.name = 'dealmee_app_url' and token.name = 'dealmee_cron_secret'
    and trim(origin.decrypted_secret) like 'https://%'
    and nullif(trim(token.decrypted_secret), '') is not null;
$job$);
