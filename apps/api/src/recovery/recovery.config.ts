import { z } from "zod";

const recoveryConfigSchema = z.object({
  RECOVERY_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(100),
  RECOVERY_RETRY_DELAY_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(3_600_000)
    .default(5_000),
  RECOVERY_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(250)
    .max(60_000)
    .default(1_000),
  RECOVERY_DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(3),
});

export type RecoveryConfig = z.infer<typeof recoveryConfigSchema>;

export function parseRecoveryConfig(
  input: NodeJS.ProcessEnv = process.env,
): RecoveryConfig {
  return recoveryConfigSchema.parse(input);
}
