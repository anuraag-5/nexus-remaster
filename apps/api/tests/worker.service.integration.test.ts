import "dotenv/config";

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";

import { createWorkerService } from "../src/worker/worker.service.js";
import type { ClaimMonitorExecutionInput } from "../src/worker/worker.types.js";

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
});
