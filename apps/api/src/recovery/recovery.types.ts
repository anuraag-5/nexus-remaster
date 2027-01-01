export type RecoverExpiredExecutionsInput = {
  batchSize: number;
  retryDelayMs: number;
};

export type RecoverExpiredExecutionsResult = {
  scannedCount: number;
  retriedCount: number;
  failedCount: number;
  cancelledCount: number;
  outboxCreatedCount: number;
};

export type RecoveryRunnerOptions = {
  recoveryId: string;
  batchSize: number;
  retryDelayMs: number;
  pollIntervalMs: number;
};

export type RecoveryRunnerResult = RecoverExpiredExecutionsResult;
