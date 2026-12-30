import type { Pool, PoolClient } from "pg";

import { logger } from "../lib/logger.js";
import type {
  RecoverExpiredExecutionsInput,
  RecoverExpiredExecutionsResult,
} from "./recovery.types.js";

const MAX_BATCH_SIZE = 500;
const OUTBOX_EVENT_TYPE = "monitor.check.requested";

export class InvalidRecoveryInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRecoveryInputError";
  }
}

function validateInput(input: RecoverExpiredExecutionsInput): void {
  if (
    !Number.isInteger(input.batchSize) ||
    input.batchSize < 1 ||
    input.batchSize > MAX_BATCH_SIZE
  ) {
    throw new InvalidRecoveryInputError(
      `Recovery batch size must be an integer between 1 and ${MAX_BATCH_SIZE}`,
    );
  }

  if (!Number.isInteger(input.retryDelayMs) || input.retryDelayMs < 0) {
    throw new InvalidRecoveryInputError(
      "Recovery retry delay must be a non-negative integer",
    );
  }
}

async function recoverExpiredExecutionsWithClient(
  client: PoolClient,
  input: RecoverExpiredExecutionsInput,
): Promise<RecoverExpiredExecutionsResult> {
  const result = await client.query<{
    scanned_count: number;
    retried_count: number;
    failed_count: number;
    cancelled_count: number;
    outbox_created_count: number;
  }>(
    `
      WITH candidates AS MATERIALIZED (
        SELECT
          x.id,
          x.attempt_count,
          x.max_attempts,
          (p.is_enabled AND m.is_enabled AND r.is_enabled) AS target_enabled
        FROM monitor_executions AS x
        INNER JOIN monitor_probes AS p
          ON p.id = x.probe_id
        INNER JOIN monitors AS m
          ON m.id = p.monitor_id
        INNER JOIN monitor_regions AS r
          ON r.code = p.region_code
        WHERE
          x.status = 'running'
          AND x.lease_expires_at <= clock_timestamp()
        ORDER BY x.lease_expires_at ASC, x.id ASC
        LIMIT $1
        FOR UPDATE OF x SKIP LOCKED
      ),
      retried AS (
        UPDATE monitor_executions AS x
        SET
          status = 'pending',
          available_at =
            clock_timestamp() + ($2::bigint * INTERVAL '1 millisecond'),
          lease_owner = NULL,
          lease_expires_at = NULL,
          last_error_code = 'WORKER_LEASE_EXPIRED',
          updated_at = clock_timestamp()
        FROM candidates AS c
        WHERE
          x.id = c.id
          AND c.target_enabled = TRUE
          AND c.attempt_count < c.max_attempts
        RETURNING x.id, x.available_at
      ),
      failed AS (
        UPDATE monitor_executions AS x
        SET
          status = 'failed',
          lease_owner = NULL,
          lease_expires_at = NULL,
          completed_at = clock_timestamp(),
          last_error_code = 'WORKER_LEASE_EXPIRED',
          updated_at = clock_timestamp()
        FROM candidates AS c
        WHERE
          x.id = c.id
          AND c.target_enabled = TRUE
          AND c.attempt_count >= c.max_attempts
        RETURNING x.id
      ),
      cancelled AS (
        UPDATE monitor_executions AS x
        SET
          status = 'cancelled',
          lease_owner = NULL,
          lease_expires_at = NULL,
          completed_at = clock_timestamp(),
          last_error_code = 'TARGET_DISABLED',
          updated_at = clock_timestamp()
        FROM candidates AS c
        WHERE
          x.id = c.id
          AND c.target_enabled = FALSE
        RETURNING x.id
      ),
      new_events AS (
        INSERT INTO outbox_events (
          execution_id,
          event_type,
          available_at
        )
        SELECT
          r.id,
          $3,
          r.available_at
        FROM retried AS r
        RETURNING id
      )
      SELECT
        (SELECT COUNT(*)::int FROM candidates) AS scanned_count,
        (SELECT COUNT(*)::int FROM retried) AS retried_count,
        (SELECT COUNT(*)::int FROM failed) AS failed_count,
        (SELECT COUNT(*)::int FROM cancelled) AS cancelled_count,
        (SELECT COUNT(*)::int FROM new_events) AS outbox_created_count
    `,
    [input.batchSize, input.retryDelayMs, OUTBOX_EVENT_TYPE],
  );

  const row = result.rows[0];

  if (!row) {
    throw new Error("Recovery query did not return its summary");
  }

  return {
    scannedCount: row.scanned_count,
    retriedCount: row.retried_count,
    failedCount: row.failed_count,
    cancelledCount: row.cancelled_count,
    outboxCreatedCount: row.outbox_created_count,
  };
}

export function createRecoveryService(pool: Pool) {
  async function recoverExpiredExecutions(
    input: RecoverExpiredExecutionsInput,
  ): Promise<RecoverExpiredExecutionsResult> {
    validateInput(input);

    const client = await pool.connect();
    let transactionStarted = false;

    try {
      await client.query("BEGIN");
      transactionStarted = true;

      const result = await recoverExpiredExecutionsWithClient(client, input);

      await client.query("COMMIT");
      transactionStarted = false;

      return result;
    } catch (error) {
      if (transactionStarted) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          logger.error(
            { err: rollbackError },
            "Failed to roll back expired execution recovery transaction",
          );
        }
      }

      throw error;
    } finally {
      client.release();
    }
  }

  return { recoverExpiredExecutions };
}
