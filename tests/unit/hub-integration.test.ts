import { describe, expect, it, vi } from "vitest";
import { createTestDb, disposeTestDb, type TestD1 } from "../helpers/d1";
import {
  deliverHubEvents,
  monitorCategory,
  readHubEvents,
  readHubSummary,
} from "../../worker/services/hub-integration";
import proposal from "../../docs/proposals/hub-uptime-outbox.sql?raw";

/** Apply the unnumbered proposal to a real miniflare D1: comment lines are
 * stripped BEFORE statement splitting (proposal comments may contain
 * semicolons), then the single-line trigger body (D1 exec splits on
 * newlines).
 *
 * Since migration 0003_hub_uptime_outbox.sql the contract (pin + outbox +
 * capture trigger) is installed by createTestDb with EVERY migration set;
 * re-applying the proposal would collide with the committed migration.
 * The helper therefore verifies the trigger is present and no-ops — the
 * assertions below run against the exact committed migration contract. */
async function applyProposal(db: TestD1): Promise<void> {
  const row = await db.d1
    .prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='hub_uptime_capture_transition'")
    .first<{ sql: string }>();
  if (typeof row?.sql === "string" && row.sql.includes("INSERT INTO incidents")) return;
  const stripped = proposal
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join(" ");
  const triggerAt = stripped.indexOf("CREATE TRIGGER");
  for (const statement of stripped.slice(0, triggerAt).split(";")) {
    const sql = statement.trim();
    if (sql) await db.d1.exec(sql);
  }
  const end = stripped.indexOf("END;", triggerAt);
  await db.d1.exec(stripped.slice(triggerAt, end + 4).split("\n").join(" "));
}

async function seedMonitor(db: TestD1): Promise<void> {
  const now = "2026-12-08T12:00:00.000Z";
  await db.d1
    .prepare(
      "INSERT INTO clients(id,name,slug,created_at,updated_at) VALUES('c','Client','client',?1,?1)",
    )
    .bind(now)
    .run();
  await db.d1
    .prepare(
      "INSERT INTO monitors(id,client_id,name,url,next_check_at,created_at,updated_at) VALUES('m','c','Monitor','https://example.com',?1,?1,?1)",
    )
    .bind(now)
    .run();
  await db.d1
    .prepare("INSERT INTO monitor_state(monitor_id,status,updated_at) VALUES('m','up',?1)")
    .bind(now)
    .run();
}

/** The exact state-machine CAS shape: versioned update, guarded WHERE. */
function cas(db: TestD1) {
  return {
    toDown: (version: number, at: string, reason = "timeout") =>
      db.d1
        .prepare(
          "UPDATE monitor_state SET status='down',state_version=?2,last_evaluated_scheduled_for=?3,last_checked_at=?3,last_reason_code=?4 WHERE monitor_id='m' AND state_version=?1",
        )
        .bind(version - 1, version, at, reason),
    toUp: (version: number, at: string) =>
      db.d1
        .prepare(
          "UPDATE monitor_state SET status='up',state_version=?2,last_evaluated_scheduled_for=?3,last_checked_at=?3 WHERE monitor_id='m' AND state_version=?1",
        )
        .bind(version - 1, version, at),
    toPaused: (version: number, at: string) =>
      db.d1
        .prepare(
          "UPDATE monitor_state SET status='paused',state_version=?2,last_evaluated_scheduled_for=?3,updated_at=?3 WHERE monitor_id='m' AND state_version=?1",
        )
        .bind(version - 1, version, at),
    outOfOrderDown: (version: number, at: string) =>
      // A stale check: the scheduled_for goes BACKWARDS while the version
      // advances (a losing/out-of-order evaluation).
      db.d1
        .prepare(
          "UPDATE monitor_state SET status='down',state_version=?2,last_evaluated_scheduled_for=?3,last_checked_at=?3 WHERE monitor_id='m' AND state_version=?1",
        )
        .bind(version - 1, version, at),
  };
}

async function outboxRows(db: TestD1): Promise<
  { sequence: number; kind: string; delivered_at: string | null; attempts: number; quarantined_at: string | null; next_attempt_at: string | null }[]
> {
  const rows = await db.d1
    .prepare(
      "SELECT sequence,kind,delivered_at,attempts,quarantined_at,next_attempt_at FROM hub_uptime_outbox ORDER BY sequence",
    )
    .all<{
      sequence: number;
      kind: string;
      delivered_at: string | null;
      attempts: number;
      quarantined_at: string | null;
      next_attempt_at: string | null;
    }>();
  return rows.results;
}

describe("Hub Uptime integration proposal", () => {
  it("classifies only explicit unambiguous tags", () => {
    expect(monitorCategory('["type:worker","other"]')).toBe("worker");
    expect(monitorCategory('["type:api","type:website"]')).toBe("unclassified");
    expect(monitorCategory(null)).toBe("unclassified");
  });

  it("captures the confirmed-transition matrix on real D1", { timeout: 30_000 }, async () => {
    const db = await createTestDb();
    try {
      await applyProposal(db);
      await seedMonitor(db);
      const cas_ = cas(db);

      // DOWN threshold crossing captures.
      await cas_.toDown(1, "2026-12-08T12:01:00.000Z").run();
      // Continued failures do not duplicate.
      await cas_.toDown(2, "2026-12-08T12:02:00.000Z").run();
      // RECOVERED threshold crossing captures.
      await cas_.toUp(3, "2026-12-08T12:03:00.000Z").run();
      // Unknown-to-up does NOT emit a recovery: down again, then to unknown
      // (a diagnostics/pause-adjacent write), then up.
      await cas_.toDown(4, "2026-12-08T12:04:00.000Z").run();
      await db.d1
        .prepare(
          "UPDATE monitor_state SET status='unknown',state_version=5,last_evaluated_scheduled_for=?2 WHERE monitor_id='m' AND state_version=4",
        )
        .bind("2026-12-08T12:04:00.000Z", "2026-12-08T12:05:00.000Z")
        .run();
      await cas_.toUp(6, "2026-12-08T12:06:00.000Z").run();
      // Administrative pause after down is NOT a recovery: monitor_paused.
      await cas_.toDown(7, "2026-12-08T12:07:00.000Z").run();
      await cas_.toPaused(8, "2026-12-08T12:08:00.000Z").run();
      // Out-of-order/stale evaluation: version advances but scheduled_for
      // goes backwards — no alert.
      await db.d1
        .prepare(
          "UPDATE monitor_state SET status='up',state_version=9,last_evaluated_scheduled_for=?2,last_checked_at=?2 WHERE monitor_id='m' AND state_version=8",
        )
        .bind("2026-12-08T12:08:00.000Z", "2026-12-08T12:06:30.000Z")
        .run();
      // Losing CAS operation: stale version updates zero rows.
      const loser = await db.d1
        .prepare(
          "UPDATE monitor_state SET status='down',state_version=99,last_evaluated_scheduled_for='2026-12-08T12:09:00.000Z' WHERE monitor_id='m' AND state_version=3",
        )
        .run();
      expect(loser.meta.changes).toBe(0);
      // Maintenance/manual path: status never leaves 'up' — no trigger.
      await db.d1
        .prepare("UPDATE monitor_state SET last_checked_at=?2 WHERE monitor_id='m' AND state_version=9")
        .bind("2026-12-08T12:08:00.000Z", "2026-12-08T12:10:00.000Z")
        .run();

      // Confirmed captures: down(v1); down(v2) does NOT duplicate;
      // recovered(v3); down(v4); unknown(v5) and unknown->up(v6) emit
      // nothing; down(v7); pause(v8) is monitor_paused, NOT a recovery;
      // stale up(v9) from paused emits nothing.
      const expectedKinds = [
        "down",
        "recovered",
        "down",
        "down",
        "monitor_paused",
      ];
      const rows = await outboxRows(db);
      expect(rows.map((r) => r.kind)).toEqual(expectedKinds);
      const feed = await readHubEvents(
        { ...db.env, HUB_INTEGRATION_ENABLED: "true", UPTIME_SOURCE_GENERATION: "fixture-generation-01" },
        0,
      );
      expect(feed.items.map((x) => x.kind)).toEqual(expectedKinds);
    } finally {
      await disposeTestDb(db.mf);
    }
  });

  it("rollback of the CAS statement removes both the state change and the captured event", async () => {
    const db = await createTestDb();
    try {
      await applyProposal(db);
      await seedMonitor(db);
      // D1 batch is all-or-nothing: a batch whose second statement fails
      // rolls the whole unit back — the trigger's INSERT cannot survive
      // without the state change it captured.
      const cas_ = cas(db);
      const badFollowUp = db.d1.prepare(
        "UPDATE monitor_state SET no_such_column=1 WHERE monitor_id='m'",
      );
      await expect(db.d1.batch([cas_.toDown(1, "2026-12-08T12:01:00.000Z"), badFollowUp])).rejects.toThrow();
      expect((await outboxRows(db)).length).toBe(0);
      const state = await db.d1
        .prepare("SELECT status,state_version FROM monitor_state WHERE monitor_id='m'")
        .first<{ status: string; state_version: number }>();
      expect(state?.status).toBe("up");
      expect(state?.state_version).toBe(0);
    } finally {
      await disposeTestDb(db.mf);
    }
  });

  it("captures CAS state transitions durably and retries a lost acknowledgement", { timeout: 30_000 }, async () => {
    const db = await createTestDb();
    try {
      await applyProposal(db);
      await seedMonitor(db);
      const now = "2026-12-08T12:00:00.000Z";
      await db.d1
        .prepare("UPDATE monitor_state SET status='down',state_version=1,last_evaluated_scheduled_for=?2,last_checked_at=?2,last_reason_code='timeout' WHERE monitor_id='m' AND state_version=0")
        .bind(now, "2026-12-08T12:01:00.000Z")
        .run();
      await db.d1
        .prepare("UPDATE monitor_state SET status='down',state_version=2,last_evaluated_scheduled_for=?2,last_checked_at=?2 WHERE monitor_id='m' AND state_version=1")
        .bind(now, "2026-12-08T12:02:00.000Z")
        .run();
      await db.d1
        .prepare("UPDATE monitor_state SET status='up',state_version=3,last_evaluated_scheduled_for=?2,last_checked_at=?2 WHERE monitor_id='m' AND state_version=2")
        .bind(now, "2026-12-08T12:03:00.000Z")
        .run();
      const accept = vi.fn().mockRejectedValueOnce(new Error("lost ack")).mockResolvedValue({ accepted: true });
      const env = { ...db.env, HUB_INTEGRATION_ENABLED: "true", UPTIME_SOURCE_GENERATION: "fixture-generation-01", HUB_EVENT_SINK: { accept } };
      const feed = await readHubEvents(env, 0);
      expect(feed.items.map((x) => x.kind)).toEqual(["down", "recovered"]);
      // Pass 1 at 12:10: the lost ack fails sequence 1 (retry scheduled with
      // backoff) but does NOT block sequence 2, which delivers.
      await deliverHubEvents(env, 10, undefined, new Date("2026-12-08T12:10:00.000Z"));
      expect(accept).toHaveBeenCalledTimes(2);
      // Backoff gates the retry; after it expires the SAME bytes are sent
      // again and accepted (receiver-side idempotency).
      await deliverHubEvents(env, 10, undefined, new Date("2026-12-08T12:10:30.000Z"));
      expect(accept).toHaveBeenCalledTimes(2);
      await deliverHubEvents(env, 10, undefined, new Date("2026-12-08T12:12:00.000Z"));
      expect(accept).toHaveBeenCalledTimes(3);
      expect(accept.mock.calls[0]).toEqual(accept.mock.calls[2]);
      expect((await readHubEvents(env, 0)).items).toEqual(feed.items);
      await deliverHubEvents(env, 10, undefined, new Date("2026-12-08T12:13:00.000Z"));
      expect(accept).toHaveBeenCalledTimes(3);
    } finally {
      await disposeTestDb(db.mf);
    }
  });

  it("quarantines a poison event without blocking the backlog and keeps it in the replay feed", { timeout: 60_000 }, async () => {
    const db = await createTestDb();
    try {
      await applyProposal(db);
      await seedMonitor(db);
      const now = "2026-12-08T12:00:00.000Z";
      // Three confirmed transitions: the first will be the poison event.
      await db.d1
        .prepare("UPDATE monitor_state SET status='down',state_version=1,last_evaluated_scheduled_for=?2,last_checked_at=?2 WHERE monitor_id='m' AND state_version=0")
        .bind(now, "2026-12-08T12:01:00.000Z").run();
      await db.d1
        .prepare("UPDATE monitor_state SET status='up',state_version=2,last_evaluated_scheduled_for=?2,last_checked_at=?2 WHERE monitor_id='m' AND state_version=1")
        .bind(now, "2026-12-08T12:02:00.000Z").run();
      await db.d1
        .prepare("UPDATE monitor_state SET status='down',state_version=3,last_evaluated_scheduled_for=?2,last_checked_at=?2 WHERE monitor_id='m' AND state_version=2")
        .bind(now, "2026-12-08T12:03:00.000Z").run();
      // The Hub refuses sequence 1 forever (conflicting identity) but
      // accepts everything else.
      const accept = vi.fn(async (event: { sequence: number }) => {
        if (event.sequence === 1) return { accepted: false };
        return { accepted: true };
      });
      const env = { ...db.env, HUB_INTEGRATION_ENABLED: "true", UPTIME_SOURCE_GENERATION: "fixture-generation-01", HUB_EVENT_SINK: { accept } };
      // First pass: sequence 1 fails (scheduled for retry), 2 and 3 deliver.
      await deliverHubEvents(env, 10, undefined, new Date("2026-12-08T12:10:00.000Z"));
      const rows1 = await outboxRows(db);
      expect(rows1.find((r) => r.sequence === 1)?.delivered_at).toBeNull();
      expect(rows1.find((r) => r.sequence === 1)?.attempts).toBe(1);
      expect(rows1.find((r) => r.sequence === 1)?.next_attempt_at).toBeTruthy();
      expect(rows1.find((r) => r.sequence === 2)?.delivered_at).not.toBeNull();
      expect(rows1.find((r) => r.sequence === 3)?.delivered_at).not.toBeNull();
      // Backoff gates the retry: an immediate pass does not re-attempt.
      const callsAfterFirst = accept.mock.calls.length;
      await deliverHubEvents(env, 10, undefined, new Date("2026-12-08T12:10:30.000Z"));
      expect(accept.mock.calls.length).toBe(callsAfterFirst);
      // After the backoff expires the poison event is attempted again and,
      // past the retry cap, quarantined — while the feed keeps it visible.
      // Backoff doubles per attempt (1m,2m,4m,… capped at 60m), so walk the
      // clock forward until the cap is crossed (bounded loop). The 30-minute
      // step only bounds loop iterations — every crossed gate still attempts
      // once, so the ladder is identical with far fewer miniflare round trips
      // (each deliverHubEvents call now also verifies the source pin). The
      // bound covers ≥10 gates after the 12:00 first-attempt window.
      for (let minute = 12; minute <= 1422; minute += 30) {
        await deliverHubEvents(
          env,
          10,
          undefined,
          new Date(`2026-12-08T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00.000Z`),
        );
      }
      const rows2 = await outboxRows(db);
      const poison = rows2.find((r) => r.sequence === 1);
      expect(poison?.quarantined_at).toBeTruthy();
      expect(poison?.delivered_at).toBeNull();
      const feed = await readHubEvents(env, 0);
      expect(feed.items.map((x) => x.sequence)).toContain(1);
    } finally {
      await disposeTestDb(db.mf);
    }
  });

  it("summary exposes check-weighted 7d/30d windows and active-downtime start", { timeout: 30_000 }, async () => {
    const db = await createTestDb();
    try {
      await seedMonitor(db);
      const now = "2026-12-08T12:00:00.000Z";
      // Confirmed downtime: the migration-installed capture trigger now
      // projects the OPEN incident atomically inside this CAS update — the
      // incident anchor (trigger_check_id, outage start) is created by the
      // same statement, so no legacy fixture insert is needed.
      await db.d1
        .prepare("UPDATE monitor_state SET status='down',state_version=1,last_evaluated_scheduled_for=?2,last_checked_at=?2,last_reason_code='timeout' WHERE monitor_id='m' AND state_version=0")
        .bind(now, "2026-12-08T11:50:00.000Z")
        .run();
      await applyProposal(db); // contract already installed by migration 0003; verifies and no-ops
      const summary = await readHubSummary(
        { ...db.env, HUB_INTEGRATION_ENABLED: "true", UPTIME_SOURCE_GENERATION: "fixture-generation-01" },
        new Date("2026-12-08T12:00:00.000Z"),
      );
      expect(summary.version).toBe(1);
      expect(summary.counts.down).toBe(1);
      // 7d/30d fleet windows present, check-weighted (percentage derives
      // from eligible/healthy, never a mean of rounded percentages).
      for (const key of ["uptime7d", "uptime30d"] as const) {
        const window = summary[key];
        expect(typeof window.eligibleChecks).toBe("number");
        if (window.eligibleChecks > 0) {
          expect(window.percentage).toBe(
            Math.round((window.healthyChecks / window.eligibleChecks) * 10_000) / 100,
          );
        } else {
          expect(window.percentage).toBeNull();
        }
      }
      // Active downtime carries its start (first failure of the incident).
      expect(summary.down).toHaveLength(1);
      const incident = await db.d1
        .prepare("SELECT id,opened_at,trigger_check_id FROM incidents WHERE monitor_id='m' AND status='open'")
        .first<{ id: string; opened_at: string; trigger_check_id: string }>();
      expect(incident).toBeTruthy();
      expect(summary.down[0].incidentId).toBe(incident!.id);
      expect(summary.down[0].incidentStartedAt).toBe("2026-12-08T11:50:00.000Z");
      // The trigger anchored the outage start; with no check_results row in
      // this fixture the check anchor stays honestly NULL (never guessed).
      expect(incident!.opened_at).toBe("2026-12-08T11:50:00.000Z");
      expect(incident!.trigger_check_id).toBeNull();
    } finally {
      await disposeTestDb(db.mf);
    }
  });

  it("delivers a freshly confirmed transition before the historical backlog", { timeout: 30_000 }, async () => {
    const db = await createTestDb();
    try {
      await applyProposal(db);
      await seedMonitor(db);
      const now = "2026-12-08T12:00:00.000Z";
      // Historical backlog on OTHER monitors (undelivered).
      for (const monitorId of ["old-1", "old-2"]) {
        await db.d1
          .prepare(
            "INSERT INTO clients(id,name,slug,created_at,updated_at) VALUES(?1,?2,?1,?3,?3)",
          )
          .bind(monitorId, `Client ${monitorId}`, now)
          .run();
        await db.d1
          .prepare(
            "INSERT INTO monitors(id,client_id,name,url,next_check_at,created_at,updated_at) VALUES(?1,?1,?2,'https://example.com',?3,?3,?3)",
          )
          .bind(monitorId, `Monitor ${monitorId}`, now)
          .run();
        await db.d1
          .prepare("INSERT INTO monitor_state(monitor_id,status,updated_at) VALUES(?1,'up',?2)")
          .bind(monitorId, now)
          .run();
        await db.d1
          .prepare(
            "UPDATE monitor_state SET status='down',state_version=1,last_evaluated_scheduled_for=?2,last_checked_at=?2 WHERE monitor_id=?1 AND state_version=0",
          )
          .bind(monitorId, "2026-12-07T00:00:00.000Z")
          .run();
      }
      // Fresh downtime on the primary monitor NOW.
      await db.d1
        .prepare("UPDATE monitor_state SET status='down',state_version=1,last_evaluated_scheduled_for=?2,last_checked_at=?2 WHERE monitor_id='m' AND state_version=0")
        .bind(now, "2026-12-08T12:05:00.000Z").run();
      const order: number[] = [];
      const accept = vi.fn(async (event: { sequence: number }) => {
        order.push(event.sequence);
        return { accepted: true };
      });
      const env = { ...db.env, HUB_INTEGRATION_ENABLED: "true", UPTIME_SOURCE_GENERATION: "fixture-generation-01", HUB_EVENT_SINK: { accept } };
      await deliverHubEvents(env, 5, "m", new Date("2026-12-08T12:06:00.000Z"));
      // The fresh event (highest sequence) is delivered FIRST, then the
      // oldest-first backlog.
      expect(order[0]).toBe(3);
      expect(order).toEqual([3, 1, 2]);
    } finally {
      await disposeTestDb(db.mf);
    }
  });
});

it("atomically projects incident and pointer even without the post-CAS listener", { timeout: 30_000 }, async () => {
  const db = await createTestDb();
  try {
    await applyProposal(db);
    await seedMonitor(db);
    const at = "2026-12-08T12:01:00.000Z";
    await cas(db).toDown(1, at).run();
    const open = await db.d1.prepare("SELECT id,status,opened_at FROM incidents WHERE monitor_id='m'").first<{id:string;status:string;opened_at:string}>();
    expect(open).toMatchObject({status:"open",opened_at:at});
    expect(await db.d1.prepare("SELECT open_incident_id FROM monitor_state WHERE monitor_id='m'").first()).toMatchObject({open_incident_id:open?.id});
    await cas(db).toUp(2,"2026-12-08T12:02:00.000Z").run();
    expect(await db.d1.prepare("SELECT status,outage_duration_ms FROM incidents WHERE id=?").bind(open?.id).first()).toMatchObject({status:"resolved",outage_duration_ms:60000});
    expect(await db.d1.prepare("SELECT open_incident_id FROM monitor_state WHERE monitor_id='m'").first()).toMatchObject({open_incident_id:null});
  } finally { await disposeTestDb(db.mf); }
});

it("refuses to relabel history with another generation", { timeout: 30_000 }, async () => {
  const db = await createTestDb();
  try {
    await applyProposal(db);
    const env = { ...db.env, HUB_INTEGRATION_ENABLED: "true", UPTIME_SOURCE_GENERATION: "fixture-generation-01" };
    expect((await readHubEvents(env,0)).sourceGeneration).toBe("fixture-generation-01");
    await expect(readHubEvents({...env,UPTIME_SOURCE_GENERATION:"fixture-generation-02"},0)).rejects.toThrow("generation changed");
  } finally { await disposeTestDb(db.mf); }
});
