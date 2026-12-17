import "dotenv/config";

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Queue, QueueEvents } from "bullmq";

import { createRedisConnection } from "../src/lib/redis/redis.connection.js";
import type { RedisConfig } from "../src/lib/redis/redis.config.js";
import type { MonitorCheckJob } from "../src/queue/queue.types.js";
import { parseWorkerConfig } from "../src/worker/worker.config.js";
import {
  createWorkerRuntime,
  type WorkerService,
} from "../src/worker/worker.runtime.js";
import type { ClaimedMonitorExecution } from "../src/worker/worker.types.js";
import type { MonitorHttpCheckResult } from "../src/monitors/monitor-http-checker.js";

describe("generic regional worker — BullMQ/Redis integration", () => {
  const redisConfig: RedisConfig = {
    REDIS_URL: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
    REDIS_CONNECT_TIMEOUT_MS: Number(
      process.env.REDIS_CONNECT_TIMEOUT_MS ?? 5_000,
    ),
  };

  const config = parseWorkerConfig({
    WORKER_REGION_CODE: "ap-south-1",
    WORKER_CONCURRENCY: "2",
  });

  it("consumes a regional job and runs claim, HTTP-check and fenced completion", async () => {
    const executionId = randomUUID();
    const dispatchEventId = randomUUID();
    const payload: MonitorCheckJob = {
      executionId,
      dispatchEventId,
      regionCode: config.WORKER_REGION_CODE,
    };

    const claimed: ClaimedMonitorExecution = {
      executionId,
      probeId: randomUUID(),
      monitorId: randomUUID(),
      regionCode: config.WORKER_REGION_CODE,
      url: "https://example.com",
      timeoutMs: 10_000,
      attemptCount: 1,
      maxAttempts: 3,
      fencingToken: "1",
      leaseExpiresAt: new Date(Date.now() + 90_000),
    };

    const checkResult: MonitorHttpCheckResult = {
      status: "up",
      checkedAt: new Date(Date.now() - 1_000).toISOString(),
      completedAt: new Date().toISOString(),
      responseTimeMs: 1_000,
      httpStatusCode: 200,
      errorCode: null,
      errorMessage: null,
      redirectCount: 0,
    };

    const claimMonitorExecution = vi.fn().mockResolvedValue(claimed);
    const completeMonitorExecution = vi.fn().mockResolvedValue(true);
    const workerService = {
      claimMonitorExecution,
      completeMonitorExecution,
    } as unknown as WorkerService;
    const checkUrl = vi.fn().mockResolvedValue(checkResult);

    const runtime = createWorkerRuntime({
      config,
      redisConfig,
      workerService,
      workerId: `integration-${randomUUID()}`,
      checkUrl,
    });

    const queueConnection = createRedisConnection({
      url: redisConfig.REDIS_URL,
      connectionName: "nexus-worker-integration-queue",
      connectTimeout: redisConfig.REDIS_CONNECT_TIMEOUT_MS,
      maxRetriesPerRequest: 1,
    });
    const eventsConnection = createRedisConnection({
      url: redisConfig.REDIS_URL,
      connectionName: "nexus-worker-integration-events",
      connectTimeout: redisConfig.REDIS_CONNECT_TIMEOUT_MS,
      maxRetriesPerRequest: null,
    });

    const queue = new Queue<MonitorCheckJob>(runtime.queueName, {
      connection: queueConnection,
    });
    const events = new QueueEvents(runtime.queueName, {
      connection: eventsConnection,
    });

    try {
      await events.waitUntilReady();

      const job = await queue.add("monitor.check.requested", payload, {
        jobId: `worker-runtime-${randomUUID()}`,
      });

      const result = await job.waitUntilFinished(events, 15_000);

      expect(result).toEqual({
        outcome: "completed",
        executionId,
        status: "up",
      });
      expect(claimMonitorExecution).toHaveBeenCalledOnce();
      expect(checkUrl).toHaveBeenCalledWith("https://example.com", {
        timeoutMs: 10_000,
      });
      expect(completeMonitorExecution).toHaveBeenCalledOnce();
    } finally {
      await runtime.close();
      await events.close();
      await queue.close();

      if (queueConnection.status !== "end") await queueConnection.quit();
      if (eventsConnection.status !== "end") await eventsConnection.quit();
    }
  });
});
