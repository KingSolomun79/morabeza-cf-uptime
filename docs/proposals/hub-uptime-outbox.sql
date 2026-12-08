-- Unnumbered proposal: generate/register migration only after ledger review.
-- Atomic transition capture: a CAS loser, diagnostics-only update or
-- administrative pause cannot create a false downtime/recovery event.
--
-- Delivery hardening (bounded retries, backoff, diagnostics, poison
-- isolation — no head-of-line blocking):
--   attempts        — delivery attempts so far (bounded retry cap).
--   next_attempt_at — exponential backoff gate; NULL means due now.
--   last_error_class— bounded error class only ('timeout' | 'refused' |
--                     'unknown'); raw provider text is never persisted.
--   quarantined_at  — poison isolation: after the retry cap the row stays
--                     undelivered AND visible forever (it still appears in
--                     the events(after) reconciliation feed); it is never
--                     silently discarded and never deleted by retention.
CREATE TABLE hub_uptime_outbox (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id TEXT NOT NULL,
  state_version INTEGER NOT NULL CHECK(state_version>=0),
  kind TEXT NOT NULL CHECK(kind IN ('down','recovered','monitor_paused')),
  occurred_at TEXT NOT NULL,
  monitor_name TEXT NOT NULL,
  reason_code TEXT,
  delivered_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error_class TEXT CHECK(last_error_class IN ('timeout','refused','unknown')),
  quarantined_at TEXT,
  UNIQUE(monitor_id,state_version)
);
CREATE INDEX hub_uptime_pending_idx ON hub_uptime_outbox(sequence) WHERE delivered_at IS NULL;
CREATE TRIGGER hub_uptime_capture_transition
AFTER UPDATE OF status ON monitor_state
WHEN NEW.state_version=OLD.state_version+1 AND (
  (NEW.status='down' AND OLD.status IN ('unknown','up') AND NEW.last_evaluated_scheduled_for IS NOT NULL
    AND (OLD.last_evaluated_scheduled_for IS NULL OR NEW.last_evaluated_scheduled_for>OLD.last_evaluated_scheduled_for))
  OR (OLD.status='down' AND NEW.status='up' AND NEW.last_evaluated_scheduled_for IS NOT NULL
    AND (OLD.last_evaluated_scheduled_for IS NULL OR NEW.last_evaluated_scheduled_for>OLD.last_evaluated_scheduled_for))
  OR (OLD.status='down' AND NEW.status='paused')
)
BEGIN
  INSERT INTO hub_uptime_outbox(monitor_id,state_version,kind,occurred_at,monitor_name,reason_code)
  SELECT NEW.monitor_id,NEW.state_version,
    CASE NEW.status WHEN 'down' THEN 'down' WHEN 'up' THEN 'recovered' ELSE 'monitor_paused' END,
    CASE WHEN NEW.status='paused' THEN NEW.updated_at ELSE NEW.last_checked_at END,
    m.name, CASE WHEN NEW.status='down' THEN NEW.last_reason_code ELSE NULL END
  FROM monitors m WHERE m.id=NEW.monitor_id;
END;
-- Preserve outbox rows for cursor replay. Retention is a separate decision.
-- Restore/sequence-reset note: a restored source database can reuse
-- (monitor_id,state_version) identities; the UNIQUE constraint then fails
-- the CAPTURE INSERT loudly inside the CAS statement (writes stop, nothing
-- is silently acknowledged) — detection is structural, recovery is a
-- deliberate owner action. A source-instance generation fence remains a
-- prepared design; see docs/HUB-INTEGRATION.md.
