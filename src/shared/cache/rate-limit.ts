import { Ratelimit } from "@upstash/ratelimit";
import { redis } from "./redis";

export type RateLimitAction =
  | "analyticsRead"
  | "profileWrite"
  | "syncTrigger"
  | "aiCoach"
  | "authSignIn"
  | "authRegister";

export type RateLimitPolicy = "fail-open" | "fail-closed";

export type RateLimitResult = {
  allowed: boolean;
  retryAfter: number;
  policy: RateLimitPolicy;
};

type ActionConfig = {
  max: number;
  windowSeconds: number;
  prefix: string;
  policy: RateLimitPolicy;
};

export const RATE_LIMIT_CONFIG: Record<RateLimitAction, ActionConfig> = {
  analyticsRead: { max: 60, windowSeconds: 60, prefix: "rl:analytics", policy: "fail-open" },
  profileWrite: { max: 10, windowSeconds: 60, prefix: "rl:profile", policy: "fail-open" },
  syncTrigger: { max: 5, windowSeconds: 300, prefix: "rl:sync", policy: "fail-closed" },
  aiCoach: { max: 10, windowSeconds: 600, prefix: "rl:ai", policy: "fail-closed" },
  authSignIn: { max: 10, windowSeconds: 300, prefix: "rl:auth:signin", policy: "fail-closed" },
  authRegister: { max: 5, windowSeconds: 900, prefix: "rl:auth:register", policy: "fail-closed" },
};

const limiters = redis
  ? {
      analyticsRead: new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(60, "1 m"), prefix: "rl:analytics" }),
      profileWrite: new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(10, "1 m"), prefix: "rl:profile" }),
      syncTrigger: new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(5, "5 m"), prefix: "rl:sync" }),
      aiCoach: new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(10, "10 m"), prefix: "rl:ai" }),
      authSignIn: new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(10, "5 m"), prefix: "rl:auth:signin" }),
      authRegister: new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(5, "15 m"), prefix: "rl:auth:register" }),
    }
  : null;

// Bounded process-local sliding window used only when Redis is not configured
const localBuckets = new Map<string, number[]>();

function checkLocalRateLimit(action: RateLimitAction, key: string): RateLimitResult {
  const cfg = RATE_LIMIT_CONFIG[action];
  const bucketKey = `${cfg.prefix}:${key}`;
  const now = Date.now();
  const windowMs = cfg.windowSeconds * 1000;
  const timestamps = (localBuckets.get(bucketKey) ?? []).filter((t) => now - t < windowMs);

  if (timestamps.length >= cfg.max) {
    const oldest = timestamps[0] ?? now;
    const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    localBuckets.set(bucketKey, timestamps);
    return { allowed: false, retryAfter, policy: cfg.policy };
  }

  timestamps.push(now);
  localBuckets.set(bucketKey, timestamps);
  return { allowed: true, retryAfter: 0, policy: cfg.policy };
}

export function resetLocalRateLimiters(): void {
  localBuckets.clear();
}

export async function checkRateLimit(
  action: RateLimitAction,
  identifier: string,
  customLimiter?: { limit(id: string): Promise<{ success: boolean; reset: number }> } | null
): Promise<RateLimitResult> {
  const cfg = RATE_LIMIT_CONFIG[action];
  const activeLimiter = customLimiter !== undefined ? customLimiter : limiters?.[action];

  if (!activeLimiter) {
    // When Redis is not configured, enforce local sliding-window limits for fail-closed actions
    // and allow fail-open actions.
    if (cfg.policy === "fail-closed") {
      return checkLocalRateLimit(action, identifier);
    }
    return { allowed: true, retryAfter: 0, policy: cfg.policy };
  }

  try {
    const result = await activeLimiter.limit(identifier);
    return {
      allowed: result.success,
      retryAfter: result.success ? 0 : Math.max(1, Math.ceil((result.reset - Date.now()) / 1000)),
      policy: cfg.policy,
    };
  } catch {
    if (cfg.policy === "fail-closed") {
      console.warn(`[rate-limit] Redis unavailable for sensitive action "${action}"; failing closed`);
      return { allowed: false, retryAfter: 60, policy: cfg.policy };
    }
    console.warn(`[rate-limit] Redis unavailable for "${action}"; failing open`);
    return { allowed: true, retryAfter: 0, policy: cfg.policy };
  }
}
