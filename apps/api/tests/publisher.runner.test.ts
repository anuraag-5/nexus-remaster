
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPublisherRunner } from "../src/publisher/publisher.runner.js";
import type { ClaimedOutboxEvent } from "../src/publisher/publisher.types.js";

const claimedEvent: ClaimedOutboxEvent = {
    id: "dispatch-event-1",
    execution_id: "execution-1",
    event_type: "monitor.check.requested",
    publish_attempts: 1,
    publisher_fencing_token: "1",
    region_code: "ap-south-1",
};

const secondEvent: ClaimedOutboxEvent = {
    ...claimedEvent,
    id: "dispatch-event-2",
    execution_id: "execution-2",
    region_code: "us-east-1",
};

function createDependencies(
    events: ClaimedOutboxEvent[] = [claimedEvent],
) {
    // Simulate PostgreSQL returning only the requested number of
    // events and removing them from the available work set.
    const pendingEvents = [...events];

    const claimDueOutboxEvents = vi.fn().mockImplementation(
        async ({ batchSize }: { batchSize: number }) => {
            const claimedEvents = pendingEvents.splice(0, batchSize);

            return {
                claimedCount: claimedEvents.length,
                events: claimedEvents,
            };
        },
    );

    const acknowledgePublishedEvent = vi.fn().mockResolvedValue(true);
    const releaseFailedOutboxEvent = vi.fn().mockResolvedValue(true);

    const add = vi.fn().mockResolvedValue({});
    const getQueue = vi.fn().mockResolvedValue({ add });

    const publisher = {
        claimDueOutboxEvents,
        acknowledgePublishedEvent,
        releaseFailedOutboxEvent,
    };

    const queueRegistry = {
        getQueue,
        close: vi.fn().mockResolvedValue(undefined),
    };

    const runner = createPublisherRunner({
        publisher,
        queueRegistry,
        publisherId: "publisher-test-1",
        batchSize: 50,
        leaseMs: 30_000,
        pollIntervalMs: 1_000,
        publishConcurrency: 2,
    });

    return {
        runner,
        publisher,
        queueRegistry,
        claimDueOutboxEvents,
        acknowledgePublishedEvent,
        releaseFailedOutboxEvent,
        getQueue,
        add,
    };
}

describe("Publisher runner", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("publishes an event to its correct regional queue", async () => {
        const dependencies = createDependencies();

        const result = await dependencies.runner.runOnce();

        expect(dependencies.getQueue).toHaveBeenCalledOnce();
        expect(dependencies.getQueue).toHaveBeenCalledWith("ap-south-1");

        expect(dependencies.add).toHaveBeenCalledOnce();
        expect(dependencies.add).toHaveBeenCalledWith(
            "monitor.check.requested",
            {
                executionId: "execution-1",
                dispatchEventId: "dispatch-event-1",
                regionCode: "ap-south-1",
            },
            {
                jobId: "dispatch-event-1",
            },
        );

        expect(result).toEqual({
            claimed: 1,
            published: 1,
            publicationFailed: 0,
            acknowledgementFailed: 0,
            acknowledgementRejected: 0,
        });
    });

    it("routes different events to their respective regional queues", async () => {
        const dependencies = createDependencies([
            claimedEvent,
            secondEvent,
        ]);

        await dependencies.runner.runOnce();

        expect(dependencies.getQueue).toHaveBeenCalledTimes(2);
        expect(dependencies.getQueue).toHaveBeenCalledWith("ap-south-1");
        expect(dependencies.getQueue).toHaveBeenCalledWith("us-east-1");

        expect(dependencies.add).toHaveBeenCalledTimes(2);
    });

    it("acknowledges an event after successful queue publication", async () => {
        const dependencies = createDependencies();

        await dependencies.runner.runOnce();

        expect(
            dependencies.acknowledgePublishedEvent,
        ).toHaveBeenCalledOnce();

        expect(
            dependencies.acknowledgePublishedEvent,
        ).toHaveBeenCalledWith({
            eventId: "dispatch-event-1",
            publisherId: "publisher-test-1",
            publisherFencingToken: "1",
        });

        expect(
            dependencies.releaseFailedOutboxEvent,
        ).not.toHaveBeenCalled();
    });

    it("releases an event when queue publication fails", async () => {
        const dependencies = createDependencies();

        dependencies.add.mockRejectedValue(
            new Error("Redis connection failed"),
        );

        const result = await dependencies.runner.runOnce();

        expect(
            dependencies.releaseFailedOutboxEvent,
        ).toHaveBeenCalledOnce();

        expect(
            dependencies.releaseFailedOutboxEvent,
        ).toHaveBeenCalledWith({
            eventId: "dispatch-event-1",
            publisherId: "publisher-test-1",
            publisherFencingToken: "1",
            errorMessage: "Redis connection failed",
        });

        expect(
            dependencies.acknowledgePublishedEvent,
        ).not.toHaveBeenCalled();

        expect(result).toMatchObject({
            claimed: 1,
            published: 0,
            publicationFailed: 1,
        });
    });

    it("releases an event when regional queue lookup fails", async () => {
        const dependencies = createDependencies();

        dependencies.getQueue.mockRejectedValue(
            new Error("Region is unknown or disabled"),
        );

        const result = await dependencies.runner.runOnce();

        expect(
            dependencies.releaseFailedOutboxEvent,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                eventId: "dispatch-event-1",
                errorMessage: "Region is unknown or disabled",
            }),
        );

        expect(result.publicationFailed).toBe(1);
        expect(dependencies.add).not.toHaveBeenCalled();
    });

    it("does not release an event when database acknowledgement throws", async () => {
        const dependencies = createDependencies();

        dependencies.acknowledgePublishedEvent.mockRejectedValue(
            new Error("PostgreSQL connection failed"),
        );

        const result = await dependencies.runner.runOnce();

        expect(dependencies.add).toHaveBeenCalledOnce();

        expect(
            dependencies.acknowledgePublishedEvent,
        ).toHaveBeenCalledOnce();

        expect(
            dependencies.releaseFailedOutboxEvent,
        ).not.toHaveBeenCalled();

        expect(result).toMatchObject({
            claimed: 1,
            published: 0,
            acknowledgementFailed: 1,
            publicationFailed: 0,
        });
    });

    it("records a rejected acknowledgement without releasing the event", async () => {
        const dependencies = createDependencies();

        dependencies.acknowledgePublishedEvent.mockResolvedValue(false);

        const result = await dependencies.runner.runOnce();

        expect(result).toMatchObject({
            claimed: 1,
            published: 0,
            acknowledgementRejected: 1,
        });

        expect(
            dependencies.releaseFailedOutboxEvent,
        ).not.toHaveBeenCalled();
    });

    it("returns an empty result when no events are claimed", async () => {
        const dependencies = createDependencies([]);

        const result = await dependencies.runner.runOnce();

        expect(result).toEqual({
            claimed: 0,
            published: 0,
            publicationFailed: 0,
            acknowledgementFailed: 0,
            acknowledgementRejected: 0,
        });

        expect(dependencies.getQueue).not.toHaveBeenCalled();
        expect(dependencies.add).not.toHaveBeenCalled();
    });

    it("does not claim again when runOnce is called while a run is active", async () => {
        const dependencies = createDependencies();

        let signalPublicationStarted!: () => void;
        let resolvePublication!: () => void;

        const publicationStarted = new Promise<void>((resolve) => {
            signalPublicationStarted = resolve;
        });

        dependencies.add.mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolvePublication = () => resolve({});
                    signalPublicationStarted();
                }),
        );

        // Start the first run.
        const firstRun = dependencies.runner.runOnce();

        // Wait until the runner has reached queue.add().
        await publicationStarted;

        // The first run is now definitely active.
        const secondRun = dependencies.runner.runOnce();

        // Both calls must share the same in-flight promise.
        expect(secondRun).toBe(firstRun);

        // Only one database claim should have happened.
        expect(
            dependencies.claimDueOutboxEvents,
        ).toHaveBeenCalledOnce();

        // Allow the queue publication to finish.
        resolvePublication();

        await Promise.all([firstRun, secondRun]);

        // One claim for the event, followed by one empty claim
        // to confirm that no more eligible events remain.
        expect(
            dependencies.claimDueOutboxEvents,
        ).toHaveBeenCalledTimes(2);
    });

    it("respects the configured publication concurrency", async () => {
        const events = Array.from(
            { length: 5 },
            (_, index): ClaimedOutboxEvent => ({
                ...claimedEvent,
                id: `dispatch-event-${index + 1}`,
                execution_id: `execution-${index + 1}`,
            }),
        );

        const dependencies = createDependencies(events);

        let activePublications = 0;
        let maximumActivePublications = 0;

        dependencies.add.mockImplementation(async () => {
            activePublications += 1;

            maximumActivePublications = Math.max(
                maximumActivePublications,
                activePublications,
            );

            await new Promise((resolve) => setTimeout(resolve, 10));

            activePublications -= 1;

            return {};
        });

        await dependencies.runner.runOnce();

        expect(maximumActivePublications).toBeLessThanOrEqual(2);
        expect(maximumActivePublications).toBe(2);
        expect(dependencies.add).toHaveBeenCalledTimes(5);

        expect(
            dependencies.claimDueOutboxEvents.mock.calls.map(
                ([input]) => input.batchSize,
            ),
        ).toEqual([2, 2, 2, 2]);
    });


    it("claims the next batch only after the current batch settles", async () => {
        const thirdEvent: ClaimedOutboxEvent = {
            ...claimedEvent,
            id: "dispatch-event-3",
            execution_id: "execution-3",
        };

        const dependencies = createDependencies([
            claimedEvent,
            secondEvent,
            thirdEvent,
        ]);

        let addCalls = 0;

        let signalFirstBatchStarted!: () => void;
        let resolveFirstBatch!: () => void;
        let signalNextBatchStarted!: () => void;

        const firstBatchStarted = new Promise<void>((resolve) => {
            signalFirstBatchStarted = resolve;
        });

        const firstBatchGate = new Promise<void>((resolve) => {
            resolveFirstBatch = resolve;
        });

        const nextBatchStarted = new Promise<void>((resolve) => {
            signalNextBatchStarted = resolve;
        });

        dependencies.add.mockImplementation(async () => {
            addCalls += 1;

            if (addCalls <= 2) {
                if (addCalls === 2) {
                    signalFirstBatchStarted();
                }

                await firstBatchGate;
            } else if (addCalls === 3) {
                signalNextBatchStarted();
            }

            return {};
        });

        const run = dependencies.runner.runOnce();

        // Both events in the first batch have reached queue publication.
        await firstBatchStarted;

        // The runner must not claim another batch while these are pending.
        expect(
            dependencies.claimDueOutboxEvents,
        ).toHaveBeenCalledOnce();

        // Let the first batch finish.
        resolveFirstBatch();

        // The third event can only start after the first batch settles.
        await nextBatchStarted;

        expect(
            dependencies.claimDueOutboxEvents,
        ).toHaveBeenCalledTimes(2);

        await run;

        expect(dependencies.add).toHaveBeenCalledTimes(3);

        // Two non-empty batches and one final empty claim.
        expect(
            dependencies.claimDueOutboxEvents.mock.calls.map(
                ([input]) => input.batchSize,
            ),
        ).toEqual([2, 2, 2]);
    });

    it("does not claim another batch when stopped during an active batch", async () => {
        const dependencies = createDependencies([
            claimedEvent,
            secondEvent,
        ]);

        let addCalls = 0;

        let signalBatchStarted!: () => void;
        let resolveBatch!: () => void;

        const batchStarted = new Promise<void>((resolve) => {
            signalBatchStarted = resolve;
        });

        const batchGate = new Promise<void>((resolve) => {
            resolveBatch = resolve;
        });

        dependencies.add.mockImplementation(async () => {
            addCalls += 1;

            if (addCalls === 2) {
                signalBatchStarted();
            }

            await batchGate;

            return {};
        });

        const run = dependencies.runner.runOnce();

        // Wait until both events in the claimed batch are publishing.
        await batchStarted;

        expect(
            dependencies.claimDueOutboxEvents,
        ).toHaveBeenCalledOnce();

        // Request shutdown while the batch is still in progress.
        const stop = dependencies.runner.stop();

        // Allow the already-claimed batch to finish.
        resolveBatch();

        await Promise.all([run, stop]);

        expect(dependencies.add).toHaveBeenCalledTimes(2);

        // Shutdown prevents the runner from claiming another batch.
        expect(
            dependencies.claimDueOutboxEvents,
        ).toHaveBeenCalledOnce();

        expect(
            dependencies.acknowledgePublishedEvent,
        ).toHaveBeenCalledTimes(2);
    });

});
