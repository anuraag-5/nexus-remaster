import type { createPublisherService } from "./publisher.service.js";
import type { createQueueRegistry } from "../queue/queue.registry.js";

export type PublisherService = ReturnType<typeof createPublisherService>;
export type PublisherQueueRegistry = ReturnType<typeof createQueueRegistry>;

export type PublisherRunnerOptions = {
  publisher: PublisherService;
  queueRegistry: PublisherQueueRegistry;
  publisherId: string;
  batchSize: number;
  leaseMs: number;
  pollIntervalMs: number;
  /** Maximum number of claimed events published concurrently. Defaults to 10. */
  publishConcurrency?: number;
};

export type PublisherRunResult = {
  claimed: number;
  published: number;
  publicationFailed: number;
  acknowledgementFailed: number;
  acknowledgementRejected: number;
};

export type PublisherRunner = {
  runOnce(): Promise<PublisherRunResult>;
  start(): void;
  stop(): Promise<void>;
};
