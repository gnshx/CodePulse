import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { pgPool, prisma } from "../src/shared/db/client.ts";
import {
  persistPlatformRatings,
  persistPlatformSubmissions,
} from "../src/modules/sync/ingestion.ts";
import { computeAnalytics } from "../src/modules/analytics/service.ts";
import { triggerPlatformSync } from "../src/modules/sync/service.ts";
import { executePlatformRefresh } from "../src/jobs/platform-refresh.ts";
import { hashPassword, verifyPassword } from "../src/modules/auth/password.ts";

let testUserId = "";
let testProfileId = "";

before(async () => {
  await prisma.user.deleteMany({ where: { email: "pg-integration@example.com" } });

  const passwordHash = await hashPassword("StrongPass123!");
  const user = await prisma.user.create({
    data: {
      email: "pg-integration@example.com",
      username: "pg_integ_user",
      name: "PG Integration",
      passwordHash,
      profile: {
        create: {
          leetcodeUsername: "lc_alice",
          codeforcesUsername: "cf_alice",
        },
      },
    },
    include: { profile: true },
  });

  testUserId = user.id;
  testProfileId = user.profile ? user.profile.id : "";
});

after(async () => {
  if (testUserId) {
    await prisma.user.delete({ where: { id: testUserId } }).catch(() => {});
  }
  await prisma.$disconnect();
  await pgPool.end();
});

test("password hashing and verification work against persisted User record", async () => {
  const user = await prisma.user.findUnique({ where: { id: testUserId } });
  assert.ok(user?.passwordHash);
  assert.equal(await verifyPassword("StrongPass123!", user.passwordHash), true);
  assert.equal(await verifyPassword("WrongPassword!", user.passwordHash), false);
});

test("duplicate and concurrent submission imports remain idempotent in PostgreSQL", async () => {
  const batch = [
    {
      externalSubmissionId: "cf-sub-1001",
      platform: "CODEFORCES",
      platformUsername: "cf_alice",
      status: "Accepted",
      language: "GNU C++20",
      runtime: 46,
      memory: 1024,
      submittedAt: new Date("2026-12-14T10:00:00Z"),
      problem: {
        platformId: "1A",
        platform: "CODEFORCES",
        title: "Theatre Square",
        slug: "1a",
        topics: ["math"],
        url: "https://codeforces.com/contest/1/problem/A",
      },
    },
    {
      externalSubmissionId: "cf-sub-1002",
      platform: "CODEFORCES",
      platformUsername: "cf_alice",
      status: "Wrong Answer",
      language: "GNU C++20",
      submittedAt: new Date("2026-12-14T10:05:00Z"),
      problem: {
        platformId: "1B",
        platform: "CODEFORCES",
        title: "Spreadsheet",
        slug: "1b",
        topics: ["implementation", "math"],
        url: "https://codeforces.com/contest/1/problem/B",
      },
    },
  ];

  // Duplicate sequential run
  await persistPlatformSubmissions(testProfileId, testUserId, batch, prisma);
  await persistPlatformSubmissions(testProfileId, testUserId, batch, prisma);

  // Concurrent run
  await Promise.all([
    persistPlatformSubmissions(testProfileId, testUserId, batch, prisma),
    persistPlatformSubmissions(testProfileId, testUserId, batch, prisma),
  ]);

  const subs = await prisma.submission.findMany({ where: { profileId: testProfileId } });
  assert.equal(subs.length, 2);

  const ratingsCount = await persistPlatformRatings(
    testProfileId,
    [
      {
        platform: "CODEFORCES",
        platformUsername: "cf_alice",
        contestId: "1",
        contestName: "Codeforces Beta Round 1",
        rating: 1520,
        rank: 120,
        recordedAt: new Date("2026-12-14T12:00:00Z"),
      },
    ],
    prisma
  );
  assert.equal(ratingsCount, 1);

  const analytics = await computeAnalytics(testUserId);
  assert.ok(analytics);
  assert.equal(analytics.totalSolved, 1);
  assert.equal(analytics.acceptanceRate, 50);
  assert.equal(analytics.platformStats.CODEFORCES?.rating, 1520);
});

test("changing linked username isolates old handle history without deleting data", async () => {
  await prisma.profile.update({
    where: { id: testProfileId },
    data: { codeforcesUsername: "cf_bob" },
  });

  await persistPlatformSubmissions(
    testProfileId,
    testUserId,
    [
      {
        externalSubmissionId: "cf-sub-2001",
        platform: "CODEFORCES",
        platformUsername: "cf_bob",
        status: "Accepted",
        submittedAt: new Date("2026-12-15T09:00:00Z"),
        problem: {
          platformId: "4A",
          platform: "CODEFORCES",
          title: "Watermelon",
          slug: "4a",
          topics: ["brute force", "math"],
          url: "https://codeforces.com/contest/4/problem/A",
        },
      },
    ],
    prisma
  );

  const bobAnalytics = await computeAnalytics(testUserId);
  assert.ok(bobAnalytics);
  // Only cf_bob's 1 problem (4A) is counted, not cf_alice's 1A or 1B
  assert.equal(bobAnalytics.totalSolved, 1);
  assert.equal(bobAnalytics.acceptanceRate, 100);

  // Total rows in DB still preserve both histories
  const allSubs = await prisma.submission.count({ where: { profileId: testProfileId } });
  assert.equal(allSubs, 3);
});

test("triggerPlatformSync deduplicates rapid repeat requests for the same user", async () => {
  // Stub inngest.send? triggerPlatformSync calls inngest.send; if INNGEST_EVENT_KEY is missing in test,
  // we test deduplication when a pending RefreshLog already exists.
  const execId = "manual-pending-exec-1";
  await prisma.refreshLog.create({
    data: {
      executionId: execId,
      userId: testUserId,
      platform: "LEETCODE",
      status: "pending",
      startedAt: new Date(),
    },
  });

  const second = await triggerPlatformSync(testUserId);
  assert.equal(second.deduplicated, true);
  assert.equal(second.executionId, execId);
});

test("executePlatformRefresh records partial state when one provider fails and preserves existing data", async () => {
  await prisma.profile.update({
    where: { id: testProfileId },
    data: {
      leetcodeUsername: "lc_alice",
      codeforcesUsername: "cf_bob",
    },
  });

  const execId = "exec-partial-1";
  const res = await executePlatformRefresh(
    testUserId,
    execId,
    (_id, fn) => fn(),
    {
      fetchLeetCodeSubmissions: async () => [
        {
          externalSubmissionId: "lc-sub-9001",
          platform: "LEETCODE",
          platformUsername: "lc_alice",
          status: "Accepted",
          language: "typescript",
          submittedAt: new Date("2026-12-15T10:00:00Z"),
          problem: {
            platformId: "two-sum",
            platform: "LEETCODE",
            title: "Two Sum",
            slug: "two-sum",
            topics: [],
            url: "https://leetcode.com/problems/two-sum/",
          },
        },
      ],
      fetchCodeforcesSubmissions: async () => {
        throw new Error("Codeforces 503 Service Unavailable");
      },
      fetchCodeforcesRatings: async () => [],
    }
  );

  assert.equal(res.status, "partial");
  assert.equal(res.platformResults.LEETCODE.status, "success");
  assert.equal(res.platformResults.CODEFORCES.status, "failed");

  const log = await prisma.refreshLog.findUnique({ where: { executionId: execId } });
  assert.equal(log?.status, "partial");

  // Existing cf_bob submission + new lc_alice submission both exist (2 solved problems)
  const analytics = await prisma.analytics.findUnique({ where: { profileId: testProfileId } });
  assert.equal(analytics?.totalSolved, 2);
});

test("executePlatformRefresh records failed state when all enabled providers fail", async () => {
  await prisma.profile.update({
    where: { id: testProfileId },
    data: {
      leetcodeUsername: "lc_alice",
      codeforcesUsername: "cf_bob",
    },
  });

  const execId = "exec-all-fail-1";
  await assert.rejects(
    () =>
      executePlatformRefresh(testUserId, execId, (_id, fn) => fn(), {
        fetchLeetCodeSubmissions: async () => {
          throw new Error("LeetCode timeout");
        },
        fetchCodeforcesSubmissions: async () => {
          throw new Error("Codeforces timeout");
        },
        fetchCodeforcesRatings: async () => [],
      }),
    /All enabled platforms failed/
  );

  const log = await prisma.refreshLog.findUnique({ where: { executionId: execId } });
  assert.equal(log?.status, "failed");
  assert.ok(log?.endedAt);
});
