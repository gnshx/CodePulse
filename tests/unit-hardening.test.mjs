import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConnectionString } from "../src/shared/db/client.ts";
import {
  calculateAnalyticsSummary,
  computeStreaks,
} from "../src/modules/analytics/service.ts";
import {
  invalidateVersionedCache,
  withCache,
} from "../src/shared/cache/redis.ts";
import {
  checkRateLimit,
  resetLocalRateLimiters,
} from "../src/shared/cache/rate-limit.ts";
import { isValidSubmissionDate } from "../src/modules/sync/ingestion.ts";

test("normalizeConnectionString avoids double-encoding and encodes raw special chars", () => {
  const alreadyEncoded =
    "postgresql://postgres.ref:Ganesh%402305200@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres";
  assert.equal(normalizeConnectionString(alreadyEncoded), alreadyEncoded);

  const rawSpecial =
    "postgresql://postgres.ref:Ganesh@2305200@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres";
  assert.equal(normalizeConnectionString(rawSpecial), alreadyEncoded);

  assert.throws(() => normalizeConnectionString(""), /DATABASE_URL/);
});

test("computeStreaks handles active today, active yesterday, and historical longest streaks", () => {
  const now = new Date("2026-12-15T12:00:00Z");
  const stats = [
    { date: new Date("2026-12-14T00:00:00Z"), solved: 2 },
    { date: new Date("2026-12-13T00:00:00Z"), solved: 1 },
    { date: new Date("2026-12-12T00:00:00Z"), solved: 3 },
    // gap on Dec 11
    { date: new Date("2026-12-05T00:00:00Z"), solved: 1 },
    { date: new Date("2026-12-04T00:00:00Z"), solved: 1 },
    { date: new Date("2026-12-03T00:00:00Z"), solved: 1 },
    { date: new Date("2026-12-02T00:00:00Z"), solved: 1 },
    { date: new Date("2026-12-01T00:00:00Z"), solved: 1 },
  ];

  const streaks = computeStreaks(stats, now);
  assert.equal(streaks.currentStreak, 3);
  assert.equal(streaks.longestStreak, 5);
});

test("calculateAnalyticsSummary deduplicates topics, distinguishes acceptance vs solve rate, and scopes handles", () => {
  const now = new Date("2026-12-15T12:00:00Z");
  const summary = calculateAnalyticsSummary({
    now,
    linkedHandles: {
      LEETCODE: "ganesh_lc",
      CODEFORCES: "ganesh_cf",
    },
    submissions: [
      // Problem 1: 1 WA + 2 Accepted (should count as 1 solved, 2/4 or 2/3 acceptance)
      {
        problemId: "p1",
        status: "Wrong Answer",
        platform: "LEETCODE",
        platformUsername: "ganesh_lc",
        submittedAt: new Date("2026-12-15T08:00:00Z"),
        problem: { platform: "LEETCODE", difficulty: "EASY", topics: ["Array", "Hash Table"] },
      },
      {
        problemId: "p1",
        status: "Accepted",
        platform: "LEETCODE",
        platformUsername: "ganesh_lc",
        submittedAt: new Date("2026-12-15T08:05:00Z"),
        problem: { platform: "LEETCODE", difficulty: "EASY", topics: ["Array", "Hash Table"] },
      },
      {
        problemId: "p1",
        status: "Accepted",
        platform: "LEETCODE",
        platformUsername: "ganesh_lc",
        submittedAt: new Date("2026-12-15T08:10:00Z"),
        problem: { platform: "LEETCODE", difficulty: "EASY", topics: ["Array", "Hash Table"] },
      },
      // Problem 2: 1 Wrong Answer only (attempted, not solved)
      {
        problemId: "p2",
        status: "Wrong Answer",
        platform: "CODEFORCES",
        platformUsername: "ganesh_cf",
        submittedAt: new Date("2026-12-15T09:00:00Z"),
        problem: { platform: "CODEFORCES", difficulty: null, topics: ["graphs"] },
      },
      // Problem 3: Accepted under an OLD unlinked handle (must be excluded)
      {
        problemId: "p3",
        status: "Accepted",
        platform: "CODEFORCES",
        platformUsername: "old_handle",
        submittedAt: new Date("2026-12-14T09:00:00Z"),
        problem: { platform: "CODEFORCES", difficulty: null, topics: ["dp"] },
      },
    ],
    ratings: [
      {
        platform: "CODEFORCES",
        platformUsername: "ganesh_cf",
        rating: 1200,
        recordedAt: new Date("2026-12-01T00:00:00Z"),
      },
      {
        platform: "CODEFORCES",
        platformUsername: "ganesh_cf",
        rating: 1450,
        recordedAt: new Date("2026-12-10T00:00:00Z"),
      },
    ],
    dailyStats: [{ date: new Date("2026-12-15T00:00:00Z"), solved: 1 }],
  });

  assert.equal(summary.totalSolved, 1);
  assert.equal(summary.easySolved, 1);
  assert.equal(summary.mediumSolved, 0);
  assert.equal(summary.hardSolved, 0);
  // 2 accepted out of 4 scoped submissions = 50%
  assert.equal(summary.acceptanceRate, 50);
  // 1 solved problem out of 2 attempted problems = 50%
  assert.equal(summary.problemSolveRate, 50);
  assert.equal(summary.platformStats.LEETCODE?.solved, 1);
  assert.equal(summary.platformStats.CODEFORCES?.rating, 1450);
  // "Array" counted once even though p1 had 2 accepted submissions
  const expectedOneSolvedScore = Math.round((Math.log(2) / Math.log(51)) * 100);
  assert.equal(summary.topicMastery.Array, expectedOneSolvedScore);
  assert.equal(summary.topicMastery.dp, undefined);
});

test("withCache handles Redis outage fallback and prevents stale cache repopulation", async () => {
  const failingRedis = {
    async get() {
      throw new Error("ECONNREFUSED");
    },
    async set() {
      throw new Error("ECONNREFUSED");
    },
    async del() {
      throw new Error("ECONNREFUSED");
    },
  };

  const fallbackVal = await withCache("k1", 60, async () => ({ ok: true }), {
    client: failingRedis,
  });
  assert.deepEqual(fallbackVal, { ok: true });

  // Stale repopulation test using in-memory RedisLike
  const store = new Map();
  const memRedis = {
    async get(k) {
      return store.get(k) ?? null;
    },
    async set(k, v) {
      store.set(k, v);
      return "OK";
    },
    async del(...keys) {
      for (const k of keys) store.delete(k);
      return keys.length;
    },
    async incr(k) {
      const next = Number(store.get(k) ?? 0) + 1;
      store.set(k, next);
      return next;
    },
  };

  // Simulate concurrent write bumping versionKey while reader is computing fn()
  const staleResult = await withCache(
    "analytics:u1",
    300,
    async () => {
      await invalidateVersionedCache("analytics:ver:u1", ["analytics:u1"], memRedis);
      return { totalSolved: 10 };
    },
    { versionKey: "analytics:ver:u1", client: memRedis }
  );

  assert.deepEqual(staleResult, { totalSolved: 10 });
  // Stale value must NOT have been written back to cache!
  assert.equal(store.get("analytics:u1"), undefined);
});

test("checkRateLimit enforces fail-open vs fail-closed policies and local sliding window", async () => {
  resetLocalRateLimiters();

  // Local sliding window for fail-closed authSignIn (limit 10 / 5m)
  for (let i = 0; i < 10; i++) {
    const res = await checkRateLimit("authSignIn", "user@example.com", null);
    assert.equal(res.allowed, true);
  }
  const blocked = await checkRateLimit("authSignIn", "user@example.com", null);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfter >= 1);
  assert.equal(blocked.policy, "fail-closed");

  // Throwing Redis limiter: fail-open vs fail-closed
  const brokenLimiter = {
    async limit() {
      throw new Error("Redis timeout");
    },
  };
  const openRes = await checkRateLimit("analyticsRead", "u1", brokenLimiter);
  assert.equal(openRes.allowed, true);
  assert.equal(openRes.policy, "fail-open");

  const closedRes = await checkRateLimit("authRegister", "u1@example.com", brokenLimiter);
  assert.equal(closedRes.allowed, false);
  assert.equal(closedRes.policy, "fail-closed");
  assert.equal(closedRes.retryAfter, 60);
});

test("isValidSubmissionDate rejects invalid, pre-2000, and far-future timestamps", () => {
  const now = Date.UTC(2026, 11, 15);
  assert.equal(isValidSubmissionDate(new Date("2026-12-14T00:00:00Z"), now), true);
  assert.equal(isValidSubmissionDate(new Date("1999-01-01T00:00:00Z"), now), false);
  assert.equal(isValidSubmissionDate(new Date("invalid"), now), false);
  assert.equal(isValidSubmissionDate(new Date("2099-01-01T00:00:00Z"), now), false);
});
