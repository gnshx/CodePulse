import type { Difficulty, Platform, PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "@/shared/db/client";

export interface NormalizedProblemInput {
  platformId: string;
  platform: Platform;
  title: string;
  slug: string;
  difficulty?: Difficulty;
  topics: string[];
  url: string;
}

export interface NormalizedSubmissionInput {
  externalSubmissionId: string;
  platform: Platform;
  platformUsername: string;
  status: string;
  language?: string;
  runtime?: number;
  memory?: number;
  submittedAt: Date;
  problem: NormalizedProblemInput;
}

export interface NormalizedRatingInput {
  platform: Platform;
  platformUsername: string;
  contestId: string;
  contestName?: string;
  rating: number;
  rank?: number;
  recordedAt: Date;
}

const MIN_VALID_TIMESTAMP_MS = Date.UTC(2000, 0, 1);

export function isValidSubmissionDate(date: Date, nowMs = Date.now()): boolean {
  const ms = date.getTime();
  // Allow a small 1-day clock-skew buffer into the future
  return Number.isFinite(ms) && ms >= MIN_VALID_TIMESTAMP_MS && ms <= nowMs + 86_400_000;
}

export function normalizeHandle(handle?: string | null): string | null {
  const trimmed = handle?.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function toUtcDateOnly(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/**
 * Persists normalized problems and submissions idempotently inside a transaction.
 * Uses composite uniqueness on Problem(platformId, platform) and
 * Submission(profileId, platform, externalSubmissionId).
 */
export async function persistPlatformSubmissions(
  profileId: string,
  userId: string,
  submissions: NormalizedSubmissionInput[],
  db: PrismaClient = defaultPrisma
): Promise<{ processed: number; accepted: number }> {
  if (submissions.length === 0) {
    return { processed: 0, accepted: 0 };
  }

  // Deduplicate incoming batch by (platform, externalSubmissionId) before DB writes
  const dedupedMap = new Map<string, NormalizedSubmissionInput>();
  for (const sub of submissions) {
    if (!sub.externalSubmissionId?.trim() || !sub.problem.platformId?.trim()) {
      continue;
    }
    if (!isValidSubmissionDate(sub.submittedAt)) {
      continue;
    }
    const key = `${sub.platform}:${sub.externalSubmissionId}`;
    if (!dedupedMap.has(key)) {
      dedupedMap.set(key, sub);
    }
  }

  const validSubmissions = Array.from(dedupedMap.values());
  if (validSubmissions.length === 0) {
    return { processed: 0, accepted: 0 };
  }

  // Deduplicate problems in this batch so each unique problem is upserted once
  const uniqueProblems = new Map<string, NormalizedProblemInput>();
  for (const sub of validSubmissions) {
    const pKey = `${sub.problem.platform}:${sub.problem.platformId}`;
    const existing = uniqueProblems.get(pKey);
    if (!existing) {
      uniqueProblems.set(pKey, {
        ...sub.problem,
        topics: Array.from(new Set(sub.problem.topics.filter(Boolean))),
      });
    } else if (existing.topics.length === 0 && sub.problem.topics.length > 0) {
      existing.topics = Array.from(new Set(sub.problem.topics.filter(Boolean)));
    }
  }

  const platform = validSubmissions[0].problem.platform;
  const problemInputs = Array.from(uniqueProblems.values());

  await db.$transaction(
    async (tx) => {
      // 1. Bulk-insert new problems in a single round-trip (idempotent via unique constraint)
      await tx.problem.createMany({
        data: problemInputs.map((p) => ({
          platformId: p.platformId,
          platform: p.platform,
          title: p.title,
          slug: p.slug,
          difficulty: p.difficulty,
          topics: p.topics,
          url: p.url,
        })),
        skipDuplicates: true,
      });

      // 2. Fetch all problem IDs for this batch in a single query
      const existingProblems = await tx.problem.findMany({
        where: {
          platform,
          platformId: { in: problemInputs.map((p) => p.platformId) },
        },
        select: { id: true, platformId: true, platform: true },
      });

      const problemIdByKey = new Map<string, string>();
      for (const p of existingProblems) {
        problemIdByKey.set(`${p.platform}:${p.platformId}`, p.id);
      }

      // 3. Bulk-insert submissions idempotently via (profileId, platform, externalSubmissionId)
      const submissionRows = validSubmissions
        .map((sub) => {
          const problemId = problemIdByKey.get(`${sub.problem.platform}:${sub.problem.platformId}`);
          if (!problemId) return null;
          return {
            profileId,
            problemId,
            platform: sub.platform,
            platformUsername: normalizeHandle(sub.platformUsername),
            externalSubmissionId: sub.externalSubmissionId,
            status: sub.status,
            language: sub.language ?? null,
            runtime: sub.runtime ?? null,
            memory: sub.memory ?? null,
            submittedAt: sub.submittedAt,
          };
        })
        .filter((row): row is NonNullable<typeof row> => row !== null);

      if (submissionRows.length > 0) {
        await tx.submission.createMany({
          data: submissionRows,
          skipDuplicates: true,
        });
      }
    },
    { timeout: 30_000 }
  );

  await rebuildDailyStatsForUser(profileId, userId, db);

  const accepted = validSubmissions.filter((s) => s.status === "Accepted").length;
  return { processed: validSubmissions.length, accepted };
}

/**
 * Rebuilds DailyStats from persisted Accepted submissions scoped to the profile's
 * currently linked platform handles so repeated/concurrent syncs stay consistent.
 */
export async function rebuildDailyStatsForUser(
  profileId: string,
  userId: string,
  db: PrismaClient = defaultPrisma
): Promise<void> {
  const profile = await db.profile.findUnique({
    where: { id: profileId },
    select: {
      leetcodeUsername: true,
      codeforcesUsername: true,
      gfgUsername: true,
      codechefUsername: true,
      atcoderUsername: true,
    },
  });

  if (!profile) return;

  const activeHandles: Partial<Record<Platform, string | null>> = {
    LEETCODE: normalizeHandle(profile.leetcodeUsername),
    CODEFORCES: normalizeHandle(profile.codeforcesUsername),
    GFG: normalizeHandle(profile.gfgUsername),
    CODECHEF: normalizeHandle(profile.codechefUsername),
    ATCODER: normalizeHandle(profile.atcoderUsername),
  };

  const acceptedSubs = await db.submission.findMany({
    where: { profileId, status: "Accepted" },
    select: {
      problemId: true,
      platform: true,
      platformUsername: true,
      submittedAt: true,
      problem: { select: { platform: true } },
    },
    orderBy: { submittedAt: "asc" },
  });

  // Count unique solved problems per UTC date, scoped to currently linked handles
  const solvedProblemsByDay = new Map<number, Set<string>>();

  for (const sub of acceptedSubs) {
    const plat = sub.platform ?? sub.problem.platform;
    const expectedHandle = activeHandles[plat];
    if (sub.platformUsername && expectedHandle && sub.platformUsername.toLowerCase() !== expectedHandle) {
      continue;
    }
    if (sub.platformUsername && !expectedHandle) {
      continue;
    }

    const dayMs = toUtcDateOnly(sub.submittedAt).getTime();
    let set = solvedProblemsByDay.get(dayMs);
    if (!set) {
      set = new Set<string>();
      solvedProblemsByDay.set(dayMs, set);
    }
    set.add(sub.problemId);
  }

  await db.$transaction(async (tx) => {
    await tx.dailyStats.deleteMany({ where: { userId } });
    if (solvedProblemsByDay.size > 0) {
      await tx.dailyStats.createMany({
        data: Array.from(solvedProblemsByDay.entries()).map(([dayMs, problems]) => ({
          userId,
          date: new Date(dayMs),
          solved: problems.size,
        })),
        skipDuplicates: true,
      });
    }
  });
}

/**
 * Persists contest ratings idempotently using (profileId, platform, contestId).
 */
export async function persistPlatformRatings(
  profileId: string,
  ratings: NormalizedRatingInput[],
  db: PrismaClient = defaultPrisma
): Promise<number> {
  if (ratings.length === 0) return 0;

  const validRatings = ratings
    .filter((r) => r.contestId?.trim() && isValidSubmissionDate(r.recordedAt) && Number.isFinite(r.rating))
    .map((r) => ({
      profileId,
      platform: r.platform,
      platformUsername: normalizeHandle(r.platformUsername),
      contestId: r.contestId,
      contestName: r.contestName ?? null,
      rating: Math.round(r.rating),
      rank: r.rank ?? null,
      recordedAt: r.recordedAt,
    }));

  if (validRatings.length === 0) return 0;

  const result = await db.rating.createMany({
    data: validRatings,
    skipDuplicates: true,
  });

  return result.count;
}
