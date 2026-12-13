export type ClaimMonitorExecutionInput = {
  executionId: string;
  dispatchEventId: string;
  regionCode: string;
  workerId: string;
  leaseMs: number;
};

export type ClaimedMonitorExecution = {
  executionId: string;
  probeId: string;
  monitorId: string;
  regionCode: string;
  url: string;
  timeoutMs: number;
  attemptCount: number;
  maxAttempts: number;
  fencingToken: string;
  leaseExpiresAt: Date;
};

import type { MonitorHttpCheckResult } from "../monitors/monitor-http-checker.js";

export type CompleteMonitorExecutionInput = {
  executionId: string;
  workerId: string;
  fencingToken: string;
  result: MonitorHttpCheckResult;
};
