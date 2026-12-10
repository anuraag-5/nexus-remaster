import { z } from "zod";

const workerConfigSchema = z.object({
  WORKER_REGION_CODE: z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(63)
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      "WORKER_REGION_CODE must be a lowercase, hyphen-separated region code",
    ),

  WORKER_CONCURRENCY: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(5),

  WORKER_DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),

  // The HTTP checker permits up to 60 seconds. Keep the execution lease
  // longer than that ceiling so a normal check does not outlive its lease.
  WORKER_EXECUTION_LEASE_MS: z.coerce
    .number()
    .int()
    .min(65_000)
    .max(300_000)
    .default(90_000),
});

export type WorkerConfig = z.infer<typeof workerConfigSchema>;

export function parseWorkerConfig(
  input: NodeJS.ProcessEnv = process.env,
): WorkerConfig {
  return workerConfigSchema.parse(input);
}
