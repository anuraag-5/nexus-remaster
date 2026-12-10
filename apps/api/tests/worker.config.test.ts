import { describe, expect, it } from "vitest";

import { parseWorkerConfig } from "../src/worker/worker.config.js";

describe("worker configuration", () => {
  it("uses safe defaults while requiring an explicit region", () => {
    expect(() => parseWorkerConfig({})).toThrow();

    expect(
      parseWorkerConfig({
        WORKER_REGION_CODE: "ap-south-1",
      }),
    ).toEqual({
      WORKER_REGION_CODE: "ap-south-1",
      WORKER_CONCURRENCY: 5,
      WORKER_DB_POOL_MAX: 5,
      WORKER_EXECUTION_LEASE_MS: 90_000,
    });
  });

  it("normalizes and accepts a valid region and custom values", () => {
    const config = parseWorkerConfig({
      WORKER_REGION_CODE: " US-EAST-1 ",
      WORKER_CONCURRENCY: "12",
      WORKER_DB_POOL_MAX: "8",
      WORKER_EXECUTION_LEASE_MS: "120000",
    });

    expect(config).toEqual({
      WORKER_REGION_CODE: "us-east-1",
      WORKER_CONCURRENCY: 12,
      WORKER_DB_POOL_MAX: 8,
      WORKER_EXECUTION_LEASE_MS: 120_000,
    });
  });

  it.each(["", "   ", "us_east_1", "-ap-south-1", "ap--south-1"])(
    "rejects invalid region codes: %s",
    (value) => {
      expect(() =>
        parseWorkerConfig({
          WORKER_REGION_CODE: value,
        }),
      ).toThrow();
    },
  );

  it.each(["0", "101", "1.5", "invalid"])(
    "rejects invalid concurrency values: %s",
    (value) => {
      expect(() =>
        parseWorkerConfig({
          WORKER_REGION_CODE: "ap-south-1",
          WORKER_CONCURRENCY: value,
        }),
      ).toThrow();
    },
  );

  it.each(["0", "51", "1.5", "invalid"])(
    "rejects invalid database pool sizes: %s",
    (value) => {
      expect(() =>
        parseWorkerConfig({
          WORKER_REGION_CODE: "ap-south-1",
          WORKER_DB_POOL_MAX: value,
        }),
      ).toThrow();
    },
  );

  it.each(["64999", "300001", "1.5", "invalid"])(
    "rejects execution leases outside the supported range: %s",
    (value) => {
      expect(() =>
        parseWorkerConfig({
          WORKER_REGION_CODE: "ap-south-1",
          WORKER_EXECUTION_LEASE_MS: value,
        }),
      ).toThrow();
    },
  );
});
