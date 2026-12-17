import { describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";

import { parseWorkerConfig } from "../src/worker/worker.config.js";
import {
  createMonitorCheckProcessor,
  type WorkerService,
} from "../src/worker/worker.runtime.js";
import type { MonitorCheckJob } from "../src/queue/queue.types.js";
import type { ClaimedMonitorExecution } from "../src/worker/worker.types.js";
import type { MonitorHttpCheckResult } from "../src/monitors/monitor-http-checker.js";

const payload: MonitorCheckJob = {
  executionId: "execution-1",
  dispatchEventId: "dispatch-1",
  regionCode: "ap-south-1",
};

const claimed: ClaimedMonitorExecution = {
  executionId: payload.executionId,
  probeId: "probe-1",
  monitorId: "monitor-1",
  regionCode: "ap-south-1",
  url: "https://example.com",
  timeoutMs: 10_000,
  attemptCount: 1,
  maxAttempts: 3,
  fencingToken: "1",
  leaseExpiresAt: new Date(Date.now() + 90_000),
};

const checkResult: MonitorHttpCheckResult = {
  status: "up",
  checkedAt: "2026-12-17T10:00:00.000Z",
  completedAt: "2026-12-17T10:00:01.000Z",
  responseTimeMs: 1_000,
  httpStatusCode: 200,
  errorCode: null,
  errorMessage: null,
  redirectCount: 0,
};

function makeJob(
  overrides: Partial<{ name: string; data: unknown }> = {},
): Job<MonitorCheckJob> {
  return {
    name: overrides.name ?? "monitor.check.requested",
    data: overrides.data ?? payload,
  } as Job<MonitorCheckJob>;
}

function makeService(
  overrides: Partial<{
    claim: ClaimedMonitorExecution | null;
    complete: boolean;
  }> = {},
) {
  const claimMonitorExecution = vi.fn().mockResolvedValue(
    overrides.claim === undefined ? claimed : overrides.claim,
  );
  const completeMonitorExecution = vi.fn().mockResolvedValue(
    overrides.complete ?? true,
  );

  return {
    service: {
      claimMonitorExecution,
      completeMonitorExecution,
    } as unknown as WorkerService,
    claimMonitorExecution,
    completeMonitorExecution,
  };
}

const config = parseWorkerConfig({
  WORKER_REGION_CODE: "ap-south-1",
});

describe("generic monitor-check processor", () => {
  it("claims, checks and persists a result using the fenced completion service", async () => {
    const { service, claimMonitorExecution, completeMonitorExecution } =
      makeService();
    const checkUrl = vi.fn().mockResolvedValue(checkResult);

    const processor = createMonitorCheckProcessor({
      config,
      workerId: "worker-test",
      workerService: service,
      checkUrl,
    });

    await expect(processor(makeJob())).resolves.toEqual({
      outcome: "completed",
      executionId: payload.executionId,
      status: "up",
    });

    expect(claimMonitorExecution).toHaveBeenCalledWith({
      executionId: payload.executionId,
      dispatchEventId: payload.dispatchEventId,
      regionCode: "ap-south-1",
      workerId: "worker-test",
      leaseMs: 90_000,
    });
    expect(checkUrl).toHaveBeenCalledWith("https://example.com", {
      timeoutMs: 10_000,
    });
    expect(completeMonitorExecution).toHaveBeenCalledWith({
      executionId: claimed.executionId,
      workerId: "worker-test",
      fencingToken: claimed.fencingToken,
      result: checkResult,
    });
  });

  it("does not claim or check a job from another region", async () => {
    const { service, claimMonitorExecution } = makeService();
    const checkUrl = vi.fn();

    const processor = createMonitorCheckProcessor({
      config,
      workerId: "worker-test",
      workerService: service,
      checkUrl,
    });

    await expect(
      processor(
        makeJob({
          data: { ...payload, regionCode: "us-east-1" },
        }),
      ),
    ).rejects.toThrow("does not match worker region");

    expect(claimMonitorExecution).not.toHaveBeenCalled();
    expect(checkUrl).not.toHaveBeenCalled();
  });

  it("acknowledges a duplicate or no-longer-claimable delivery as an ignored no-op", async () => {
    const { service } = makeService({ claim: null });
    const checkUrl = vi.fn();

    const processor = createMonitorCheckProcessor({
      config,
      workerId: "worker-test",
      workerService: service,
      checkUrl,
    });

    await expect(processor(makeJob())).resolves.toEqual({
      outcome: "ignored",
      reason: "not-claimable",
      executionId: payload.executionId,
    });

    expect(checkUrl).not.toHaveBeenCalled();
  });

  it("fails the job when fenced result persistence rejects completion", async () => {
    const { service } = makeService({ complete: false });
    const processor = createMonitorCheckProcessor({
      config,
      workerId: "worker-test",
      workerService: service,
      checkUrl: vi.fn().mockResolvedValue(checkResult),
    });

    await expect(processor(makeJob())).rejects.toThrow(
      "result was rejected by execution fencing",
    );
  });

  it("rejects unsupported job names and malformed payloads", async () => {
    const { service } = makeService();
    const processor = createMonitorCheckProcessor({
      config,
      workerId: "worker-test",
      workerService: service,
      checkUrl: vi.fn(),
    });

    await expect(
      processor(makeJob({ name: "unexpected.event" })),
    ).rejects.toThrow("Unsupported worker job name");

    await expect(
      processor(makeJob({ data: { executionId: "" } })),
    ).rejects.toThrow("invalid monitor-check job payload");
  });

  it("rejects an empty worker identity", () => {
    const { service } = makeService();

    expect(
      () =>
        createMonitorCheckProcessor({
          config,
          workerId: " ",
          workerService: service,
        }),
    ).toThrow("Worker ID must not be empty");
  });
});
