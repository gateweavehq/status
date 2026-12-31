-- One entry for one manual post, and one mail for one alert.

-- The caller's own id for a manual entry, and what was sent with it: the same id again answers with
-- the first entry, and with other content is refused. NULL for entries without an id.
ALTER TABLE incident ADD COLUMN request_id TEXT;
ALTER TABLE incident ADD COLUMN request_sent TEXT;
CREATE UNIQUE INDEX incident_by_request ON incident (request_id) WHERE request_id IS NOT NULL;

-- A run claims an incident's alert before it sends it: when, for the start (0) or the end (1), and
-- whether the claim was already taken over once (src/alerts.ts).
ALTER TABLE incident ADD COLUMN alert_claim_at INTEGER;
ALTER TABLE incident ADD COLUMN alert_claim_for INTEGER;
ALTER TABLE incident ADD COLUMN alert_takeovers INTEGER NOT NULL DEFAULT 0;
