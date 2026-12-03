-- Older unsent rows may have been suppressed intentionally. Only new findings are queued.
ALTER TABLE error_alert ADD COLUMN subject TEXT;
ALTER TABLE error_alert ADD COLUMN retry_until INTEGER;
ALTER TABLE error_alert ADD COLUMN send_claim TEXT;

CREATE INDEX error_alert_by_retry ON error_alert (retry_until) WHERE retry_until IS NOT NULL;
CREATE INDEX error_alert_by_claim ON error_alert (send_claim) WHERE send_claim IS NOT NULL;
