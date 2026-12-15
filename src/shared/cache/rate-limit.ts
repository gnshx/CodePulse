import { Ratelimit } from "@upstash/ratelimit";
import { redis } from "./redis";

const limiters = redis ? {
  analyticsRead: new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(60, "1 m"), prefix: "rl:analytics" }),
  profileWrite: new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(10, "1 m"), prefix: "rl:profile" }),
} : null;

export async function checkRateLimit(action: "analyticsRead" | "profileWrite", userId: string): Promise<{ allowed: boolean; retryAfter: number }> {
  // Availability-first for authenticated, non-payment endpoints only.
  // Never reuse this fail-open helper for credential or financial operations.
  if (!limiters) return { allowed: true, retryAfter: 0 };
  try {
    const result = await limiters[action].limit(userId);
    return { allowed: result.success, retryAfter: Math.max(1, Math.ceil((result.reset - Date.now()) / 1000)) };
  } catch {
    console.warn("[rate-limit] Redis unavailable; authenticated request allowed");
    return { allowed: true, retryAfter: 0 };
  }
}
