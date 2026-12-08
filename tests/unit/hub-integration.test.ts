import { describe, expect, it, vi } from "vitest";
import { createTestDb, disposeTestDb } from "../helpers/d1";
import { deliverHubEvents, monitorCategory, readHubEvents } from "../../worker/services/hub-integration";
import proposal from "../../docs/proposals/hub-uptime-outbox.sql?raw";

describe("Hub Uptime integration proposal", () => {
  it("classifies only explicit unambiguous tags", () => {
    expect(monitorCategory('["type:worker","other"]')).toBe("worker");
    expect(monitorCategory('["type:api","type:website"]')).toBe("unclassified");
    expect(monitorCategory(null)).toBe("unclassified");
  });
  it("captures CAS state transitions durably and retries a lost acknowledgement", async () => {
    const db=await createTestDb();
    try {
      // D1 exec accepts single-line statements. Keep trigger body intact.
      const trigger=proposal.indexOf("CREATE TRIGGER");
      const setup=proposal.slice(0,trigger).split(";").filter(x=>x.trim());
      for(const sql of setup) await db.d1.exec(sql.split("\n").filter(l=>!l.trim().startsWith("--")).join(" ").trim());
      await db.d1.exec(proposal.slice(trigger,proposal.indexOf("END;",trigger)+4).split("\n").join(" "));
      const now="2026-12-08T12:00:00.000Z";
      await db.d1.prepare("INSERT INTO clients(id,name,slug,created_at,updated_at) VALUES('c','Client','client',?,?)").bind(now,now).run();
      await db.d1.prepare("INSERT INTO monitors(id,client_id,name,url,next_check_at,created_at,updated_at) VALUES('m','c','Monitor','https://example.com',?,?,?)").bind(now,now,now).run();
      await db.d1.prepare("INSERT INTO monitor_state(monitor_id,status,updated_at) VALUES('m','up',?)").bind(now).run();
      await db.d1.prepare("UPDATE monitor_state SET status='down',state_version=1,last_evaluated_scheduled_for=?,last_checked_at=?,last_reason_code='timeout' WHERE monitor_id='m' AND state_version=0").bind(now,now).run();
      await db.d1.prepare("UPDATE monitor_state SET status='down',state_version=2,last_evaluated_scheduled_for=?,last_checked_at=? WHERE monitor_id='m' AND state_version=1").bind("2026-12-08T12:01:00.000Z","2026-12-08T12:01:00.000Z").run();
      await db.d1.prepare("UPDATE monitor_state SET status='up',state_version=3,last_evaluated_scheduled_for=?,last_checked_at=? WHERE monitor_id='m' AND state_version=2").bind("2026-12-08T12:02:00.000Z","2026-12-08T12:02:00.000Z").run();
      const accept=vi.fn().mockRejectedValueOnce(new Error("lost ack")).mockResolvedValue({accepted:true});
      const env={...db.env,HUB_INTEGRATION_ENABLED:"true",HUB_EVENT_SINK:{accept}};
      const feed=await readHubEvents(env,0);
      expect(feed.items.map(x=>x.kind)).toEqual(["down","recovered"]);
      await deliverHubEvents(env,10);
      expect(accept).toHaveBeenCalledTimes(1);
      await deliverHubEvents(env,10);
      expect(accept).toHaveBeenCalledTimes(3);
      expect(accept.mock.calls[0]).toEqual(accept.mock.calls[1]);
      expect((await readHubEvents(env,0)).items).toEqual(feed.items);
      await deliverHubEvents(env,10);
      expect(accept).toHaveBeenCalledTimes(3);
    } finally { await disposeTestDb(db.mf); }
  });
});
