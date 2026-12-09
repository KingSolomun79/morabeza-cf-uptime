CREATE TABLE `hub_uptime_outbox` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`monitor_id` text NOT NULL,
	`state_version` integer NOT NULL,
	`kind` text NOT NULL,
	`occurred_at` text NOT NULL,
	`monitor_name` text NOT NULL,
	`reason_code` text,
	`delivered_at` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` text,
	`last_error_class` text,
	`quarantined_at` text,
	CONSTRAINT "hub_uptime_outbox_state_version" CHECK("hub_uptime_outbox"."state_version" >= 0),
	CONSTRAINT "hub_uptime_outbox_kind_domain" CHECK("hub_uptime_outbox"."kind" IN ('down','recovered','monitor_paused')),
	CONSTRAINT "hub_uptime_outbox_error_class_domain" CHECK("hub_uptime_outbox"."last_error_class" IN ('timeout','refused','unknown'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hub_uptime_outbox_identity_uq` ON `hub_uptime_outbox` (`monitor_id`,`state_version`);--> statement-breakpoint
CREATE INDEX `hub_uptime_pending_idx` ON `hub_uptime_outbox` (`sequence`) WHERE delivered_at IS NULL AND quarantined_at IS NULL;--> statement-breakpoint
CREATE TABLE `hub_uptime_source_pin` (
	`id` integer PRIMARY KEY NOT NULL,
	`generation` text NOT NULL,
	`blocked_reason` text,
	`blocked_at` text,
	CONSTRAINT "hub_uptime_source_pin_single_row" CHECK("hub_uptime_source_pin"."id" = 1),
	CONSTRAINT "hub_uptime_source_pin_generation_shape" CHECK(length("hub_uptime_source_pin"."generation") BETWEEN 16 AND 80),
	CONSTRAINT "hub_uptime_source_pin_reason_domain" CHECK("hub_uptime_source_pin"."blocked_reason" IN ('regressed','anchor_changed','generation_changed','conflicting_event')),
	CONSTRAINT "hub_uptime_source_pin_blocked_pair" CHECK(("hub_uptime_source_pin"."blocked_reason" IS NULL) = ("hub_uptime_source_pin"."blocked_at" IS NULL))
);
--> statement-breakpoint
-- Atomic incident projection (rev. 4 reliability correction), appended to
-- the generated outbox migration by hand: drizzle-kit does not model
-- triggers. The trigger belongs to the SAME transaction as the state CAS
-- and the outbox capture — incident creation, recovery, administrative
-- closure, pointer projection and the outbox row commit or roll back
-- together. The compatible Worker (worker/services/incident-integrity.ts)
-- detects this trigger via sqlite_master and skips the legacy post-CAS
-- incident listener; deploy the compatible code BEFORE installing this
-- migration and drain old queue/scheduler writers first (release manifest
-- rev. 4 gate order step 3). Never roll back to the old incident listener
-- while this trigger remains installed.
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
