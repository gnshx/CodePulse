import type { Difficulty, Platform } from "@prisma/client";
import { prisma } from "@/shared/db/client";
import {
  CACHE_KEYS,
  CACHE_TTL,
  invalidateVersionedCache,
  withCache,
} from "@/shared/cache/redis";
import type { AnalyticsSummary } from "@/shared/types";

export interface AnalyticsSubmissionRecord {
  problemId: string;
  status: string;
  platform?: Platform | null;
  platformUsername?: string | null;
  submittedAt: Date;
  problem: {
    platform: Platform;
    difficulty: Difficulty | null;
    topics: string[];
  };
}

export interface AnalyticsRatingRecord {
  platform: Platform;
  platformUsername?: string | null;
  rating: number;
  recordedAt: Date;
}

export interface AnalyticsDailyStatRecord {
  date: Date;
  solved: number;
}

export type LinkedHandles = Partial<Record<Platform, string | null | undefined>>;

function calcTopicScore(solved: number): number {
  if (solved === 0) return 0;
  if (solved >= 50) return 100;
  return Math.min(100, Math.round((Math.log(solved + 1) / Math.log(51)) * 100));
}

function utcDayNumber(date: Date): number {
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 86_400_000);
}

/**
 * Pure deterministic streak calculation over UTC dates with solved > 0.
 * Current streak remains active if solved today or yesterday.
 */
export function computeStreaks(
  dailyStats: AnalyticsDailyStatRecord[],
  now: Date = new Date()
): { currentStreak: number; longestStreak: number; lastActiveDate?: Date } {
  const activeDays = Array.from(
    new Set(
      dailyStats
        .filter((d) => d.solved > 0)
        .map((d) => utcDayNumber(new Date(d.date)))
    )
  ).sort((a, b) => b - a);

  if (activeDays.length === 0) {
    return { currentStreak: 0, longestStreak: 0, lastActiveDate: undefined };
  }

  let longestStreak = 1;
  let run = 1;
  for (let i = 1; i < activeDays.length; i++) {
    if (activeDays[i - 1] - activeDays[i] === 1) {
      run++;
      if (run > longestStreak) longestStreak = run;
    } else {
      run = 1;
    }
  }

  const todayDay = utcDayNumber(now);
  let currentStreak = 0;
  if (activeDays[0] === todayDay || activeDays[0] === todayDay - 1) {
    currentStreak = 1;
    for (let i = 1; i < activeDays.length; i++) {
      if (activeDays[i - 1] - activeDays[i] === 1) {
        currentStreak++;
      } else {
        break;
      }
    }
  }

  const lastActiveDate = new Date(activeDays[0] * 86_400_000);
  return { currentStreak, longestStreak, lastActiveDate };
}

function matchesLinkedHandle(
  recordUsername: string | null | undefined,
  linkedHandles: LinkedHandles | undefined,
  platform: Platform
): boolean {
  if (!linkedHandles) return true;
  const expected = linkedHandles[platform]?.trim().toLowerCase() ?? null;
  if (!recordUsername) {
    return expected !== null;
  }
  return expected !== null && recordUsername.trim().toLowerCase() === expected;
}

/**
 * Pure deterministic analytics aggregation over persisted submissions, ratings, and dailyStats.
 */
export function calculateAnalyticsSummary(input: {
  submissions: AnalyticsSubmissionRecord[];
  ratings: AnalyticsRatingRecord[];
  dailyStats: AnalyticsDailyStatRecord[];
  linkedHandles?: LinkedHandles;
  now?: Date;
}): AnalyticsSummary & { problemSolveRate: number } {
  const scopedSubmissions = input.submissions.filter((s) =>
    matchesLinkedHandle(s.platformUsername, input.linkedHandles, s.platform ?? s.problem.platform)
  );
  const scopedRatings = input.ratings
    .filter((r) => matchesLinkedHandle(r.platformUsername, input.linkedHandles, r.platform))
    .slice()
    .sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime());

  const accepted = scopedSubmissions.filter((s) => s.status === "Accepted");

  let easy = 0;
  let medium = 0;
  let hard = 0;
  const seenProblems = new Set<string>();
  const topicCounts: Record<string, number> = {};
  const platformStats: Record<string, { solved: number; rating?: number }> = {};

  for (const sub of accepted) {
    if (seenProblems.has(sub.problemId)) continue;
    seenProblems.add(sub.problemId);

    switch (sub.problem.difficulty) {
      case "EASY":
        easy++;
        break;
      case "MEDIUM":
        medium++;
        break;
      case "HARD":
        hard++;
        break;
    }

    for (const topic of new Set(sub.problem.topics)) {
      topicCounts[topic] = (topicCounts[topic] ?? 0) + 1;
    }

    const plat = sub.problem.platform;
    if (!platformStats[plat]) platformStats[plat] = { solved: 0 };
    platformStats[plat].solved++;
  }

  const topicMastery: Record<string, number> = {};
  for (const [topic, count] of Object.entries(topicCounts)) {
    topicMastery[topic] = calcTopicScore(count);
  }

  const topics = Object.entries(topicMastery);
  const weakTopics = topics.filter(([, s]) => s < 40).map(([t]) => t);
  const strongTopics = topics.filter(([, s]) => s >= 75).map(([t]) => t);

  const { currentStreak, longestStreak, lastActiveDate } = computeStreaks(
    input.dailyStats,
    input.now
  );

  // Submission acceptance rate = accepted submissions / total submissions
  const acceptanceRate =
    scopedSubmissions.length > 0 ? (accepted.length / scopedSubmissions.length) * 100 : 0;

  // Problem solve rate = unique solved problems / unique attempted problems
  const totalAttempted = new Set(scopedSubmissions.map((s) => s.problemId)).size;
  const problemSolveRate =
    totalAttempted > 0 ? (seenProblems.size / totalAttempted) * 100 : 0;

  for (const rating of scopedRatings) {
    if (!platformStats[rating.platform]) {
      platformStats[rating.platform] = { solved: 0 };
    }
    if (platformStats[rating.platform].rating === undefined) {
      platformStats[rating.platform].rating = rating.rating;
    }
  }

  return {
    totalSolved: seenProblems.size,
    easySolved: easy,
    mediumSolved: medium,
    hardSolved: hard,
    currentStreak,
    longestStreak,
    acceptanceRate: Math.round(acceptanceRate * 10) / 10,
    problemSolveRate: Math.round(problemSolveRate * 10) / 10,
    topicMastery,
    weakTopics,
    strongTopics,
    platformStats: platformStats as AnalyticsSummary["platformStats"],
    lastActiveDate,
  };
}

export async function computeAnalytics(userId: string): Promise<AnalyticsSummary | null> {
  const profile = await prisma.profile.findUnique({
    where: { userId },
    include: {
      submissions: { include: { problem: true } },
      ratings: { orderBy: { recordedAt: "desc" } },
    },
  });

  if (!profile) return null;

  const dailyStats = await prisma.dailyStats.findMany({
    where: { userId },
    orderBy: { date: "desc" },
  });

  const summary = calculateAnalyticsSummary({
    submissions: profile.submissions,
    ratings: profile.ratings,
    dailyStats,
    linkedHandles: {
      LEETCODE: profile.leetcodeUsername,
      CODEFORCES: profile.codeforcesUsername,
      GFG: profile.gfgUsername,
      CODECHEF: profile.codechefUsername,
      ATCODER: profile.atcoderUsername,
    },
  });

  // Persist to DB (Persisted Read Model)
  await prisma.analytics.upsert({
    where: { profileId: profile.id },
    update: {
      totalSolved: summary.totalSolved,
      easySolved: summary.easySolved,
      mediumSolved: summary.mediumSolved,
      hardSolved: summary.hardSolved,
      topicMastery: summary.topicMastery,
      platformStats: summary.platformStats,
      weakTopics: summary.weakTopics,
      strongTopics: summary.strongTopics,
      currentStreak: summary.currentStreak,
      longestStreak: summary.longestStreak,
      acceptanceRate: summary.acceptanceRate,
      lastActiveDate: summary.lastActiveDate,
      lastComputedAt: new Date(),
    },
    create: {
      profileId: profile.id,
      totalSolved: summary.totalSolved,
      easySolved: summary.easySolved,
      mediumSolved: summary.mediumSolved,
      hardSolved: summary.hardSolved,
      topicMastery: summary.topicMastery,
      platformStats: summary.platformStats,
      weakTopics: summary.weakTopics,
      strongTopics: summary.strongTopics,
      currentStreak: summary.currentStreak,
      longestStreak: summary.longestStreak,
      acceptanceRate: summary.acceptanceRate,
      lastActiveDate: summary.lastActiveDate,
    },
  });

  await invalidateVersionedCache(
    CACHE_KEYS.userAnalyticsVersion(userId),
    [CACHE_KEYS.userAnalytics(userId)]
  );

  return summary;
}

export async function getAnalytics(userId: string): Promise<AnalyticsSummary | null> {
  return withCache(
    CACHE_KEYS.userAnalytics(userId),
    CACHE_TTL.MEDIUM,
    async () => {
      const analytics = await prisma.analytics.findFirst({
        where: { profile: { userId } },
      });
      if (!analytics) return null;

      return {
        totalSolved: analytics.totalSolved,
        easySolved: analytics.easySolved,
        mediumSolved: analytics.mediumSolved,
        hardSolved: analytics.hardSolved,
        currentStreak: analytics.currentStreak,
        longestStreak: analytics.longestStreak,
        acceptanceRate: analytics.acceptanceRate,
        topicMastery: analytics.topicMastery as Record<string, number>,
        weakTopics: analytics.weakTopics,
        strongTopics: analytics.strongTopics,
        platformStats: analytics.platformStats as AnalyticsSummary["platformStats"],
        lastActiveDate: analytics.lastActiveDate ?? undefined,
      };
    },
    { versionKey: CACHE_KEYS.userAnalyticsVersion(userId) }
  );
}
