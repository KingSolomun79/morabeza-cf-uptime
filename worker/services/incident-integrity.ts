import type { Env } from "../env";
import { logEvent } from "../lib/logging";

/** Presence of the exact new trigger contract, not just the old outbox
 * table: old schema keeps the original listener. No flag needed for the
 * local incident projection. Deploy compatible code BEFORE installing it. */
export async function atomicIncidentProjectionPresent(env: Env): Promise<boolean> {
  const row = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='hub_uptime_capture_transition'").first<{sql:string}>();
  return typeof row?.sql === "string" && row.sql.includes("INSERT INTO incidents(id,monitor_id,status,opened_at,first_failure_at,");
}

/** Repair only an objectively wrong pointer to a single canonical open
 * incident. Do not synthesize historical incidents or recovery timestamps.
 * Bounded minute pass; inconsistent state vs incident is an operator finding. */
export async function reconcileIncidentPointers(env: Env): Promise<void> {
  try {
    if (!(await atomicIncidentProjectionPresent(env))) return;
    const result = await env.DB.prepare(`UPDATE monitor_state SET open_incident_id=(
        SELECT id FROM incidents WHERE monitor_id=monitor_state.monitor_id AND status='open'
      ) WHERE monitor_id IN (
        SELECT s.monitor_id FROM monitor_state s JOIN incidents i ON i.monitor_id=s.monitor_id AND i.status='open'
        WHERE s.status='down' AND s.open_incident_id IS NOT i.id
        ORDER BY s.monitor_id LIMIT 20
      ) AND status='down' AND EXISTS(SELECT 1 FROM incidents WHERE monitor_id=monitor_state.monitor_id AND status='open')`).run();
    const bad = await env.DB.prepare(`SELECT s.monitor_id FROM monitor_state s
      WHERE (s.status='down' AND NOT EXISTS(SELECT 1 FROM incidents i WHERE i.monitor_id=s.monitor_id AND i.status='open'))
      OR (s.status<>'down' AND EXISTS(SELECT 1 FROM incidents i WHERE i.monitor_id=s.monitor_id AND i.status='open'))
      ORDER BY s.monitor_id LIMIT 1`).first<{monitor_id:string}>();
    if (bad) logEvent("incident.integrity_reconciliation_required", { outcome:"owner_review", monitorId:bad.monitor_id });
    if ((result.meta?.changes??0)>0) logEvent("incident.pointers_repaired",{count:result.meta.changes});
  } catch {
    logEvent("incident.integrity_unavailable",{outcome:"retry_pending"});
  }
}
