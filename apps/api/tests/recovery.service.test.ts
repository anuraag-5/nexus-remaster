import type { Pool, PoolClient } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createRecoveryService } from "../src/recovery/recovery.service.js";

const validInput = {
  batchSize: 100,
  retryDelayMs: 5_000,
};

describe("Recovery service", () => {
  let pool: Pool;
  let client: PoolClient;
  let connect: ReturnType<typeof vi.fn>;
  let query: ReturnType<typeof vi.fn>;
  let release: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    query = vi.fn();
    release = vi.fn();
    client = { query, release } as unknown as PoolClient;
    connect = vi.fn().mockResolvedValue(client);
    pool = { connect } as unknown as Pool;

    query.mockImplementation(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      return {
        rows: [{
          scanned_count: 3,
          retried_count: 2,
          failed_count: 1,
          cancelled_count: 1,
          outbox_created_count: 2,
        }],
        rowCount: 1,
      };
    });
  });

  it("recovers expired leases and commits retry events atomically", async () => {
    const service = createRecoveryService(pool);

    await expect(
      service.recoverExpiredExecutions(validInput),
    ).resolves.toEqual({
      scannedCount: 3,
      retriedCount: 2,
      failedCount: 1,
      cancelledCount: 1,
      outboxCreatedCount: 2,
    });

    expect(query).toHaveBeenCalledTimes(3);
    const [begin, recovery, commit] = query.mock.calls;

    expect(begin?.[0]).toBe("BEGIN");
    expect(commit?.[0]).toBe("COMMIT");
    expect(recovery?.[0]).toContain("FOR UPDATE OF x SKIP LOCKED");
    expect(recovery?.[0]).toContain("x.status = 'running'");
    expect(recovery?.[0]).toContain("x.lease_expires_at <= clock_timestamp()");
    expect(recovery?.[0]).toContain("c.attempt_count < c.max_attempts");
    expect(recovery?.[0]).toContain("c.attempt_count >= c.max_attempts");
    expect(recovery?.[0]).toContain("status = 'pending'");
    expect(recovery?.[0]).toContain("status = 'failed'");
    expect(recovery?.[0]).toContain("status = 'cancelled'");
    expect(recovery?.[0]).toContain("p.is_enabled AND m.is_enabled AND r.is_enabled");
    expect(recovery?.[0]).toContain("completed_at = clock_timestamp()");
    expect(recovery?.[0]).toContain("lease_owner = NULL");
    expect(recovery?.[0]).toContain("lease_expires_at = NULL");
    expect(recovery?.[0]).toContain("INSERT INTO outbox_events");
    expect(recovery?.[0]).toContain("FROM retried AS r");
    expect(recovery?.[1]).toEqual([100, 5_000, "monitor.check.requested"]);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([0, -1, 501, 1.5])("rejects invalid batch size %s", async (batchSize) => {
    const service = createRecoveryService(pool);

    await expect(
      service.recoverExpiredExecutions({ ...validInput, batchSize }),
    ).rejects.toThrow("batch size");

    expect(connect).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5])("rejects invalid retry delay %s", async (retryDelayMs) => {
    const service = createRecoveryService(pool);

    await expect(
      service.recoverExpiredExecutions({ ...validInput, retryDelayMs }),
    ).rejects.toThrow("retry delay");

    expect(connect).not.toHaveBeenCalled();
  });

  it("rolls back when recovery fails", async () => {
    query.mockImplementation(async (sql: string) => {
      if (sql === "BEGIN" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      throw new Error("Recovery query failed");
    });

    const service = createRecoveryService(pool);

    await expect(
      service.recoverExpiredExecutions(validInput),
    ).rejects.toThrow("Recovery query failed");

    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(release).toHaveBeenCalledOnce();
  });

  it("releases the client when connection acquisition fails", async () => {
    connect.mockRejectedValueOnce(new Error("Connection unavailable"));
    const service = createRecoveryService(pool);

    await expect(
      service.recoverExpiredExecutions(validInput),
    ).rejects.toThrow("Connection unavailable");

    expect(release).not.toHaveBeenCalled();
  });
});
