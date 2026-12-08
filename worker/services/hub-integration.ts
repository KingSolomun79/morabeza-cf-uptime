import type { Env } from "../env";
import { getDashboard } from "./dashboard";
import { getSystemState } from "../repositories/system";
import { uptimeCountsByMonitor } from "./uptime";
import { getDb } from "../lib/db";
import { logEvent } from "../lib/logging";

export interface HubUptimeEvent {
  version: 1;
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
}
const PAGE = 50;
const projection = "sequence,monitor_id,state_version,kind,occurred_at,monitor_name,reason_code";
const mapEvent = (row: OutboxRow): HubUptimeEvent => ({
  version: 1, sequence: row.sequence, monitorId: row.monitor_id,
  stateVersion: row.state_version, kind: row.kind, occurredAt: row.occurred_at,
  monitorName: row.monitor_name, reasonCode: row.reason_code,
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
  const asOf = now.toISOString();
  const dashboard = await getDashboard(env, { now: asOf });
  const state = await getSystemState(env);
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
    version: 1 as const, asOf, counts: dashboard.counts,
    categories: categoriesLimited ? null : categories,
    uptime24h: { eligibleChecks: eligible, healthyChecks: healthy,
      percentage: eligible ? Math.round(healthy / eligible * 10_000) / 100 : null },
    heartbeat: state?.lastSchedulerAt && state?.lastQueueConsumerAt ? dashboard.heartbeat.status : "unknown" as const,
    down: down.slice(0, PAGE).map(m => ({ id: m.id, name: m.name, lastCheckedAt: m.lastCheckedAt, incidentId: m.openIncidentId })),
    downTruncated: down.length > PAGE,
    recentRecoveries: dashboard.recentRecoveries.map(m => ({ monitorId: m.monitorId, monitorName: m.monitorName, resolvedAt: m.resolvedAt, outageDurationMs: m.outageDurationMs })),
  };
}

/** Immutable cursor feed; never expose arbitrary queries, credentials or target URLs. */
export async function readHubEvents(env: Env, after: number) {
  if (env.HUB_INTEGRATION_ENABLED !== "true") throw new Error("Hub integration disabled");
  if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid event cursor");
  const rows = await env.DB.prepare(
    "SELECT "+projection+" FROM hub_uptime_outbox WHERE sequence>? ORDER BY sequence LIMIT ?",
  ).bind(after,PAGE+1).all<OutboxRow>();
  const items = rows.results.slice(0,PAGE).map(mapEvent);
  return { version: 1 as const, items, next: items.at(-1)?.sequence ?? after, more: rows.results.length>PAGE };
}

/** Immediate best-effort push plus minute-scheduler retry. The durable outbox
 * survives a lost response, and Hub acceptance must be idempotent. No email,
 * no arbitrary fetch. A failed integration cannot break the original monitor.
 * Duplicate concurrent sends are allowed; dedupe is receiver-side. */
export async function deliverHubEvents(env: Env, limit: number): Promise<void> {
  if (env.HUB_INTEGRATION_ENABLED !== "true" || !env.HUB_EVENT_SINK) return;
  try {
    const rows = await env.DB.prepare(
      "SELECT "+projection+" FROM hub_uptime_outbox WHERE delivered_at IS NULL ORDER BY sequence LIMIT ?",
    ).bind(Math.max(1,Math.min(10,limit))).all<OutboxRow>();
    for (const row of rows.results) {
      const result = await within(env.HUB_EVENT_SINK.accept(mapEvent(row)), 2000);
      if (result?.accepted !== true) throw new Error("Hub refused event");
      await env.DB.prepare("UPDATE hub_uptime_outbox SET delivered_at=? WHERE sequence=? AND delivered_at IS NULL")
        .bind(new Date().toISOString(),row.sequence).run();
    }
  } catch {
    logEvent("hub.delivery_deferred", { outcome: "retry_pending" });
  }
}
