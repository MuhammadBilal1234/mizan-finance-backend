import 'dotenv/config';
import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().optional(),
  DATABASE_SSL: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  CLERK_SECRET_KEY: z.string().optional(),
  CLERK_JWT_KEY: z.string().optional(),
  CLERK_AUTHORIZED_PARTIES: z.string().optional(),
  ALLOW_DEV_AUTH: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  ALLOW_DEMO_MODE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  CORS_ORIGINS: z.string().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

export const env: Env = EnvSchema.parse(process.env);

/** Dev-header auth is only ever honoured outside production. */
export const devAuthEnabled = (): boolean =>
  env.NODE_ENV !== 'production' && (env.ALLOW_DEV_AUTH || process.env.ALLOW_DEV_AUTH === 'true');

/** Shared sandbox account used by the mobile app's "Explore Live Demo" button. */
export const DEMO_USER_ID = 'demo-mizan-user';

/** Header auth for a given id: any id in dev, or only the demo user when ALLOW_DEMO_MODE=true. */
export const headerAuthAllowed = (devId: string): boolean =>
  devAuthEnabled() || (env.ALLOW_DEMO_MODE && devId === DEMO_USER_ID);
