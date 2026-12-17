import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { databaseEnv } from "../config/database-env.js";
import { createDatabasePool } from "../lib/db/create-pool.js";
import { logger } from "../lib/logger.js";
import { parseRedisConfig } from "../lib/redis/redis.config.js";
import { parseWorkerConfig } from "./worker.config.js";
import { createWorkerService } from "./worker.service.js";
import { createWorkerRuntime } from "./worker.runtime.js";

const config = parseWorkerConfig();
const redisConfig = parseRedisConfig();

const pool = createDatabasePool({
  connectionString: databaseEnv.DATABASE_URL,
  max: config.WORKER_DB_POOL_MAX,
  applicationName: `nexus-worker-${config.WORKER_REGION_CODE}`,
});

const workerService = createWorkerService(pool);
const workerRuntime = createWorkerRuntime({
  config,
  redisConfig,
  workerService,
  workerId: `${hostname()}-${randomUUID()}`,
});

let shutdownPromise: Promise<void> | undefined;

function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shutdownPromise) return shutdownPromise;

  logger.info(
    { signal, workerId: workerRuntime.workerId, regionCode: config.WORKER_REGION_CODE },
    "Worker process shutdown requested",
  );

  shutdownPromise = (async () => {
    let shutdownFailed = false;

    try {
      await workerRuntime.close();
      logger.info({}, "BullMQ worker and Redis connection closed");
    } catch (error) {
      shutdownFailed = true;
      logger.error({ err: error }, "Failed to close BullMQ worker");
    }

    try {
      await pool.end();
      logger.info({}, "Worker database pool closed");
    } catch (error) {
      shutdownFailed = true;
      logger.error({ err: error }, "Failed to close worker database pool");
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

logger.info(
  {
    workerId: workerRuntime.workerId,
    regionCode: config.WORKER_REGION_CODE,
    queueName: workerRuntime.queueName,
    concurrency: config.WORKER_CONCURRENCY,
    databasePoolMax: config.WORKER_DB_POOL_MAX,
    executionLeaseMs: config.WORKER_EXECUTION_LEASE_MS,
  },
  "Regional monitor worker started",
);
