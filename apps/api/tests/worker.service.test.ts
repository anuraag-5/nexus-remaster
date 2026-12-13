import type { Pool, PoolClient } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createWorkerService } from "../src/worker/worker.service.js";

const validInput = {
  executionId: "execution-1",
  dispatchEventId: "dispatch-event-1",
  regionCode: "ap-south-1",
  workerId: "worker-ap-south-1-1",
  leaseMs: 90_000,
};

describe("Worker service", () => {
  let pool: Pool;
  let client: PoolClient;
  let connect: ReturnType<typeof vi.fn>;
  let query: ReturnType<typeof vi.fn>;
  let release: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();

    query = vi.fn();
    release = vi.fn();

    client = {
      query,
      release,
    } as unknown as PoolClient;

    connect = vi.fn().mockResolvedValue(client);

    pool = {
      connect,
      query: vi.fn(),
    } as unknown as Pool;

    query.mockImplementation(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    });
  });

  it("claims an eligible execution in a transaction", async () => {
    const claimedExecution = {
      executionId: "execution-1",
      probeId: "probe-1",
      monitorId: "monitor-1",
      regionCode: "ap-south-1",
      url: "https://example.com",
      timeoutMs: 10_000,
      attemptCount: 1,
      maxAttempts: 3,
      fencingToken: "1",
      leaseExpiresAt: new Date("2026-12-13T10:00:00.000Z"),
    };

    query.mockImplementation(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT") {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [claimedExecution], rowCount: 1 };
    });

    const service = createWorkerService(pool);

    await expect(service.claimMonitorExecution(validInput)).resolves.toEqual(
      claimedExecution,
    );

    expect(query).toHaveBeenCalledTimes(3);
    const [beginCall, claimCall, commitCall] = query.mock.calls;

    expect(beginCall?.[0]).toBe("BEGIN");
    expect(commitCall?.[0]).toBe("COMMIT");
    expect(claimCall?.[0]).toContain("FOR UPDATE OF x SKIP LOCKED");
    expect(claimCall?.[0]).toContain(
      "oe.event_type = 'monitor.check.requested'",
    );
    expect(claimCall?.[0]).toContain(
      "oe.status IN ('publishing', 'published')",
    );
    expect(claimCall?.[0]).toContain("x.status IN ('pending', 'queued')");
    expect(claimCall?.[0]).toContain("x.attempt_count < x.max_attempts");
    expect(claimCall?.[0]).toContain("p.region_code = $3");
    expect(claimCall?.[0]).toContain("fencing_token = x.fencing_token + 1");
    expect(claimCall?.[0]).toContain(
      "attempt_count = x.attempt_count + 1",
    );
    expect(claimCall?.[1]).toEqual([
      validInput.dispatchEventId,
      validInput.executionId,
      validInput.regionCode,
      validInput.workerId,
      validInput.leaseMs,
    ]);
    expect(release).toHaveBeenCalledOnce();
  });

  it("returns null when the dispatch cannot claim an execution", async () => {
    const service = createWorkerService(pool);

    await expect(service.claimMonitorExecution(validInput)).resolves.toBeNull();
    expect(query).toHaveBeenCalledWith("COMMIT");
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    ["executionId", ""],
    ["dispatchEventId", ""],
    ["regionCode", " "],
    ["workerId", " "],
  ] as const)("rejects an empty %s before acquiring a client", async (key, value) => {
    const service = createWorkerService(pool);

    await expect(
      service.claimMonitorExecution({
        ...validInput,
        [key]: value,
      }),
    ).rejects.toThrow();

    expect(connect).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5])(
    "rejects an invalid lease duration: %s",
    async (leaseMs) => {
      const service = createWorkerService(pool);

      await expect(
        service.claimMonitorExecution({
          ...validInput,
          leaseMs,
        }),
      ).rejects.toThrow("lease duration");

      expect(connect).not.toHaveBeenCalled();
    },
  );

  it("rolls back when the claim query fails", async () => {
    query.mockImplementation(async (sql: string) => {
      if (sql === "BEGIN" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      throw new Error("Worker claim failed");
    });

    const service = createWorkerService(pool);

    await expect(service.claimMonitorExecution(validInput)).rejects.toThrow(
      "Worker claim failed",
    );

    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(release).toHaveBeenCalledOnce();
  });

  it("releases the client if rollback also fails", async () => {
    query.mockImplementation(async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql === "ROLLBACK") throw new Error("Rollback failed");
      throw new Error("Worker claim failed");
    });

    const service = createWorkerService(pool);

    await expect(service.claimMonitorExecution(validInput)).rejects.toThrow(
      "Worker claim failed",
    );

    expect(release).toHaveBeenCalledOnce();
  });

  it("does not release a client when connection acquisition fails", async () => {
    connect.mockRejectedValueOnce(new Error("Connection unavailable"));

    const service = createWorkerService(pool);

    await expect(service.claimMonitorExecution(validInput)).rejects.toThrow(
      "Connection unavailable",
    );

    expect(release).not.toHaveBeenCalled();
  });
});
