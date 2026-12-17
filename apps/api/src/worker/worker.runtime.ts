import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { Worker, type Job } from "bullmq";
import { z } from "zod";

import { logger } from "../lib/logger.js";
import { createRedisConnection } from "../lib/redis/redis.connection.js";
import type { RedisConfig } from "../lib/redis/redis.config.js";
import { getQueueName } from "../queue/queue.constants.js";
import type { MonitorCheckJob } from "../queue/queue.types.js";
import { checkMonitorUrl, type MonitorHttpCheckResult } from "../monitors/monitor-http-checker.js";
import type { WorkerConfig } from "./worker.config.js";
import type { createWorkerService } from "./worker.service.js";

const MONITOR_CHECK_EVENT = "monitor.check.requested";

const monitorCheckJobSchema = z.object({
  executionId: z.string().trim().min(1),
  dispatchEventId: z.string().trim().min(1),
  regionCode: z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
});

export type WorkerJobResult =
  | { outcome: "completed"; executionId: string; status: MonitorHttpCheckResult["status"] }
  | { outcome: "ignored"; reason: "not-claimable"; executionId: string };

export type WorkerService = ReturnType<typeof createWorkerService>;
export type MonitorUrlChecker = (
  url: string,
  options: { timeoutMs: number },
) => Promise<MonitorHttpCheckResult>;

export type MonitorCheckProcessorOptions = {
  config: WorkerConfig;
  workerId: string;
  workerService: WorkerService;
  checkUrl?: MonitorUrlChecker;
};

function validateProcessorOptions(options: MonitorCheckProcessorOptions): void {
  if (!options.workerId.trim()) {
    throw new Error("Worker ID must not be empty");
  }
}

export function createMonitorCheckProcessor(
  options: MonitorCheckProcessorOptions,
): (job: Job<MonitorCheckJob>) => Promise<WorkerJobResult> {
  validateProcessorOptions(options);

  const checkUrl = options.checkUrl ?? checkMonitorUrl;

  return async (job) => {
    if (job.name !== MONITOR_CHECK_EVENT) {
      throw new Error(`Unsupported worker job name: ${job.name}`);
    }

    const parsed = monitorCheckJobSchema.safeParse(job.data);
    if (!parsed.success) {
      throw new Error("Worker received an invalid monitor-check job payload");
    }

    const payload = parsed.data;

    if (payload.regionCode !== options.config.WORKER_REGION_CODE) {
      throw new Error(
        `Job region ${payload.regionCode} does not match worker region ${options.config.WORKER_REGION_CODE}`,
      );
    }

    const claimed = await options.workerService.claimMonitorExecution({
      executionId: payload.executionId,
      dispatchEventId: payload.dispatchEventId,
      regionCode: options.config.WORKER_REGION_CODE,
      workerId: options.workerId,
      leaseMs: options.config.WORKER_EXECUTION_LEASE_MS,
    });

    // Duplicate delivery, an already-settled execution, or a resource
    // that is no longer eligible is an acknowledged no-op.
    if (!claimed) {
      return {
        outcome: "ignored",
        reason: "not-claimable",
        executionId: payload.executionId,
      };
    }

    const result = await checkUrl(claimed.url, {
      timeoutMs: claimed.timeoutMs,
    });

    const persisted = await options.workerService.completeMonitorExecution({
      executionId: claimed.executionId,
      workerId: options.workerId,
      fencingToken: claimed.fencingToken,
      result,
    });

    if (!persisted) {
      throw new Error(
        `Worker result was rejected by execution fencing: ${claimed.executionId}`,
      );
    }

    return {
      outcome: "completed",
      executionId: claimed.executionId,
      status: result.status,
    };
  };
}

export type WorkerRuntimeOptions = {
  config: WorkerConfig;
  redisConfig: RedisConfig;
  workerService: WorkerService;
  workerId?: string;
  checkUrl?: MonitorUrlChecker;
};

export function createWorkerRuntime(options: WorkerRuntimeOptions) {
  const workerId =
    options.workerId ?? `${hostname()}-${randomUUID()}`;

  const connection = createRedisConnection({
    url: options.redisConfig.REDIS_URL,
    connectionName: `nexus-worker-${options.config.WORKER_REGION_CODE}`,
    connectTimeout: options.redisConfig.REDIS_CONNECT_TIMEOUT_MS,
    // BullMQ workers require blocking commands to wait indefinitely.
    maxRetriesPerRequest: null,
  });

  const processor = createMonitorCheckProcessor({
    config: options.config,
    workerId,
    workerService: options.workerService,
    checkUrl: options.checkUrl,
  });

  const queueName = getQueueName(options.config.WORKER_REGION_CODE);
  const worker = new Worker<MonitorCheckJob, WorkerJobResult>(
    queueName,
    processor,
    {
      connection,
      concurrency: options.config.WORKER_CONCURRENCY,
    },
  );

  worker.on("completed", (job, result) => {
    logger.info(
      { jobId: job.id, workerId, regionCode: options.config.WORKER_REGION_CODE, result },
      "Monitor check job completed",
    );
  });

  worker.on("failed", (job, error) => {
    logger.error(
      {
        err: error,
        jobId: job?.id,
        workerId,
        regionCode: options.config.WORKER_REGION_CODE,
      },
      "Monitor check job failed",
    );
  });

  worker.on("stalled", (jobId) => {
    logger.warn(
      { jobId, workerId, regionCode: options.config.WORKER_REGION_CODE },
      "Monitor check job stalled",
    );
  });

  worker.on("error", (error) => {
    logger.error(
      { err: error, workerId, regionCode: options.config.WORKER_REGION_CODE },
      "BullMQ worker error",
    );
  });

  let closePromise: Promise<void> | undefined;

  function close(): Promise<void> {
    if (closePromise) return closePromise;

    closePromise = (async () => {
      // Gracefully stop fetching new jobs and wait for active processors.
      await worker.close();
      if (connection.status !== "end") {
        await connection.quit();
      }
    })();

    return closePromise;
  }

  return {
    worker,
    workerId,
    queueName,
    close,
  };
}
