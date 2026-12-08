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
CREATE TABLE hub_uptime_source_pin (
  id INTEGER PRIMARY KEY CHECK(id=1),
  generation TEXT NOT NULL CHECK(length(generation) BETWEEN 16 AND 80)
);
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

  -- Incident projection now belongs to the same transaction as the state
  -- CAS and outbox. A late listener cannot reopen a resolved incident once
  -- the compatible Worker is deployed (it detects this trigger).
  INSERT INTO incidents(id,monitor_id,status,opened_at,first_failure_at,
    trigger_check_id,open_reason_code,created_at,updated_at)
  SELECT 'inc_'||lower(hex(randomblob(16))),NEW.monitor_id,'open',
    NEW.last_checked_at,COALESCE(NEW.failure_sequence_started_at,NEW.last_checked_at),
    (SELECT CASE WHEN count(*)=1 THEN min(id) ELSE NULL END
    FROM check_results WHERE monitor_id=NEW.monitor_id
    AND scheduled_for=NEW.last_evaluated_scheduled_for AND completed_at=NEW.last_checked_at
    AND source='scheduled' AND affects_state=1 AND maintenance_excluded=0),NEW.last_reason_code,NEW.last_checked_at,NEW.last_checked_at
  WHERE NEW.status='down' AND NOT EXISTS (
    SELECT 1 FROM incidents WHERE monitor_id=NEW.monitor_id AND status='open');

  UPDATE incidents SET status='resolved',resolved_at=NEW.last_checked_at,
    recovery_check_id=(SELECT CASE WHEN count(*)=1 THEN min(id) ELSE NULL END
    FROM check_results WHERE monitor_id=NEW.monitor_id
    AND scheduled_for=NEW.last_evaluated_scheduled_for AND completed_at=NEW.last_checked_at
    AND source='scheduled' AND affects_state=1 AND maintenance_excluded=0),
    outage_duration_ms=max(0,CAST(round((julianday(NEW.last_checked_at)-julianday(opened_at))*86400000) AS INTEGER)),
    resolution_reason='recovered',updated_at=NEW.last_checked_at
  WHERE NEW.status='up' AND monitor_id=NEW.monitor_id AND status='open';

  UPDATE incidents SET status='closed_admin',resolved_at=NEW.updated_at,
    outage_duration_ms=max(0,CAST(round((julianday(NEW.updated_at)-julianday(opened_at))*86400000) AS INTEGER)),
    resolution_reason='monitor_disabled',updated_at=NEW.updated_at
  WHERE NEW.status='paused' AND monitor_id=NEW.monitor_id AND status='open';

  UPDATE monitor_state SET open_incident_id=(
    SELECT id FROM incidents WHERE monitor_id=NEW.monitor_id AND status='open'
  ) WHERE monitor_id=NEW.monitor_id AND state_version=NEW.state_version;
END;
-- Preserve outbox rows for cursor replay. Retention is a separate decision.
-- Source generation is externally managed, pinned, and checked by RPC.
-- Initial source/Hub pin must not be changed over old history. Restore
-- requires explicit owner rebaseline; no automated destructive recovery.
