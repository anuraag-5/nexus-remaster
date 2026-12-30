import { setTimeout as delay } from "node:timers/promises";

import { logger } from "../lib/logger.js";
import type {
  RecoverExpiredExecutionsResult,
  RecoveryRunnerOptions,
} from "./recovery.types.js";

const EMPTY_RESULT: RecoverExpiredExecutionsResult = {
  scannedCount: 0,
  retriedCount: 0,
  failedCount: 0,
  cancelledCount: 0,
  outboxCreatedCount: 0,
};

export function createRecoveryRunner(
  options: RecoveryRunnerOptions & {
    recoverExpiredExecutions: (input: {
      batchSize: number;
      retryDelayMs: number;
    }) => Promise<RecoverExpiredExecutionsResult>;
  },
) {
  if (!options.recoveryId.trim()) {
    throw new Error("Recovery runner ID must not be empty");
  }
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 500) {
    throw new Error("Recovery batch size must be an integer between 1 and 500");
  }
  if (!Number.isInteger(options.retryDelayMs) || options.retryDelayMs < 0) {
    throw new Error("Recovery retry delay must be a non-negative integer");
  }
  if (!Number.isInteger(options.pollIntervalMs) || options.pollIntervalMs < 1) {
    throw new Error("Recovery poll interval must be a positive integer");
  }

  let activeRun: Promise<RecoverExpiredExecutionsResult> | undefined;
  let loopPromise: Promise<void> | undefined;
  let stopController: AbortController | undefined;
  let stopping = false;
  let started = false;

  async function runOnce(): Promise<RecoverExpiredExecutionsResult> {
    if (activeRun) return activeRun;
    if (stopping) return EMPTY_RESULT;

    activeRun = options
      .recoverExpiredExecutions({
        batchSize: options.batchSize,
        retryDelayMs: options.retryDelayMs,
      })
      .finally(() => {
        activeRun = undefined;
      });

    return activeRun;
  }

  async function pollingLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const result = await runOnce();
        if (result.scannedCount > 0) {
          logger.info(
            { recoveryId: options.recoveryId, ...result },
            "Expired execution recovery batch completed",
          );
        }
      } catch (error) {
        logger.error(
          { err: error, recoveryId: options.recoveryId },
          "Expired execution recovery batch failed; polling will continue",
        );
      }

      if (signal.aborted) break;
      try {
        await delay(options.pollIntervalMs, undefined, { signal });
      } catch (error) {
        if (signal.aborted) break;
        logger.error(
          { err: error, recoveryId: options.recoveryId },
          "Recovery polling wait failed",
        );
        break;
      }
    }
  }

  function start(): void {
    if (started) throw new Error("Recovery runner has already been started");
    if (stopping) throw new Error("Recovery runner has already been stopped");
    started = true;
    const controller = new AbortController();
    stopController = controller;
    loopPromise = pollingLoop(controller.signal);
  }

  async function stop(): Promise<void> {
    stopping = true;
    stopController?.abort();
    await loopPromise;
    await activeRun;
  }

  return { runOnce, start, stop };
}
