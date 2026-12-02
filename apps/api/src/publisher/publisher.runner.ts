import { logger } from "../lib/logger.js";
import type { MonitorCheckJob } from "../queue/queue.types.js";
import type { ClaimedOutboxEvent } from "./publisher.types.js";
import type {
  PublisherRunResult,
  PublisherRunner,
  PublisherRunnerOptions,
} from "./publisher.runner.types.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validateOptions(options: PublisherRunnerOptions): void {
  if (!options.publisherId.trim()) {
    throw new Error("Publisher runner ID must not be empty");
  }
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 500) {
    throw new Error("Publisher runner batch size must be an integer between 1 and 500");
  }
  if (!Number.isInteger(options.leaseMs) || options.leaseMs < 1) {
    throw new Error("Publisher runner lease duration must be a positive integer");
  }
  if (!Number.isInteger(options.pollIntervalMs) || options.pollIntervalMs < 1) {
    throw new Error("Publisher runner poll interval must be a positive integer");
  }
  const concurrency = options.publishConcurrency ?? 10;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("Publisher runner publish concurrency must be a positive integer");
  }
}

function emptyResult(): PublisherRunResult {
  return {
    claimed: 0,
    published: 0,
    publicationFailed: 0,
    acknowledgementFailed: 0,
    acknowledgementRejected: 0,
  };
}

export function createPublisherRunner(
  options: PublisherRunnerOptions,
): PublisherRunner {
  validateOptions(options);

  const concurrency = options.publishConcurrency ?? 10;
  let activeRun: Promise<PublisherRunResult> | undefined;
  let started = false;
  let stopping = false;
  let loopPromise: Promise<void> | undefined;

  async function publishEvent(
    event: ClaimedOutboxEvent,
    result: PublisherRunResult,
  ): Promise<void> {
    try {
      const queue = await options.queueRegistry.getQueue(event.region_code);
      const job: MonitorCheckJob = {
        executionId: event.execution_id,
        dispatchEventId: event.id,
        regionCode: event.region_code,
      };

      // A repeated custom job ID resolves to the existing BullMQ job.
      // This makes lease-recovery retries safe after ambiguous publication.
      await queue.add(event.event_type, job, { jobId: event.id });
    } catch (error) {
      result.publicationFailed += 1;
      try {
        const released = await options.publisher.releaseFailedOutboxEvent({
          eventId: event.id,
          publisherId: options.publisherId,
          publisherFencingToken: event.publisher_fencing_token,
          errorMessage: errorMessage(error),
        });
        if (!released) {
          logger.warn(
            { eventId: event.id, regionCode: event.region_code },
            "Publisher could not release an event after publication failure; ownership may have expired",
          );
        }
      } catch (releaseError) {
        logger.error(
          {
            err: releaseError,
            publicationError: error,
            eventId: event.id,
            regionCode: event.region_code,
          },
          "Publisher failed to release an event after publication failure",
        );
      }
      return;
    }

    try {
      const acknowledged = await options.publisher.acknowledgePublishedEvent({
        eventId: event.id,
        publisherId: options.publisherId,
        publisherFencingToken: event.publisher_fencing_token,
      });

      if (acknowledged) {
        result.published += 1;
      } else {
        result.acknowledgementRejected += 1;
        logger.warn(
          { eventId: event.id, regionCode: event.region_code },
          "BullMQ accepted the event but acknowledgement was rejected; lease recovery will reconcile it",
        );
      }
    } catch (error) {
      // Redis may already contain the job. Do not release it here: lease
      // expiry and deterministic job identity make the retry safe.
      result.acknowledgementFailed += 1;
      logger.error(
        { err: error, eventId: event.id, regionCode: event.region_code },
        "BullMQ accepted the event but database acknowledgement failed; lease recovery will retry it",
      );
    }
  }


  async function runBatch(): Promise<PublisherRunResult> {
    const result = emptyResult();
    const effectiveClaimSize = Math.min(options.batchSize, concurrency);

    while (!stopping) {
      const claim = await options.publisher.claimDueOutboxEvents({
        batchSize: effectiveClaimSize,
        leaseMs: options.leaseMs,
        publisherId: options.publisherId,
      });

      // No eligible work remains. This run is drained.
      if (claim.events.length === 0) {
        break;
      }

      result.claimed += claim.claimedCount;

      // The claim size is bounded by concurrency, so every claimed
      // event can be processed immediately without waiting in a
      // local worker queue while its lease is running.
      await Promise.all(
        claim.events.map((event) => publishEvent(event, result)),
      );

      // The next iteration claims another batch only after every
      // event in this batch has finished publication and its
      // acknowledgement/release attempt.
    }

    return result;
  }



  function runOnce(): Promise<PublisherRunResult> {
    if (activeRun) return activeRun;
    if (stopping) return Promise.resolve(emptyResult());

    activeRun = runBatch().finally(() => {
      activeRun = undefined;
    });

    return activeRun;
  }


  async function pollingLoop(): Promise<void> {
    while (!stopping) {
      try {
        await runOnce();
      } catch (error) {
        logger.error(
          { err: error, publisherId: options.publisherId },
          "Publisher batch failed; polling will continue",
        );
      }
      if (stopping) break;
      await new Promise<void>((resolve) => setTimeout(resolve, options.pollIntervalMs));
    }
  }

  function start(): void {
    if (started) throw new Error("Publisher runner has already been started");
    if (stopping) throw new Error("Publisher runner has already been stopped");
    started = true;
    loopPromise = pollingLoop();
  }

  async function stop(): Promise<void> {
    stopping = true;
    await loopPromise;
    await activeRun;
  }

  return { runOnce, start, stop };
}
