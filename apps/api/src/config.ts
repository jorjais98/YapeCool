import { z } from 'zod';

const bool = (def: boolean) =>
  z.preprocess((v) => (v === undefined || v === '' ? def : String(v).toLowerCase() === 'true'), z.boolean());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.string().default('info'),
  /** Runtime connection (should use a NON-owner role so Row Level Security is enforced). */
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  /** Owner connection used only to run migrations. Falls back to DATABASE_URL. */
  MIGRATION_DATABASE_URL: z.string().optional(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  APP_ENCRYPTION_KEY: z.string().min(32, 'APP_ENCRYPTION_KEY must be at least 32 characters'),
  GOOGLE_CLIENT_ID: z.string().optional(),
  PUBLIC_URL: z.string().url().optional(),
  ALLOW_SIGNUP: bool(true),
  RUN_MIGRATIONS_ON_START: bool(false),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  SESSION_HOURS: z.coerce.number().positive().default(12),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${msg}`);
  }
  return parsed.data;
}

let cached: Config | undefined;
export function config(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}
export function resetConfigForTests() {
  cached = undefined;
}
