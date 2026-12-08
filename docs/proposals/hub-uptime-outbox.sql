-- Unnumbered proposal: generate/register migration only after ledger review.
-- Atomic transition capture: a CAS loser, diagnostics-only update or
-- administrative pause cannot create a false downtime/recovery event.
CREATE TABLE hub_uptime_outbox (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id TEXT NOT NULL,
  state_version INTEGER NOT NULL CHECK(state_version>=0),
  kind TEXT NOT NULL CHECK(kind IN ('down','recovered','monitor_paused')),
  occurred_at TEXT NOT NULL,
  monitor_name TEXT NOT NULL,
  reason_code TEXT,
  delivered_at TEXT,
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
