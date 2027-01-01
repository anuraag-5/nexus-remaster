import { describe, expect, it, vi } from "vitest";

import { createRecoveryRunner } from "../src/recovery/recovery.runner.js";

describe("recovery runner", () => {
  const options = {
    recoveryId: "recovery-test-1",
    batchSize: 75,
    retryDelayMs: 5_000,
    pollIntervalMs: 1_000,
  };

  it("passes configured recovery settings to the service", async () => {
    const recoverExpiredExecutions = vi.fn().mockResolvedValue({
      scannedCount: 2,
      retriedCount: 1,
      failedCount: 1,
      cancelledCount: 0,
      outboxCreatedCount: 1,
    });
    const runner = createRecoveryRunner({
      ...options,
      recoverExpiredExecutions,
    });

    await expect(runner.runOnce()).resolves.toEqual({
      scannedCount: 2,
      retriedCount: 1,
      failedCount: 1,
      cancelledCount: 0,
      outboxCreatedCount: 1,
    });

    expect(recoverExpiredExecutions).toHaveBeenCalledWith({
      batchSize: 75,
      retryDelayMs: 5_000,
    });
  });

  it("does not overlap concurrent recovery runs", async () => {
    let resolveRun!: (value: {
      scannedCount: number;
      retriedCount: number;
      failedCount: number;
      cancelledCount: number;
      outboxCreatedCount: number;
    }) => void;
    const recoverExpiredExecutions = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveRun = resolve;
        }),
    );
    const runner = createRecoveryRunner({
      ...options,
      recoverExpiredExecutions,
    });

    const first = runner.runOnce();
    const second = runner.runOnce();

    expect(recoverExpiredExecutions).toHaveBeenCalledOnce();
    resolveRun({
      scannedCount: 0,
      retriedCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      outboxCreatedCount: 0,
    });
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });

  it("stops polling promptly during the wait interval", async () => {
    const recoverExpiredExecutions = vi.fn().mockResolvedValue({
      scannedCount: 0,
      retriedCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      outboxCreatedCount: 0,
    });
    const runner = createRecoveryRunner({
      ...options,
      pollIntervalMs: 60_000,
      recoverExpiredExecutions,
    });

    runner.start();
    await vi.waitFor(() => {
      expect(recoverExpiredExecutions).toHaveBeenCalledOnce();
    });

    await runner.stop();
    expect(recoverExpiredExecutions).toHaveBeenCalledOnce();
  });

  it("rejects invalid configuration", () => {
    expect(() =>
      createRecoveryRunner({
        ...options,
        recoveryId: " ",
        recoverExpiredExecutions: vi.fn(),
      }),
    ).toThrow("Recovery runner ID");
  });
});
