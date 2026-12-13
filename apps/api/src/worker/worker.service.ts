import type { Pool, PoolClient } from "pg";

import { logger } from "../lib/logger.js";
import type {
  ClaimMonitorExecutionInput,
  ClaimedMonitorExecution,
  CompleteMonitorExecutionInput,
} from "./worker.types.js";

function validateClaimInput(input: ClaimMonitorExecutionInput): void {
  if (!input.executionId.trim()) {
    throw new Error("Execution ID must not be empty");
  }
  if (!input.dispatchEventId.trim()) {
    throw new Error("Dispatch event ID must not be empty");
  }
  if (!input.regionCode.trim()) {
    throw new Error("Worker region code must not be empty");
  }
  if (!input.workerId.trim()) {
    throw new Error("Worker ID must not be empty");
  }
  if (!Number.isInteger(input.leaseMs) || input.leaseMs < 1) {
    throw new Error("Execution lease duration must be a positive integer");
  }
}

async function claimExecution(
  client: PoolClient,
  input: ClaimMonitorExecutionInput,
): Promise<ClaimedMonitorExecution | null> {
  const result = await client.query<ClaimedMonitorExecution>(
    `
      WITH candidate AS (
        SELECT
          x.id AS execution_id,
          p.id AS probe_id,
          m.id AS monitor_id,
          p.region_code,
          m.url,
          m.timeout_ms
        FROM outbox_events AS oe
        INNER JOIN monitor_executions AS x
          ON x.id = oe.execution_id
        INNER JOIN monitor_probes AS p
          ON p.id = x.probe_id
        INNER JOIN monitors AS m
          ON m.id = p.monitor_id
        INNER JOIN monitor_regions AS r
          ON r.code = p.region_code
        WHERE
          oe.id = $1
          AND oe.execution_id = $2
          AND oe.event_type = 'monitor.check.requested'
          AND oe.status IN ('publishing', 'published')
          AND x.status IN ('pending', 'queued')
          AND x.available_at <= clock_timestamp()
          AND x.attempt_count < x.max_attempts
          AND p.region_code = $3
          AND p.is_enabled = TRUE
          AND m.is_enabled = TRUE
          AND r.is_enabled = TRUE
        FOR UPDATE OF x SKIP LOCKED
      ),
      claimed AS (
        UPDATE monitor_executions AS x
        SET
          status = 'running',
          attempt_count = x.attempt_count + 1,
          lease_owner = $4,
          lease_expires_at =
            clock_timestamp() + ($5::bigint * INTERVAL '1 millisecond'),
          started_at = COALESCE(x.started_at, clock_timestamp()),
          fencing_token = x.fencing_token + 1,
          updated_at = clock_timestamp()
        FROM candidate AS c
        WHERE x.id = c.execution_id
        RETURNING
          x.id AS execution_id,
          x.attempt_count,
          x.max_attempts,
          x.fencing_token::text AS fencing_token,
          x.lease_expires_at
      )
      SELECT
        c.execution_id AS "executionId",
        c.probe_id AS "probeId",
        c.monitor_id AS "monitorId",
        c.region_code AS "regionCode",
        c.url AS "url",
        c.timeout_ms AS "timeoutMs",
        x.attempt_count AS "attemptCount",
        x.max_attempts AS "maxAttempts",
        x.fencing_token AS "fencingToken",
        x.lease_expires_at AS "leaseExpiresAt"
      FROM candidate AS c
      INNER JOIN claimed AS x
        ON x.execution_id = c.execution_id
    `,
    [
      input.dispatchEventId,
      input.executionId,
      input.regionCode,
      input.workerId,
      input.leaseMs,
    ],
  );

  return result.rows[0] ?? null;
}


function validateCompletionInput(input: CompleteMonitorExecutionInput): void {
  if (!input.executionId.trim()) {
    throw new Error("Execution ID must not be empty");
  }
  if (!input.workerId.trim()) {
    throw new Error("Worker ID must not be empty");
  }
  if (!/^[1-9][0-9]*$/.test(input.fencingToken)) {
    throw new Error("Fencing token must be a positive integer string");
  }

  const { result } = input;
  const checkedAt = Date.parse(result.checkedAt);
  const completedAt = Date.parse(result.completedAt);

  if (!Number.isFinite(checkedAt) || !Number.isFinite(completedAt)) {
    throw new Error("Check timestamps must be valid dates");
  }
  if (completedAt < checkedAt) {
    throw new Error("Check completion cannot precede check start");
  }
  if (!Number.isInteger(result.responseTimeMs) || result.responseTimeMs < 0) {
    throw new Error("Response time must be a non-negative integer");
  }
  if (
    result.httpStatusCode !== null &&
    (!Number.isInteger(result.httpStatusCode) ||
      result.httpStatusCode < 100 ||
      result.httpStatusCode > 599)
  ) {
    throw new Error("HTTP status code must be between 100 and 599");
  }
  if (result.errorCode !== null && result.errorCode.length > 100) {
    throw new Error("Error code must not exceed 100 characters");
  }
  if (result.errorMessage !== null && result.errorMessage.length > 500) {
    throw new Error("Error message must not exceed 500 characters");
  }
}

async function persistExecutionResult(
  client: PoolClient,
  input: CompleteMonitorExecutionInput,
): Promise<boolean> {
  const { result } = input;

  const completion = await client.query<{ probe_id: string }>(
    `
      UPDATE monitor_executions
      SET
        status = 'completed',
        lease_owner = NULL,
        lease_expires_at = NULL,
        completed_at = $4::timestamptz,
        last_error_code = $5,
        updated_at = clock_timestamp()
      WHERE
        id = $1
        AND status = 'running'
        AND lease_owner = $2
        AND fencing_token = $3::bigint
        AND lease_expires_at > clock_timestamp()
      RETURNING probe_id
    `,
    [
      input.executionId,
      input.workerId,
      input.fencingToken,
      result.completedAt,
      result.errorCode,
    ],
  );

  const probeId = completion.rows[0]?.probe_id;

  if (!probeId) {
    return false;
  }

  await client.query(
    `
      INSERT INTO monitor_checks (
        probe_id,
        execution_id,
        status,
        checked_at,
        completed_at,
        response_time_ms,
        http_status_code,
        error_code,
        error_message
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `,
    [
      probeId,
      input.executionId,
      result.status,
      result.checkedAt,
      result.completedAt,
      result.responseTimeMs,
      result.httpStatusCode,
      result.errorCode,
      result.errorMessage,
    ],
  );

  const probeUpdate = await client.query(
    `
      UPDATE monitor_probes
      SET
        current_status = $2,
        last_checked_at = $3,
        updated_at = clock_timestamp()
      WHERE id = $1
    `,
    [probeId, result.status, result.completedAt],
  );

  if (probeUpdate.rowCount !== 1) {
    throw new Error(`Worker failed to update probe state: ${probeId}`);
  }

  return true;
}

export function createWorkerService(pool: Pool) {
  async function claimMonitorExecution(
    input: ClaimMonitorExecutionInput,
  ): Promise<ClaimedMonitorExecution | null> {
    validateClaimInput(input);

    const client = await pool.connect();
    let transactionStarted = false;

    try {
      await client.query("BEGIN");
      transactionStarted = true;

      const execution = await claimExecution(client, input);

      await client.query("COMMIT");
      transactionStarted = false;

      return execution;
    } catch (error) {
      if (transactionStarted) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          logger.error(
            { err: rollbackError },
            "Failed to roll back worker execution claim transaction",
          );
        }
      }

      throw error;
    } finally {
      client.release();
    }
  }


  async function completeMonitorExecution(
    input: CompleteMonitorExecutionInput,
  ): Promise<boolean> {
    validateCompletionInput(input);

    const client = await pool.connect();
    let transactionStarted = false;

    try {
      await client.query("BEGIN");
      transactionStarted = true;

      const persisted = await persistExecutionResult(client, input);

      await client.query("COMMIT");
      transactionStarted = false;

      return persisted;
    } catch (error) {
      if (transactionStarted) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          logger.error(
            { err: rollbackError },
            "Failed to roll back worker result transaction",
          );
        }
      }

      throw error;
    } finally {
      client.release();
    }
  }

  return {
    claimMonitorExecution,
    completeMonitorExecution,
  };
}
