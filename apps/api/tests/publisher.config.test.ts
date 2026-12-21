import { describe, expect, it } from "vitest";

import { parsePublisherConfig } from "../src/publisher/publisher.config.js";

const validConfig = {
  PUBLISHER_BATCH_SIZE: "50",
  PUBLISHER_LEASE_MS: "30000",
  PUBLISHER_POLL_INTERVAL_MS: "1000",
  PUBLISHER_CONCURRENCY: "10",
  PUBLISHER_DB_POOL_MAX: "3",
};

describe("publisher configuration", () => {
  it("parses all required publisher settings", () => {
    expect(parsePublisherConfig(validConfig)).toEqual({
      PUBLISHER_BATCH_SIZE: 50,
      PUBLISHER_LEASE_MS: 30_000,
      PUBLISHER_POLL_INTERVAL_MS: 1_000,
      PUBLISHER_CONCURRENCY: 10,
      PUBLISHER_DB_POOL_MAX: 3,
    });
  });

  it("rejects missing required settings", () => {
    expect(() => parsePublisherConfig({})).toThrow();
  });

  it.each(["0", "501", "1.5", "invalid"])(
    "rejects invalid batch sizes: %s",
    (value) => {
      expect(() =>
        parsePublisherConfig({ ...validConfig, PUBLISHER_BATCH_SIZE: value }),
      ).toThrow();
    },
  );

  it.each(["0", "-1", "1.5", "invalid"])(
    "rejects invalid lease durations: %s",
    (value) => {
      expect(() =>
        parsePublisherConfig({ ...validConfig, PUBLISHER_LEASE_MS: value }),
      ).toThrow();
    },
  );

  it.each(["0", "60001", "1.5", "invalid"])(
    "rejects invalid polling intervals: %s",
    (value) => {
      expect(() =>
        parsePublisherConfig({
          ...validConfig,
          PUBLISHER_POLL_INTERVAL_MS: value,
        }),
      ).toThrow();
    },
  );

  it.each(["0", "101", "1.5", "invalid"])(
    "rejects invalid concurrency values: %s",
    (value) => {
      expect(() =>
        parsePublisherConfig({ ...validConfig, PUBLISHER_CONCURRENCY: value }),
      ).toThrow();
    },
  );

  it.each(["0", "-1", "1.5", "invalid"])(
    "rejects invalid database pool sizes: %s",
    (value) => {
      expect(() =>
        parsePublisherConfig({ ...validConfig, PUBLISHER_DB_POOL_MAX: value }),
      ).toThrow();
    },
  );
});
