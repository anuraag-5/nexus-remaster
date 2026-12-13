import "dotenv/config";

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";

import { createWorkerService } from "../src/worker/worker.service.js";
import type { ClaimMonitorExecutionInput } from "../src/worker/worker.types.js";
import type { MonitorHttpCheckResult } from "../src/monitors/monitor-http-checker.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required for integration tests");
}

const parsedDatabaseUrl = new URL(databaseUrl);
const databaseName = parsedDatabaseUrl.pathname.replace(/^\/+/, "");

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

const worker = createWorkerService(pool);
const workspaceIds = new Set<string>();
const temporaryRegionCodes = new Set<string>();

type Fixture = {
  workspaceId: string;
  monitorId: string;
  probeId: string;
  executionId: string;
  dispatchEventId: string;
};

async function createFixture(options: {
  regionCode?: string;
  regionEnabled?: boolean;
  monitorEnabled?: boolean;
  probeEnabled?: boolean;
  outboxStatus?: "pending" | "published";
} = {}): Promise<Fixture> {
  const regionCode = options.regionCode ?? "ap-south-1";

  if (options.regionEnabled === false) {
    await pool.query(
      `INSERT INTO monitor_regions (code, country_code, display_name, is_enabled)
       VALUES ($1, 'ZZ', 'Worker Integration Test Region', FALSE)`,
      [regionCode],
    );
    temporaryRegionCodes.add(regionCode);
  }

  const workspaceResult = await pool.query<{ id: string }>(
    `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
    [`worker-test-${randomUUID()}`],
  );
  const workspaceId = workspaceResult.rows[0]?.id;
  if (!workspaceId) throw new Error("Failed to create worker workspace fixture");
  workspaceIds.add(workspaceId);

  const monitorResult = await pool.query<{ id: string }>(
    `INSERT INTO monitors (
       workspace_id, name, url, interval_seconds, timeout_ms, is_enabled
     )
     VALUES ($1, $2, 'https://example.com', 300, 10000, $3)
     RETURNING id`,
    [workspaceId, `worker-monitor-${randomUUID()}`, options.monitorEnabled ?? true],
  );
  const monitorId = monitorResult.rows[0]?.id;
  if (!monitorId) throw new Error("Failed to create worker monitor fixture");

  const probeResult = await pool.query<{ id: string }>(
    `INSERT INTO monitor_probes (monitor_id, region_code, is_enabled)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [monitorId, regionCode, options.probeEnabled ?? true],
  );
  const probeId = probeResult.rows[0]?.id;
  if (!probeId) throw new Error("Failed to create worker probe fixture");

  const executionResult = await pool.query<{ id: string }>(
    `INSERT INTO monitor_executions (probe_id, scheduled_for)
     VALUES ($1, clock_timestamp() - INTERVAL '1 minute')
     RETURNING id`,
    [probeId],
  );
  const executionId = executionResult.rows[0]?.id;
  if (!executionId) throw new Error("Failed to create worker execution fixture");

  const outboxResult = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (
       execution_id, event_type, status, published_at
     )
     VALUES (
       $1,
       'monitor.check.requested',
       $2,
       CASE WHEN $2 = 'published' THEN clock_timestamp() ELSE NULL END
     )
     RETURNING id`,
    [executionId, options.outboxStatus ?? "published"],
  );
  const dispatchEventId = outboxResult.rows[0]?.id;
  if (!dispatchEventId) throw new Error("Failed to create worker outbox fixture");

  return { workspaceId, monitorId, probeId, executionId, dispatchEventId };
}


function sampleCheckResult(
  overrides: Partial<MonitorHttpCheckResult> = {},
): MonitorHttpCheckResult {
  const completedAt = new Date();
  const checkedAt = new Date(completedAt.getTime() - 1_000);

  return {
    status: "up",
    checkedAt: checkedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    responseTimeMs: 1_000,
    httpStatusCode: 200,
    errorCode: null,
    errorMessage: null,
    redirectCount: 0,
    ...overrides,
  };
}

function claimInput(
  fixture: Fixture,
  overrides: Partial<ClaimMonitorExecutionInput> = {},
): ClaimMonitorExecutionInput {
  return {
    executionId: fixture.executionId,
    dispatchEventId: fixture.dispatchEventId,
    regionCode: "ap-south-1",
    workerId: `worker-${randomUUID()}`,
    leaseMs: 90_000,
    ...overrides,
  };
}

describe("Worker service — PostgreSQL integration", () => {
  beforeAll(async () => {
    const result = await pool.query<{
      database_name: string;
      executions_exists: boolean;
      outbox_exists: boolean;
    }>(
      `SELECT
         current_database() AS database_name,
         to_regclass('public.monitor_executions') IS NOT NULL AS executions_exists,
         to_regclass('public.outbox_events') IS NOT NULL AS outbox_exists`,
    );
    const database = result.rows[0];

    if (
      !database ||
      database.database_name !== "nexus_test" ||
      !database.executions_exists ||
      !database.outbox_exists
    ) {
      throw new Error("Test database is not nexus_test or worker migrations are missing");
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

  it("claims an eligible execution and returns correctly mapped fields", async () => {
    const fixture = await createFixture();
    const input = claimInput(fixture);

    const claimed = await worker.claimMonitorExecution(input);

    expect(claimed).toMatchObject({
      executionId: fixture.executionId,
      probeId: fixture.probeId,
      monitorId: fixture.monitorId,
      regionCode: "ap-south-1",
      url: "https://example.com",
      timeoutMs: 10_000,
      attemptCount: 1,
      maxAttempts: 3,
      fencingToken: "1",
    });
    expect(claimed?.leaseExpiresAt).toBeInstanceOf(Date);

    const persisted = await pool.query<{
      status: string;
      attempt_count: number;
      lease_owner: string;
      fencing_token: string;
      lease_expires_at: Date;
    }>(
      `SELECT status, attempt_count, lease_owner, fencing_token::text, lease_expires_at
       FROM monitor_executions WHERE id = $1`,
      [fixture.executionId],
    );

    expect(persisted.rows[0]).toMatchObject({
      status: "running",
      attempt_count: 1,
      lease_owner: input.workerId,
      fencing_token: "1",
    });
    expect(persisted.rows[0]?.lease_expires_at.getTime()).toBeGreaterThan(Date.now());
  });

  it("does not allow the same execution to be claimed twice", async () => {
    const fixture = await createFixture();

    const first = await worker.claimMonitorExecution(claimInput(fixture));
    const second = await worker.claimMonitorExecution(claimInput(fixture));

    expect(first).not.toBeNull();
    expect(second).toBeNull();
  });

  it("rejects a dispatch event that does not belong to the requested execution", async () => {
    const fixture = await createFixture();

    const result = await worker.claimMonitorExecution(
      claimInput(fixture, { dispatchEventId: randomUUID() }),
    );

    expect(result).toBeNull();
  });

  it("does not claim an execution from a different worker region", async () => {
    const fixture = await createFixture();

    const result = await worker.claimMonitorExecution(
      claimInput(fixture, { regionCode: "us-east-1" }),
    );

    expect(result).toBeNull();
  });

  it.each([
    ["disabled probe", { probeEnabled: false }],
    ["disabled monitor", { monitorEnabled: false }],
    ["disabled region", { regionCode: "test-disabled-worker-region", regionEnabled: false }],
  ] as const)("does not claim an execution with a %s", async (_label, options) => {
    const fixture = await createFixture(options);

    const result = await worker.claimMonitorExecution(claimInput(fixture));

    expect(result).toBeNull();
  });

  it("does not claim an outbox event that is still pending publication", async () => {
    const fixture = await createFixture({ outboxStatus: "pending" });

    const result = await worker.claimMonitorExecution(claimInput(fixture));

    expect(result).toBeNull();
  });

  it("allows only one of two concurrent workers to claim the same execution", async () => {
    const fixture = await createFixture();

    const [first, second] = await Promise.all([
      worker.claimMonitorExecution(claimInput(fixture)),
      worker.claimMonitorExecution(claimInput(fixture)),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);

    const persisted = await pool.query<{
      status: string;
      attempt_count: number;
      fencing_token: string;
    }>(
      `SELECT status, attempt_count, fencing_token::text
       FROM monitor_executions WHERE id = $1`,
      [fixture.executionId],
    );

    expect(persisted.rows[0]).toEqual({
      status: "running",
      attempt_count: 1,
      fencing_token: "1",
    });
  });

  it("persists a successful result and completes the execution atomically", async () => {
    const fixture = await createFixture();
    const claim = claimInput(fixture);
    const claimed = await worker.claimMonitorExecution(claim);

    expect(claimed).not.toBeNull();

    const result = sampleCheckResult();
    const persisted = await worker.completeMonitorExecution({
      executionId: fixture.executionId,
      workerId: claim.workerId,
      fencingToken: claimed!.fencingToken,
      result,
    });

    expect(persisted).toBe(true);

    const execution = await pool.query<{
      status: string;
      lease_owner: string | null;
      lease_expires_at: Date | null;
      completed_at: Date;
    }>(
      `SELECT status, lease_owner, lease_expires_at, completed_at
       FROM monitor_executions WHERE id = $1`,
      [fixture.executionId],
    );
    expect(execution.rows[0]).toMatchObject({
      status: "completed",
      lease_owner: null,
      lease_expires_at: null,
    });

    const check = await pool.query<{
      probe_id: string;
      execution_id: string;
      status: string;
      response_time_ms: number;
      http_status_code: number;
    }>(
      `SELECT probe_id, execution_id, status, response_time_ms, http_status_code
       FROM monitor_checks WHERE execution_id = $1`,
      [fixture.executionId],
    );
    expect(check.rows).toEqual([{
      probe_id: fixture.probeId,
      execution_id: fixture.executionId,
      status: "up",
      response_time_ms: 1_000,
      http_status_code: 200,
    }]);

    const probe = await pool.query<{
      current_status: string;
      last_checked_at: Date;
    }>(
      `SELECT current_status, last_checked_at
       FROM monitor_probes WHERE id = $1`,
      [fixture.probeId],
    );
    expect(probe.rows[0]?.current_status).toBe("up");
    expect(probe.rows[0]?.last_checked_at).toBeInstanceOf(Date);
  });


  it("stores an HTTP 500 response as a completed down observation", async () => {
    const fixture = await createFixture();
    const claim = claimInput(fixture);
    const claimed = await worker.claimMonitorExecution(claim);

    const persisted = await worker.completeMonitorExecution({
      executionId: fixture.executionId,
      workerId: claim.workerId,
      fencingToken: claimed!.fencingToken,
      result: sampleCheckResult({
        status: "down",
        httpStatusCode: 500,
        errorCode: "HTTP_ERROR",
        errorMessage: "Received HTTP status 500.",
      }),
    });

    expect(persisted).toBe(true);

    const rows = await pool.query<{
      execution_status: string;
      check_status: string;
      http_status_code: number;
      probe_status: string;
    }>(
      `SELECT
         e.status AS execution_status,
         c.status AS check_status,
         c.http_status_code,
         p.current_status AS probe_status
       FROM monitor_executions AS e
       INNER JOIN monitor_checks AS c ON c.execution_id = e.id
       INNER JOIN monitor_probes AS p ON p.id = e.probe_id
       WHERE e.id = $1`,
      [fixture.executionId],
    );

    expect(rows.rows[0]).toEqual({
      execution_status: "completed",
      check_status: "down",
      http_status_code: 500,
      probe_status: "down",
    });
  });

  it("rejects a stale fencing token without writing a result", async () => {
    const fixture = await createFixture();
    const claim = claimInput(fixture);
    await worker.claimMonitorExecution(claim);

    const persisted = await worker.completeMonitorExecution({
      executionId: fixture.executionId,
      workerId: claim.workerId,
      fencingToken: "999",
      result: sampleCheckResult(),
    });

    expect(persisted).toBe(false);

    const checks = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM monitor_checks WHERE execution_id = $1`,
      [fixture.executionId],
    );
    expect(checks.rows[0]?.count).toBe("0");
  });

  it("rejects a result from a different lease owner", async () => {
    const fixture = await createFixture();
    const claim = claimInput(fixture);
    const claimed = await worker.claimMonitorExecution(claim);

    const persisted = await worker.completeMonitorExecution({
      executionId: fixture.executionId,
      workerId: "another-worker",
      fencingToken: claimed!.fencingToken,
      result: sampleCheckResult(),
    });

    expect(persisted).toBe(false);
  });

  it("rejects a result after the execution lease expires", async () => {
    const fixture = await createFixture();
    const claim = claimInput(fixture);
    const claimed = await worker.claimMonitorExecution(claim);

    await pool.query(
      `UPDATE monitor_executions
       SET lease_expires_at = clock_timestamp() - INTERVAL '1 second'
       WHERE id = $1`,
      [fixture.executionId],
    );

    const persisted = await worker.completeMonitorExecution({
      executionId: fixture.executionId,
      workerId: claim.workerId,
      fencingToken: claimed!.fencingToken,
      result: sampleCheckResult(),
    });

    expect(persisted).toBe(false);
  });

  it("does not persist a second result for an already completed execution", async () => {
    const fixture = await createFixture();
    const claim = claimInput(fixture);
    const claimed = await worker.claimMonitorExecution(claim);
    const completion = {
      executionId: fixture.executionId,
      workerId: claim.workerId,
      fencingToken: claimed!.fencingToken,
      result: sampleCheckResult(),
    };

    await expect(worker.completeMonitorExecution(completion)).resolves.toBe(true);
    await expect(worker.completeMonitorExecution(completion)).resolves.toBe(false);

    const checks = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM monitor_checks WHERE execution_id = $1`,
      [fixture.executionId],
    );
    expect(checks.rows[0]?.count).toBe("1");
  });
});
