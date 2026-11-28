import "dotenv/config";

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";

import { createPublisherService } from "../src/publisher/publisher.service.js";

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
  max: 3,
  connectionTimeoutMillis: 5_000,
});

const publisher = createPublisherService(pool);
const workspaceIds = new Set<string>();

type Fixture = {
  probeId: string;
};

type OutboxState = {
  status: string;
  locked_by: string | null;
  lease_expires_at: Date | null;
  published_at: Date | null;
  available_at: Date;
  publish_attempts: number;
  publisher_fencing_token: string;
  last_error: string | null;
};

async function createFixture(): Promise<Fixture> {
  const workspaceResult = await pool.query<{ id: string }>(
    `INSERT INTO workspaces (name)
     VALUES ($1)
     RETURNING id`,
    [`publisher-test-${randomUUID()}`],
  );

  const workspaceId = workspaceResult.rows[0]?.id;

  if (!workspaceId) {
    throw new Error("Failed to create publisher workspace fixture");
  }

  workspaceIds.add(workspaceId);

  await pool.query(
    `INSERT INTO workspace_members (
       workspace_id,
       auth_provider_user_id,
       role
     )
     VALUES ($1, $2, 'owner')`,
    [workspaceId, `publisher-test-user-${randomUUID()}`],
  );

  const monitorResult = await pool.query<{ id: string }>(
    `INSERT INTO monitors (
       workspace_id,
       name,
       url,
       interval_seconds,
       timeout_ms
     )
     VALUES ($1, $2, 'https://example.com', 300, 10000)
     RETURNING id`,
    [workspaceId, `publisher-monitor-${randomUUID()}`],
  );

  const monitorId = monitorResult.rows[0]?.id;

  if (!monitorId) {
    throw new Error("Failed to create publisher monitor fixture");
  }

  const probeResult = await pool.query<{ id: string }>(
    `INSERT INTO monitor_probes (monitor_id, region_code)
     VALUES ($1, 'ap-south-1')
     RETURNING id`,
    [monitorId],
  );

  const probeId = probeResult.rows[0]?.id;

  if (!probeId) {
    throw new Error("Failed to create publisher probe fixture");
  }

  return { probeId };
}

async function createExecution(probeId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO monitor_executions (probe_id, scheduled_for, status)
     VALUES ($1, transaction_timestamp(), 'pending')
     RETURNING id`,
    [probeId],
  );

  const executionId = result.rows[0]?.id;

  if (!executionId) {
    throw new Error("Failed to create publisher execution fixture");
  }

  return executionId;
}

async function createOutboxEvent(
  executionId: string,
  options: { availableInMs?: number; expiredLease?: boolean } = {},
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO outbox_events (
       execution_id,
       event_type,
       available_at,
       status,
       locked_by,
       lease_expires_at
     )
     VALUES (
       $1,
       'monitor.check.requested',
       clock_timestamp() + ($2::bigint * INTERVAL '1 millisecond'),
       $3,
       $4,
       $5
     )
     RETURNING id`,
    [
      executionId,
      options.availableInMs ?? 0,
      options.expiredLease ? "publishing" : "pending",
      options.expiredLease ? "publisher-expired" : null,
      options.expiredLease ? new Date(Date.now() - 5_000) : null,
    ],
  );

  const eventId = result.rows[0]?.id;

  if (!eventId) {
    throw new Error("Failed to create publisher outbox fixture");
  }

  return eventId;
}

async function getOutboxState(eventId: string): Promise<OutboxState> {
  const result = await pool.query<OutboxState>(
    `SELECT
       status,
       locked_by,
       lease_expires_at,
       published_at,
       available_at,
       publish_attempts,
       publisher_fencing_token::text AS publisher_fencing_token,
       last_error
     FROM outbox_events
     WHERE id = $1`,
    [eventId],
  );

  const state = result.rows[0];

  if (!state) {
    throw new Error(`Outbox event ${eventId} was not found`);
  }

  return state;
}

describe("Publisher service — PostgreSQL integration", () => {
  beforeAll(async () => {
    const result = await pool.query<{
      database_name: string;
      migration_count: string;
      fencing_column_exists: boolean;
    }>(
      `SELECT
         current_database() AS database_name,
         (SELECT COUNT(*) FROM pgmigrations)::text AS migration_count,
         EXISTS (
           SELECT 1
           FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'outbox_events'
             AND column_name = 'publisher_fencing_token'
         ) AS fencing_column_exists`,
    );

    const database = result.rows[0];

    if (
      !database ||
      database.database_name !== "nexus_test" ||
      Number(database.migration_count) !== 5 ||
      !database.fencing_column_exists
    ) {
      throw new Error("Test database is not correctly migrated for publisher integration tests");
    }
  });

  afterEach(async () => {
    for (const workspaceId of workspaceIds) {
      await pool.query("DELETE FROM workspaces WHERE id = $1", [workspaceId]);
    }

    workspaceIds.clear();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("claims a due event and persists its owner, lease, attempt and fencing token", async () => {
    const fixture = await createFixture();
    const executionId = await createExecution(fixture.probeId);
    const eventId = await createOutboxEvent(executionId);

    const result = await publisher.claimDueOutboxEvents({
      batchSize: 10,
      leaseMs: 30_000,
      publisherId: "publisher-claim-test",
    });

    expect(result.claimedCount).toBe(1);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      id: eventId,
      execution_id: executionId,
      event_type: "monitor.check.requested",
      publish_attempts: 1,
      publisher_fencing_token: "1",
      region_code: "ap-south-1",
    });

    const state = await getOutboxState(eventId);
    expect(state.status).toBe("publishing");
    expect(state.locked_by).toBe("publisher-claim-test");
    expect(state.publish_attempts).toBe(1);
    expect(state.publisher_fencing_token).toBe("1");
    expect(state.lease_expires_at).not.toBeNull();
    expect(state.lease_expires_at!.getTime()).toBeGreaterThan(Date.now());
  });

  it("does not claim an event whose available_at is in the future", async () => {
    const fixture = await createFixture();
    const executionId = await createExecution(fixture.probeId);
    const eventId = await createOutboxEvent(executionId, { availableInMs: 60_000 });

    const result = await publisher.claimDueOutboxEvents({
      batchSize: 10,
      leaseMs: 30_000,
      publisherId: "publisher-not-due-test",
    });

    expect(result.claimedCount).toBe(0);
    expect(await getOutboxState(eventId)).toMatchObject({
      status: "pending",
      publish_attempts: 0,
      publisher_fencing_token: "0",
    });
  });

  it("acknowledges a valid claim and clears its lease", async () => {
    const fixture = await createFixture();
    const executionId = await createExecution(fixture.probeId);
    const eventId = await createOutboxEvent(executionId);
    const publisherId = "publisher-ack-test";

    const claim = await publisher.claimDueOutboxEvents({
      batchSize: 1,
      leaseMs: 30_000,
      publisherId,
    });
    const claimed = claim.events[0];

    expect(claimed?.id).toBe(eventId);
    if (!claimed) throw new Error("Expected publisher to claim the fixture event");

    await expect(
      publisher.acknowledgePublishedEvent({
        eventId,
        publisherId,
        publisherFencingToken: claimed.publisher_fencing_token,
      }),
    ).resolves.toBe(true);

    const state = await getOutboxState(eventId);
    expect(state.status).toBe("published");
    expect(state.published_at).not.toBeNull();
    expect(state.locked_by).toBeNull();
    expect(state.lease_expires_at).toBeNull();
    expect(state.last_error).toBeNull();
  });

  it("releases a failed claim with normalized error text and exponential backoff", async () => {
    const fixture = await createFixture();
    const executionId = await createExecution(fixture.probeId);
    const eventId = await createOutboxEvent(executionId);
    const publisherId = "publisher-release-test";

    const claim = await publisher.claimDueOutboxEvents({
      batchSize: 1,
      leaseMs: 30_000,
      publisherId,
    });
    const claimed = claim.events[0];

    expect(claimed?.id).toBe(eventId);
    if (!claimed) throw new Error("Expected publisher to claim the fixture event");

    const beforeRelease = Date.now();
    await expect(
      publisher.releaseFailedOutboxEvent({
        eventId,
        publisherId,
        publisherFencingToken: claimed.publisher_fencing_token,
        errorMessage: "  Redis\n connection\tfailed  ",
      }),
    ).resolves.toBe(true);

    const state = await getOutboxState(eventId);
    expect(state.status).toBe("pending");
    expect(state.locked_by).toBeNull();
    expect(state.lease_expires_at).toBeNull();
    expect(state.publish_attempts).toBe(1);
    expect(state.last_error).toBe("Redis connection failed");
    expect(state.available_at.getTime()).toBeGreaterThanOrEqual(beforeRelease + 800);
    expect(state.available_at.getTime()).toBeLessThan(beforeRelease + 3_000);
  });

  it("reclaims an expired publishing lease and increments the fencing token", async () => {
    const fixture = await createFixture();
    const executionId = await createExecution(fixture.probeId);
    const eventId = await createOutboxEvent(executionId, { expiredLease: true });

    const result = await publisher.claimDueOutboxEvents({
      batchSize: 1,
      leaseMs: 30_000,
      publisherId: "publisher-reclaimer-test",
    });

    expect(result.claimedCount).toBe(1);
    expect(result.events[0]).toMatchObject({
      id: eventId,
      publish_attempts: 1,
      publisher_fencing_token: "1",
    });

    const state = await getOutboxState(eventId);
    expect(state.status).toBe("publishing");
    expect(state.locked_by).toBe("publisher-reclaimer-test");
  });

  it("rejects a stale publisher after an expired lease has been reclaimed", async () => {
    const fixture = await createFixture();
    const executionId = await createExecution(fixture.probeId);
    const eventId = await createOutboxEvent(executionId);

    const firstClaim = await publisher.claimDueOutboxEvents({
      batchSize: 1,
      leaseMs: 30,
      publisherId: "publisher-stale-owner",
    });
    const first = firstClaim.events[0];

    expect(first?.id).toBe(eventId);
    if (!first) throw new Error("Expected first publisher to claim the fixture event");

    await new Promise((resolve) => setTimeout(resolve, 60));

    const secondClaim = await publisher.claimDueOutboxEvents({
      batchSize: 1,
      leaseMs: 30_000,
      publisherId: "publisher-current-owner",
    });
    const second = secondClaim.events[0];

    expect(second?.id).toBe(eventId);
    expect(second?.publisher_fencing_token).toBe("2");
    if (!second) throw new Error("Expected second publisher to reclaim the fixture event");

    await expect(
      publisher.acknowledgePublishedEvent({
        eventId,
        publisherId: "publisher-stale-owner",
        publisherFencingToken: first.publisher_fencing_token,
      }),
    ).resolves.toBe(false);

    await expect(
      publisher.releaseFailedOutboxEvent({
        eventId,
        publisherId: "publisher-stale-owner",
        publisherFencingToken: first.publisher_fencing_token,
        errorMessage: "stale publisher failure",
      }),
    ).resolves.toBe(false);

    const state = await getOutboxState(eventId);
    expect(state.status).toBe("publishing");
    expect(state.locked_by).toBe("publisher-current-owner");
    expect(state.publisher_fencing_token).toBe("2");
  });

  it("does not allow a different publisher to acknowledge another publisher's claim", async () => {
    const fixture = await createFixture();
    const executionId = await createExecution(fixture.probeId);
    const eventId = await createOutboxEvent(executionId);

    const claim = await publisher.claimDueOutboxEvents({
      batchSize: 1,
      leaseMs: 30_000,
      publisherId: "publisher-actual-owner",
    });
    const claimed = claim.events[0];

    expect(claimed?.id).toBe(eventId);
    if (!claimed) throw new Error("Expected publisher to claim the fixture event");

    await expect(
      publisher.acknowledgePublishedEvent({
        eventId,
        publisherId: "publisher-impostor",
        publisherFencingToken: claimed.publisher_fencing_token,
      }),
    ).resolves.toBe(false);

    expect((await getOutboxState(eventId)).status).toBe("publishing");
  });

  it("skips an event row locked by another transaction", async () => {
    const fixture = await createFixture();
    const executionId = await createExecution(fixture.probeId);
    const eventId = await createOutboxEvent(executionId);
    const lockClient = await pool.connect();

    try {
      await lockClient.query("BEGIN");
      await lockClient.query(
        "SELECT id FROM outbox_events WHERE id = $1 FOR UPDATE",
        [eventId],
      );

      const result = await publisher.claimDueOutboxEvents({
        batchSize: 1,
        leaseMs: 30_000,
        publisherId: "publisher-skip-locked-test",
      });

      expect(result.claimedCount).toBe(0);
      expect((await getOutboxState(eventId)).status).toBe("pending");
    } finally {
      await lockClient.query("ROLLBACK");
      lockClient.release();
    }
  });
});
