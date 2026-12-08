import type { Env } from "../env";
import { getDashboard } from "./dashboard";
import { getSystemState } from "../repositories/system";
import {
  fleetUptimeWindows,
  uptimeCountsByMonitor,
  type FleetUptimeWindow,
} from "./uptime";
import { DEFAULT_RAW_CHECK_RETENTION_DAYS, parseRetentionDays } from "./retention";
import { getDb } from "../lib/db";
import { logEvent } from "../lib/logging";

export interface HubUptimeEvent {
  version: 1;
  sourceGeneration: string;
  sequence: number;
  monitorId: string;
  stateVersion: number;
  kind: "down" | "recovered" | "monitor_paused";
  occurredAt: string;
  monitorName: string;
  reasonCode: string | null;
}
interface OutboxRow {
  sequence: number;
  monitor_id: string;
  state_version: number;
  kind: HubUptimeEvent["kind"];
  occurred_at: string;
  monitor_name: string;
  reason_code: string | null;
  attempts: number;
}
const PAGE = 50;
const projection =
  "sequence,monitor_id,state_version,kind,occurred_at,monitor_name,reason_code,attempts";
export async function sourceGeneration(env: Env): Promise<string> {
  const value = env.UPTIME_SOURCE_GENERATION;
  if (!value || !/^[a-zA-Z0-9_-]{16,80}$/.test(value)) throw new Error("Uptime source generation missing or invalid");
  // No old outbox rows are silently relabelled when config changes.
  await env.DB.prepare("INSERT INTO hub_uptime_source_pin(id,generation) VALUES(1,?1) ON CONFLICT(id) DO NOTHING").bind(value).run();
  const pin = await env.DB.prepare("SELECT generation FROM hub_uptime_source_pin WHERE id=1").first<{generation:string}>();
  if(pin?.generation!==value) throw new Error("Uptime source generation changed; owner rebaseline required");
  return value;
}
const mapEvent = (row: OutboxRow, generation: string): HubUptimeEvent => ({
  version: 1,
  sourceGeneration: generation,
  sequence: row.sequence,
  monitorId: row.monitor_id,
  stateVersion: row.state_version,
  kind: row.kind,
  occurredAt: row.occurred_at,
  monitorName: row.monitor_name,
  reasonCode: row.reason_code,
});

export type MonitorCategory = "website" | "worker" | "api" | "unclassified";
export function monitorCategory(tagsJson: string | null): MonitorCategory {
  try {
    const tags: unknown = JSON.parse(tagsJson ?? "[]");
    if (!Array.isArray(tags)) return "unclassified";
    const categories = new Set(tags.filter((tag) => tag === "type:website" || tag === "type:worker" || tag === "type:api"));
    if (categories.size !== 1) return "unclassified";
    const tag = [...categories][0];
    return tag === "type:website" ? "website" : tag === "type:worker" ? "worker" : "api";
  } catch { return "unclassified"; }
}

/** Cooperative timeout; a late RPC completion may still happen. Receiver
 * idempotency makes retry of that same event safe. */
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Hub RPC timeout")), ms);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

export async function readHubSummary(env: Env, now = new Date()) {
  if (env.HUB_INTEGRATION_ENABLED !== "true") throw new Error("Hub integration disabled");
  const generation = await sourceGeneration(env);
  const asOf = now.toISOString();
  const dashboard = await getDashboard(env, { now: asOf });
  const state = await getSystemState(env);
  const fleet = await fleetUptimeWindows(getDb(env), ["7d", "30d"], {
    windowEnd: asOf,
    rawCheckDays: parseRetentionDays(
      env.RAW_CHECK_RETENTION_DAYS,
      "RAW_CHECK_RETENTION_DAYS",
      DEFAULT_RAW_CHECK_RETENTION_DAYS,
    ),
  });
  const fleetWindow = (window: FleetUptimeWindow) => ({
    eligibleChecks: window.eligibleChecks,
    healthyChecks: window.healthyChecks,
    percentage: window.percentage,
  });
  // Do not use the rounded per-monitor percentages to calculate fleet uptime.
  const counts = await uptimeCountsByMonitor(getDb(env),
    new Date(now.getTime()-86_400_000).toISOString(), asOf);
  let eligible = 0, healthy = 0;
  for (const monitor of dashboard.monitors) {
    const value = counts.get(monitor.id);
    eligible += value?.eligible ?? 0;
    healthy += value?.healthy ?? 0;
  }
  const tagRows = await env.DB.prepare("SELECT id,tags_json FROM monitors WHERE archived_at IS NULL ORDER BY id LIMIT 10001").all<{id:string;tags_json:string|null}>();
  const categories = { website: 0, worker: 0, api: 0, unclassified: 0 };
  const categoriesLimited = tagRows.results.length > 10000;
  if (!categoriesLimited) for (const row of tagRows.results) categories[monitorCategory(row.tags_json)]++;
  const down = dashboard.monitors.filter(monitor => monitor.status === "down");
  return {
    version: 1 as const, sourceGeneration: generation, asOf, counts: dashboard.counts,
    categories: categoriesLimited ? null : categories,
    uptime24h: { eligibleChecks: eligible, healthyChecks: healthy,
      percentage: eligible ? Math.round(healthy / eligible * 10_000) / 100 : null },
    uptime7d: fleetWindow(fleet["7d"]),
    uptime30d: fleetWindow(fleet["30d"]),
    heartbeat: state?.lastSchedulerAt && state?.lastQueueConsumerAt ? dashboard.heartbeat.status : "unknown" as const,
    down: down.slice(0, PAGE).map(m => ({ id: m.id, name: m.name, lastCheckedAt: m.lastCheckedAt,
      incidentId: m.openIncidentId, incidentStartedAt: m.openIncidentStartedAt ?? null })),
    downTruncated: down.length > PAGE,
    recentRecoveries: dashboard.recentRecoveries.map(m => ({ monitorId: m.monitorId, monitorName: m.monitorName, resolvedAt: m.resolvedAt, outageDurationMs: m.outageDurationMs })),
  };
}

/** Immutable cursor feed; never expose arbitrary queries, credentials or target URLs. */
export async function readHubEvents(env: Env, after: number) {
  if (env.HUB_INTEGRATION_ENABLED !== "true") throw new Error("Hub integration disabled");
  if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid event cursor");
  const generation = await sourceGeneration(env);
  // One D1 batch snapshot: page, high-water and exact cursor anchor.
  const [rows, heads, anchors] = await env.DB.batch<OutboxRow>([
    env.DB.prepare("SELECT "+projection+" FROM hub_uptime_outbox WHERE sequence>? ORDER BY sequence LIMIT ?").bind(after,PAGE+1),
    env.DB.prepare("SELECT "+projection+" FROM hub_uptime_outbox ORDER BY sequence DESC LIMIT 1"),
    env.DB.prepare("SELECT "+projection+" FROM hub_uptime_outbox WHERE sequence=?").bind(after),
  ]);
  const items = rows.results.slice(0,PAGE).map(row => mapEvent(row,generation));
  return { version: 1 as const, sourceGeneration: generation,
    highWater: heads.results[0]?.sequence ?? 0,
    anchor: anchors.results[0] ? mapEvent(anchors.results[0],generation) : null,
    items, next: items.at(-1)?.sequence ?? after, more: rows.results.length>PAGE };
}

/** Delivery hardening (no head-of-line blocking):
 *  - one event's failure never aborts the rest of the batch;
 *  - attempts/backoff gate re-delivery instead of retrying every tick;
 *  - past the retry cap a poison event is QUARANTINED — still undelivered
 *    and visible in the events(after) feed, never silently discarded,
 *    never deleted;
 *  - priorityMonitorId lets the transition pipeline deliver the FRESHEST
 *    event of the monitor that just changed before the historical backlog
 *    (the minute scheduler keeps oldest-first for the bounded backlog). */
const MAX_ATTEMPTS = 10;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 3_600_000;
function backoffDelayMs(attempts: number): number {
  const shifted = Math.min(Math.max(attempts - 1, 0), 16);
  return Math.min(BACKOFF_BASE_MS * 2 ** shifted, BACKOFF_CAP_MS);
}
function errorClass(error: unknown): "timeout" | "refused" | "unknown" {
  if (error instanceof Error && error.message === "Hub refused event")
    return "refused";
  if (error instanceof Error && error.message === "Hub RPC timeout")
    return "timeout";
  return "unknown";
}
export async function deliverHubEvents(
  env: Env,
  limit: number,
  priorityMonitorId?: string,
  now: Date = new Date(),
): Promise<void> {
  if (env.HUB_INTEGRATION_ENABLED !== "true" || !env.HUB_EVENT_SINK) return;
  const nowIso = now.toISOString();
  const dueFilter =
    "delivered_at IS NULL AND quarantined_at IS NULL AND (next_attempt_at IS NULL OR next_attempt_at<=?1)";
  const selectArgs = [nowIso];
  try {
    const generation = await sourceGeneration(env);
    // Priority first: the freshest undelivered event of the monitor that
    // just transitioned, so a historical backlog cannot delay new downtime.
    const rows: OutboxRow[] = [];
    if (priorityMonitorId) {
      const priority = await env.DB.prepare(
        `SELECT ${projection} FROM hub_uptime_outbox WHERE monitor_id=?1 AND ${dueFilter.replace("?1", "?2")} ORDER BY sequence DESC LIMIT 1`,
      )
        .bind(priorityMonitorId, nowIso)
        .all<OutboxRow>();
      rows.push(...priority.results);
    }
    const backlog = await env.DB.prepare(
      `SELECT ${projection} FROM hub_uptime_outbox WHERE ${dueFilter} ORDER BY sequence LIMIT ?2`,
    )
      .bind(...selectArgs, Math.max(1, Math.min(10, limit)))
      .all<OutboxRow>();
    for (const row of backlog.results) {
      if (!rows.some((existing) => existing.sequence === row.sequence))
        rows.push(row);
    }
    for (const row of rows) {
      try {
        const result = await within(env.HUB_EVENT_SINK.accept(mapEvent(row,generation)), 2000);
        if (result?.accepted !== true) throw new Error("Hub refused event");
        await env.DB.prepare(
          "UPDATE hub_uptime_outbox SET delivered_at=?1, last_error_class=NULL WHERE sequence=?2 AND delivered_at IS NULL",
        )
          .bind(now.toISOString(), row.sequence)
          .run();
      } catch (error) {
        const attempts = row.attempts + 1;
        const cls = errorClass(error);
        if (attempts >= MAX_ATTEMPTS) {
          // Poison isolation: keep the row, keep it in the replay feed,
          // stop retrying. Diagnostics name it; nothing is discarded.
          await env.DB.prepare(
            "UPDATE hub_uptime_outbox SET attempts=?1, last_error_class=?2, quarantined_at=?3 WHERE sequence=?4 AND delivered_at IS NULL AND attempts=?5",
          )
            .bind(attempts, cls, now.toISOString(), row.sequence, row.attempts)
            .run();
          logEvent("hub.delivery_quarantined", {
            sequence: row.sequence,
            error_class: cls,
          });
        } else {
          const delay = backoffDelayMs(attempts);
          await env.DB.prepare(
            "UPDATE hub_uptime_outbox SET attempts=?1, last_error_class=?2, next_attempt_at=?3 WHERE sequence=?4 AND delivered_at IS NULL AND attempts=?5",
          )
            .bind(
              attempts,
              cls,
              new Date(now.getTime() + delay).toISOString(),
              row.sequence,
              row.attempts,
            )
            .run();
          logEvent("hub.delivery_retry_scheduled", {
            sequence: row.sequence,
            attempts,
            error_class: cls,
          });
        }
      }
    }
  } catch {
    logEvent("hub.delivery_deferred", { outcome: "retry_pending" });
  }
}
