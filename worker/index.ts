import { WorkerEntrypoint } from "cloudflare:workers";
import { reconcileIncidentPointers } from "./services/incident-integrity";
import { readHubSummary, readHubEvents, deliverHubEvents } from "./services/hub-integration";
import type { Env } from "./env";
import app from "./app";
import { QUEUE_NAMES } from "./queue/schemas";
import { createQueueConsumer, type BatchLike } from "./queue/consumer";
import { handleDeadLetterBatch } from "./queue/dlq-consumer";
import { runSchedulerTick } from "./scheduler/scheduler";
import { queueBindingToQueueLike } from "./queue/producer";

const handleQueueBatch = createQueueConsumer();

export default {
  fetch: app.fetch,
  /**
   * One Worker consumes both queues (PRD §16.1, §16.6): batches are routed by
   * queue name — the main queue runs the job router; the DLQ consumer records
   * dead_letter_events then acks.
   */
  queue: (batch: MessageBatch, env: Env): Promise<void> => {
    if (batch.queue === QUEUE_NAMES.dlq) {
      return handleDeadLetterBatch(batch as unknown as BatchLike, env);
    }
    return handleQueueBatch(batch as unknown as BatchLike, env);
  },
  /**
   * The single production Cron Trigger (issue #10; PRD §15): minute slot,
   * heartbeat, due selection, batched enqueue, housekeeping dispatch. The
   * handler never performs target HTTP requests (PRD §15.2).
   */
  scheduled: (controller: ScheduledController, env: Env): Promise<void> => {
    return runSchedulerTick({
      env,
      queue: queueBindingToQueueLike(env.CHECK_QUEUE),
      now: new Date(controller.scheduledTime),
    }).finally(async () => { await reconcileIncidentPointers(env); await deliverHubEvents(env, 10); }).then(() => undefined);
  },
} satisfies ExportedHandler<Env>;

/** Private, named service-binding entrypoint; no public HTTP route. */
export class HubUptimeService extends WorkerEntrypoint<Env> {
  async summary() { return readHubSummary(this.env); }
  async events(after: number) { return readHubEvents(this.env, after); }
}
