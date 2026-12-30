import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { databaseEnv } from "../config/database-env.js";
import { createDatabasePool } from "../lib/db/create-pool.js";
import { logger } from "../lib/logger.js";
import { parseRecoveryConfig } from "./recovery.config.js";
import { createRecoveryRunner } from "./recovery.runner.js";
import { createRecoveryService } from "./recovery.service.js";

const config = parseRecoveryConfig();
const recoveryId = `${hostname()}-${randomUUID()}`;

const pool = createDatabasePool({
  connectionString: databaseEnv.DATABASE_URL,
  max: config.RECOVERY_DB_POOL_MAX,
  applicationName: "nexus-recovery",
});

const recoveryService = createRecoveryService(pool);
const recoveryRunner = createRecoveryRunner({
  recoveryId,
  batchSize: config.RECOVERY_BATCH_SIZE,
  retryDelayMs: config.RECOVERY_RETRY_DELAY_MS,
  pollIntervalMs: config.RECOVERY_POLL_INTERVAL_MS,
  recoverExpiredExecutions: recoveryService.recoverExpiredExecutions,
});

let shutdownPromise: Promise<void> | undefined;

function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shutdownPromise) return shutdownPromise;

  logger.info({ signal, recoveryId }, "Recovery process shutdown requested");

  shutdownPromise = (async () => {
    let shutdownFailed = false;

    try {
      await recoveryRunner.stop();
      logger.info({}, "Recovery runner stopped");
    } catch (error) {
      shutdownFailed = true;
      logger.error({ err: error }, "Failed to stop recovery runner");
    }

    try {
      await pool.end();
      logger.info({}, "Recovery database pool closed");
    } catch (error) {
      shutdownFailed = true;
      logger.error({ err: error }, "Failed to close recovery database pool");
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

recoveryRunner.start();

logger.info(
  {
    recoveryId,
    batchSize: config.RECOVERY_BATCH_SIZE,
    retryDelayMs: config.RECOVERY_RETRY_DELAY_MS,
    pollIntervalMs: config.RECOVERY_POLL_INTERVAL_MS,
    databasePoolMax: config.RECOVERY_DB_POOL_MAX,
  },
  "Recovery process started",
);
