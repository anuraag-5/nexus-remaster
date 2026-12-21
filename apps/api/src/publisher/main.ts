import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { databaseEnv } from "../config/database-env.js";
import { createDatabasePool } from "../lib/db/create-pool.js";
import { logger } from "../lib/logger.js";
import { parseRedisConfig } from "../lib/redis/redis.config.js";
import { createQueueRegistry } from "../queue/queue.registry.js";
import { createPublisherRunner } from "./publisher.runner.js";
import { parsePublisherConfig } from "./publisher.config.js";
import { createPublisherService } from "./publisher.service.js";

const config = parsePublisherConfig();
const redisConfig = parseRedisConfig();

const publisherId = `${hostname()}-${randomUUID()}`;

const pool = createDatabasePool({
  connectionString: databaseEnv.DATABASE_URL,
  max: config.PUBLISHER_DB_POOL_MAX,
  applicationName: "nexus-publisher",
});

const publisherService = createPublisherService(pool);
const queueRegistry = createQueueRegistry({ pool, redisConfig });

const publisherRunner = createPublisherRunner({
  publisher: publisherService,
  queueRegistry,
  publisherId,
  batchSize: config.PUBLISHER_BATCH_SIZE,
  leaseMs: config.PUBLISHER_LEASE_MS,
  pollIntervalMs: config.PUBLISHER_POLL_INTERVAL_MS,
  publishConcurrency: config.PUBLISHER_CONCURRENCY,
});

let shutdownPromise: Promise<void> | undefined;

function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shutdownPromise) return shutdownPromise;

  logger.info({ signal, publisherId }, "Publisher process shutdown requested");

  shutdownPromise = (async () => {
    let shutdownFailed = false;

    // Finish the already-claimed batch before closing its queue resources.
    try {
      await publisherRunner.stop();
      logger.info({}, "Publisher runner stopped");
    } catch (error) {
      shutdownFailed = true;
      logger.error({ err: error }, "Failed to stop publisher runner");
    }

    // The queue registry owns the shared Redis connection.
    try {
      await queueRegistry.close();
      logger.info({}, "Publisher queue registry and Redis connection closed");
    } catch (error) {
      shutdownFailed = true;
      logger.error({ err: error }, "Failed to close publisher queue registry");
    }

    try {
      await pool.end();
      logger.info({}, "Publisher database pool closed");
    } catch (error) {
      shutdownFailed = true;
      logger.error({ err: error }, "Failed to close publisher database pool");
    }

    if (shutdownFailed) process.exitCode = 1;
  })();

  return shutdownPromise;
}

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});

process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});

publisherRunner.start();

logger.info(
  {
    publisherId,
    batchSize: config.PUBLISHER_BATCH_SIZE,
    leaseMs: config.PUBLISHER_LEASE_MS,
    pollIntervalMs: config.PUBLISHER_POLL_INTERVAL_MS,
    publishConcurrency: config.PUBLISHER_CONCURRENCY,
    databasePoolMax: config.PUBLISHER_DB_POOL_MAX,
  },
  "Publisher process started",
);
