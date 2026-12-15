import { Redis } from "@upstash/redis";

export type RedisLike = {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, opts?: { ex?: number }): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  incr?(key: string): Promise<number>;
};

const hasRedisConfig = Boolean(
  process.env.UPSTASH_REDIS_REST_URL &&
    process.env.UPSTASH_REDIS_REST_TOKEN &&
    !process.env.UPSTASH_REDIS_REST_URL.includes("your-url")
);

const globalForRedis = globalThis as unknown as {
  redis: Redis | undefined;
};

export const redis = hasRedisConfig
  ? (globalForRedis.redis ??
    new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    }))
  : null;

if (process.env.NODE_ENV !== "production" && redis) {
  globalForRedis.redis = redis;
}

// ─────────────────────────────────────────────
// Cache Keys
// ─────────────────────────────────────────────
export const CACHE_KEYS = {
  leetcodeProfile: (username: string) => `lc:profile:${username}`,
  codeforcesProfile: (username: string) => `cf:profile:${username}`,
  gfgProfile: (username: string) => `gfg:profile:${username}`,
  codechefProfile: (username: string) => `cc:profile:${username}`,
  userAnalytics: (userId: string) => `analytics:${userId}`,
  userAnalyticsVersion: (userId: string) => `analytics:ver:${userId}`,
  recommendations: (userId: string) => `recs:${userId}`,
  aiCoach: (userId: string) => `ai:coach:${userId}`,
} as const;

// Cache TTLs in seconds
export const CACHE_TTL = {
  SHORT: 60 * 5,        // 5 minutes
  MEDIUM: 60 * 60,      // 1 hour
  LONG: 60 * 60 * 6,    // 6 hours
  DAY: 60 * 60 * 24,    // 1 day
} as const;

export async function withCache<T>(
  key: string,
  ttl: number,
  fn: () => Promise<T>,
  options?: { versionKey?: string; client?: RedisLike | null }
): Promise<T> {
  const client = options?.client !== undefined ? options.client : redis;
  if (!client) {
    return fn();
  }

  let versionBefore: number | string | null = null;
  if (options?.versionKey) {
    try {
      versionBefore = await client.get<number | string>(options.versionKey);
    } catch {}
  }

  try {
    const cached = await client.get<T>(key);
    if (cached !== null && cached !== undefined) return cached;
  } catch {}

  const result = await fn();

  // Prevent stale cache repopulation if a concurrent write bumped versionKey during fn()
  if (options?.versionKey) {
    try {
      const versionAfter = await client.get<number | string>(options.versionKey);
      if (versionBefore !== versionAfter) {
        return result;
      }
    } catch {
      return result;
    }
  }

  try {
    await client.set(key, result, { ex: ttl });
  } catch {}

  return result;
}

/** Cache invalidation is best-effort; a committed database write must not be reported as failed. */
export async function invalidateCache(
  ...keys: string[]
): Promise<void> {
  if (!redis || keys.length === 0) return;
  try {
    await redis.del(...keys);
  } catch {
    console.warn("[cache] invalidation failed; entries will expire by TTL");
  }
}

/**
 * Bumps a version key (when supported) and deletes cached keys so in-flight
 * readers cannot repopulate stale values after a write commits.
 */
export async function invalidateVersionedCache(
  versionKey: string,
  keys: string[],
  client: RedisLike | null = redis
): Promise<void> {
  if (!client) return;
  try {
    if (client.incr) {
      await client.incr(versionKey);
    } else {
      await client.set(versionKey, Date.now(), { ex: CACHE_TTL.DAY });
    }
    if (keys.length > 0) {
      await client.del(...keys);
    }
  } catch {
    console.warn("[cache] versioned invalidation failed; entries will expire by TTL");
  }
}
