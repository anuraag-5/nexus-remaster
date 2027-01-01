import "dotenv/config";

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";

import { createRecoveryService } from "../src/recovery/recovery.service.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required for integration tests");
}

const parsedDatabaseUrl = new URL(databaseUrl);
const databaseName = parsedDatabaseUrl.pathname.replace(/^\\/+/, "");

if (databaseName !== "nexus_test") {
  throw new Error(
    `Integration tests may only run against nexus_test, received: ${databaseName}`,
  );
}

const pool = new Pool({
  connectionString: databaseUrl,
  max: 5,
  connectionTimeoutMillis: 5_000,
});

const recovery = createRecoveryService(pool);
const workspaceIds = new Set<string>();
const temporaryRegionCodes = new Set<string>();

type Fixture = {
  workspaceId: string;
  executionId: string;
  probeId: string;
  regionCode: string;
};

async function createFixture(options: {
  regionEnabled?: boolean;
  monitorEnabled?: boolean;
  probeEnabled?: boolean;
} = {}): Promise<Fixture> {
  const regionCode =
    options.regionEnabled === false
      ? `recovery-test-${randomUUID()}`
      : "ap-south-1";

  if (options.regionEnabled === false) {
    await pool.query(
      `INSERT INTO monitor_regions (code, country_code, display_name, is_enabled)
       VALUES ($1, 'ZZ', 'Recovery Integration Test Region', FALSE)`,
      [regionCode],
    );
    temporaryRegionCodes.add(regionCode);
  }

  const workspaceResult = await pool.query<{ id: string }>(
    `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
    [`recovery-test-${randomUUID()}`],
  );
  const workspaceId = workspaceResult.rows[0]?.id;
  if (!workspaceId) throw new Error("Failed to create recovery workspace fixture");
  workspaceIds.add(workspaceId);

  const monitorResult = await pool.query<{ id: string }>(
    `INSERT INTO monitors (
       workspace_id, name, url, interval_seconds, timeout_ms, is_enabled
     )
     VALUES ($1, $2, 'https://example.com', 300, 10000, $3)
     RETURNING id`,
    [workspaceId, `recovery-monitor-${randomUUID()}`, options.monitorEnabled ?? true],
  );
  const monitorId = monitorResult.rows[0]?.id;
  if (!monitorId) throw new Error("Failed to create recovery monitor fixture");

  const probeResult = await pool.query<{ id: string }>(
    `INSERT INTO monitor_probes (monitor_id, region_code, is_enabled)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [monitorId, regionCode, options.probeEnabled ?? true],
  );
  const probeId = probeResult.rows[0]?.id;
  if (!probeId) throw new Error("Failed to create recovery probe fixture");

  const executionResult = await pool.query<{ id: string }>(
    `INSERT INTO monitor_executions (probe_id, scheduled_for)
     VALUES ($1, clock_timestamp() - INTERVAL '1 minute')
     RETURNING id`,
    [probeId],
  );
  const executionId = executionResult.rows[0]?.id;
  if (!executionId) throw new Error("Failed to create recovery execution fixture");

  return { workspaceId, executionId, probeId, regionCode };
}

async function markExecutionRunning(
  executionId: string,
  options: { attemptCount?: number; maxAttempts?: number; expired?: boolean } = {},
): Promise<void> {
  await pool.query(
    `UPDATE monitor_executions
     SET
       status = 'running',
       attempt_count = $2,
       max_attempts = $3,
       lease_owner = $4,
       lease_expires_at = CASE
         WHEN $5 THEN clock_timestamp() - INTERVAL '1 second'
         ELSE clock_timestamp() + INTERVAL '5 minutes'
       END,
       fencing_token = 7
     WHERE id = $1`,
    [
      executionId,
      options.attemptCount ?? 1,
      options.maxAttempts ?? 3,
      `recovery-worker-${randomUUID()}`,
      options.expired ?? true,
    ],
  );
}

describe("Recovery service — PostgreSQL integration", () => {
  beforeAll(async () => {
    const result = await pool.query<{
      database_name: string;
      executions_exists: boolean;
      outbox_exists: boolean;
      probes_exists: boolean;
      regions_exists: boolean;
    }>(
      `SELECT
         current_database() AS database_name,
         to_regclass('public.monitor_executions') IS NOT NULL AS executions_exists,
         to_regclass('public.outbox_events') IS NOT NULL AS outbox_exists,
         to_regclass('public.monitor_probes') IS NOT NULL AS probes_exists,
         to_regclass('public.monitor_regions') IS NOT NULL AS regions_exists`,
    );
    const database = result.rows[0];

    if (
      !database ||
      database.database_name !== "nexus_test" ||
      !database.executions_exists ||
      !database.outbox_exists ||
      !database.probes_exists ||
      !database.regions_exists
    ) {
      throw new Error("Test database is not nexus_test or recovery migrations are missing");
    }
  });

  afterEach(async () => {
    for (const workspaceId of workspaceIds) {
      await pool.query("DELETE FROM workspaces WHERE id = $1", [workspaceId]);
    }
    workspaceIds.clear();

    for (const regionCode of temporaryRegionCodes) {
      await pool.query("DELETE FROM monitor_regions WHERE code = $1", [regionCode]);
    }
    temporaryRegionCodes.clear();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("retries an expired execution and creates exactly one outbox event atomically", async () => {
    const fixture = await createFixture();
    await markExecutionRunning(fixture.executionId, {
      attemptCount: 1,
      maxAttempts: 3,
      expired: true,
    });

    const result = await recovery.recoverExpiredExecutions({
      batchSize: 100,
      retryDelayMs: 0,
    });

    expect(result).toEqual({
      scannedCount: 1,
      retriedCount: 1,
      failedCount: 0,
      cancelledCount: 0,
      outboxCreatedCount: 1,
    });

    const execution = await pool.query<{
      status: string;
      lease_owner: string | null;
      lease_expires_at: Date | null;
      attempt_count: number;
      fencing_token: string;
      last_error_code: string;
    }>(
      `SELECT
         status, lease_owner, lease_expires_at, attempt_count,
         fencing_token::text, last_error_code
       FROM monitor_executions WHERE id = $1`,
      [fixture.executionId],
    );

    expect(execution.rows[0]).toMatchObject({
      status: "pending",
      lease_owner: null,
      lease_expires_at: null,
      attempt_count: 1,
      fencing_token: "7",
      last_error_code: "WORKER_LEASE_EXPIRED",
    });

    const events = await pool.query<{
      count: string;
      event_type: string;
    }>(
      `SELECT COUNT(*)::text AS count, MIN(event_type) AS event_type
       FROM outbox_events WHERE execution_id = $1`,
      [fixture.executionId],
    );
    expect(events.rows[0]).toEqual({
      count: "1",
      event_type: "monitor.check.requested",
    });
  });

  it("marks an expired execution failed when attempts are exhausted", async () => {
    const fixture = await createFixture();
    await markExecutionRunning(fixture.executionId, {
      attemptCount: 3,
      maxAttempts: 3,
      expired: true,
    });

    const result = await recovery.recoverExpiredExecutions({
      batchSize: 100,
      retryDelayMs: 0,
    });

    expect(result).toMatchObject({
      scannedCount: 1,
      retriedCount: 0,
      failedCount: 1,
      cancelledCount: 0,
      outboxCreatedCount: 0,
    });

    const execution = await pool.query<{
      status: string;
      lease_owner: string | null;
      lease_expires_at: Date | null;
      completed_at: Date | null;
      last_error_code: string;
    }>(
      `SELECT status, lease_owner, lease_expires_at, completed_at, last_error_code
       FROM monitor_executions WHERE id = $1`,
      [fixture.executionId],
    );
    expect(execution.rows[0]).toMatchObject({
      status: "failed",
      lease_owner: null,
      lease_expires_at: null,
      last_error_code: "WORKER_LEASE_EXPIRED",
    });
    expect(execution.rows[0]?.completed_at).toBeInstanceOf(Date);
  });

  it.each([
    ["disabled probe", { probeEnabled: false }],
    ["disabled monitor", { monitorEnabled: false }],
    ["disabled region", { regionEnabled: false }],
  ] as const)("cancels an expired execution when its %s", async (_label, options) => {
    const fixture = await createFixture(options);
    await markExecutionRunning(fixture.executionId, { expired: true });

    const result = await recovery.recoverExpiredExecutions({
      batchSize: 100,
      retryDelayMs: 0,
    });

    expect(result).toMatchObject({
      scannedCount: 1,
      retriedCount: 0,
      failedCount: 0,
      cancelledCount: 1,
      outboxCreatedCount: 0,
    });

    const execution = await pool.query<{
      status: string;
      lease_owner: string | null;
      lease_expires_at: Date | null;
      completed_at: Date | null;
      last_error_code: string;
    }>(
      `SELECT status, lease_owner, lease_expires_at, completed_at, last_error_code
       FROM monitor_executions WHERE id = $1`,
      [fixture.executionId],
    );
    expect(execution.rows[0]).toMatchObject({
      status: "cancelled",
      lease_owner: null,
      lease_expires_at: null,
      last_error_code: "TARGET_DISABLED",
    });
    expect(execution.rows[0]?.completed_at).toBeInstanceOf(Date);
  });

  it("leaves an execution with a non-expired lease untouched", async () => {
    const fixture = await createFixture();
    await markExecutionRunning(fixture.executionId, { expired: false });

    const result = await recovery.recoverExpiredExecutions({
      batchSize: 100,
      retryDelayMs: 0,
    });

    expect(result).toEqual({
      scannedCount: 0,
      retriedCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      outboxCreatedCount: 0,
    });

    const execution = await pool.query<{ status: string; lease_owner: string | null }>(
      `SELECT status, lease_owner FROM monitor_executions WHERE id = $1`,
      [fixture.executionId],
    );
    expect(execution.rows[0]?.status).toBe("running");
    expect(execution.rows[0]?.lease_owner).toContain("recovery-worker-");
  });

  it("recovers an expired execution only once across concurrent recovery runs", async () => {
    const fixture = await createFixture();
    await markExecutionRunning(fixture.executionId, { expired: true });

    const [first, second] = await Promise.all([
      recovery.recoverExpiredExecutions({ batchSize: 100, retryDelayMs: 0 }),
      recovery.recoverExpiredExecutions({ batchSize: 100, retryDelayMs: 0 }),
    ]);

    expect(first.scannedCount + second.scannedCount).toBe(1);
    expect(first.retriedCount + second.retriedCount).toBe(1);
    expect(first.outboxCreatedCount + second.outboxCreatedCount).toBe(1);

    const events = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM outbox_events WHERE execution_id = $1`,
      [fixture.executionId],
    );
    expect(events.rows[0]?.count).toBe("1");
  });
});
