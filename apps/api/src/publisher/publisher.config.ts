import { z } from "zod";

const publisherConfigSchema = z.object({
  PUBLISHER_BATCH_SIZE: z.coerce.number().int().min(1).max(500),
  PUBLISHER_LEASE_MS: z.coerce.number().int().min(1),
  PUBLISHER_POLL_INTERVAL_MS: z.coerce.number().int().min(1).max(60_000),
  PUBLISHER_CONCURRENCY: z.coerce.number().int().min(1).max(100),
  PUBLISHER_DB_POOL_MAX: z.coerce.number().int().min(1).max(50),
});

export type PublisherConfig = z.infer<typeof publisherConfigSchema>;

export function parsePublisherConfig(
  input: NodeJS.ProcessEnv = process.env,
): PublisherConfig {
  return publisherConfigSchema.parse(input);
}
