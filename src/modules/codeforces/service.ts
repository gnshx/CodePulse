/* Codeforces returns unversioned JSON payloads; keep its response boundary isolated here. */
/* eslint-disable @typescript-eslint/no-explicit-any */
import axios from "axios";
import { CACHE_KEYS, CACHE_TTL, withCache } from "@/shared/cache/redis";
import type { PlatformProfile, SubmissionData } from "@/shared/types";
import { countSolvedTopics, uniqueAcceptedProblems } from "./topics";
import {
  isValidSubmissionDate,
  type NormalizedRatingInput,
  type NormalizedSubmissionInput,
} from "@/modules/sync/ingestion";

// ─── Deep Codeforces Analytics Type ───────────────────────────────────────────

export type CFAnalytics = {
  /** unique problems solved (deduplicated) */
  solvedCount: number;
  /** how many unique problems solved at each rating bucket (e.g. 800→12, 1000→34) */
  ratingDistribution: Record<number, number>;
  /** avg CF rating of accepted problems per topic */
  topicAvgRating: Record<string, number>;
  /** max CF rating of accepted problems per topic */
  topicMaxRating: Record<string, number>;
  /** raw topic → solved count (same as old fetchCodeforcesTopics) */
  topicCounts: Record<string, number>;
  /** highest rating problem solved */
  maxSolvedRating: number;
  /** 75th percentile rating (comfort zone upper edge) */
  p75Rating: number;
  /** recommended min rating for next practice */
  nextPracticeMin: number;
  /** recommended max rating for next practice */
  nextPracticeMax: number;
};

const CF_BASE = "https://codeforces.com/api";

export async function fetchCodeforcesProfile(username: string): Promise<PlatformProfile | null> {
  return withCache(
    CACHE_KEYS.codeforcesProfile(username),
    CACHE_TTL.MEDIUM,
    async () => {
      try {
        const infoRes = await axios.get(`${CF_BASE}/user.info?handles=${encodeURIComponent(username)}`, { timeout: 10000 });

        const user = infoRes.data?.result?.[0];
        if (!user) return null;

        return {
          platform: "CODEFORCES",
          username,
          totalSolved: 0, // Calculated separately from submissions
          rating: user.rating,
          rank: user.rank,
          avatarUrl: user.titlePhoto,
          profileUrl: `https://codeforces.com/profile/${encodeURIComponent(username)}`,
        } satisfies PlatformProfile;
      } catch {
        return null;
      }
    }
  );
}

export async function fetchCodeforcesSubmissionsForIngestion(
  username: string,
  count = 500
): Promise<NormalizedSubmissionInput[]> {
  const res = await axios.get(
    `${CF_BASE}/user.status?handle=${encodeURIComponent(username)}&count=${count}`,
    { timeout: 15000 }
  );

  if (res.data?.status !== "OK" || !Array.isArray(res.data?.result)) {
    throw new Error(`Invalid Codeforces user.status payload for ${username}`);
  }

  const normalizedHandle = username.trim().toLowerCase();
  const results: NormalizedSubmissionInput[] = [];

  for (const s of res.data.result) {
    const extId = s?.id !== undefined && s?.id !== null ? String(s.id).trim() : "";
    const prob = s?.problem;
    const index = typeof prob?.index === "string" ? prob.index.trim() : "";
    const name = typeof prob?.name === "string" ? prob.name.trim() : "";
    const contestId = typeof prob?.contestId === "number" ? prob.contestId : undefined;
    const problemsetName = typeof prob?.problemsetName === "string" ? prob.problemsetName.trim() : "";
    const problemPlatformId = contestId !== undefined && index
      ? `${contestId}${index}`
      : problemsetName && index
        ? `${problemsetName}:${index}`
        : "";

    const tsSeconds = Number(s?.creationTimeSeconds);
    const submittedAt = new Date(tsSeconds * 1000);

    if (!extId || !problemPlatformId || !name || !Number.isFinite(tsSeconds) || !isValidSubmissionDate(submittedAt)) {
      continue;
    }

    const topics = Array.isArray(prob?.tags)
      ? prob.tags.filter((t: unknown): t is string => typeof t === "string" && t.trim().length > 0)
      : [];

    const url = contestId !== undefined
      ? `https://codeforces.com/contest/${contestId}/problem/${encodeURIComponent(index)}`
      : `https://codeforces.com/problemsets/acmsguru/problem/99999/${encodeURIComponent(index)}`;

    results.push({
      externalSubmissionId: extId,
      platform: "CODEFORCES",
      platformUsername: normalizedHandle,
      status: s.verdict === "OK" ? "Accepted" : String(s.verdict || "Unknown"),
      language: typeof s.programmingLanguage === "string" ? s.programmingLanguage : undefined,
      runtime: typeof s.timeConsumedMillis === "number" ? s.timeConsumedMillis : undefined,
      memory: typeof s.memoryConsumedBytes === "number" ? Math.round(s.memoryConsumedBytes / 1024) : undefined,
      submittedAt,
      problem: {
        platformId: problemPlatformId,
        platform: "CODEFORCES",
        title: name,
        slug: problemPlatformId.toLowerCase(),
        topics,
        url,
      },
    });
  }

  return results;
}

export async function fetchCodeforcesRatingHistoryForIngestion(
  username: string
): Promise<NormalizedRatingInput[]> {
  const res = await axios.get(
    `${CF_BASE}/user.rating?handle=${encodeURIComponent(username)}`,
    { timeout: 10000 }
  );

  if (res.data?.status !== "OK" || !Array.isArray(res.data?.result)) {
    throw new Error(`Invalid Codeforces user.rating payload for ${username}`);
  }

  const normalizedHandle = username.trim().toLowerCase();
  const results: NormalizedRatingInput[] = [];

  for (const r of res.data.result) {
    const contestId = r?.contestId !== undefined && r?.contestId !== null ? String(r.contestId).trim() : "";
    const rating = Number(r?.newRating);
    const tsSeconds = Number(r?.ratingUpdateTimeSeconds);
    const recordedAt = new Date(tsSeconds * 1000);

    if (!contestId || !Number.isFinite(rating) || !Number.isFinite(tsSeconds) || !isValidSubmissionDate(recordedAt)) {
      continue;
    }

    results.push({
      platform: "CODEFORCES",
      platformUsername: normalizedHandle,
      contestId,
      contestName: typeof r?.contestName === "string" ? r.contestName : undefined,
      rating,
      rank: typeof r?.rank === "number" ? r.rank : undefined,
      recordedAt,
    });
  }

  return results;
}

export async function fetchCodeforcesSubmissions(
  username: string,
  count = 500
): Promise<SubmissionData[]> {
  return withCache(
    `cf:submissions:${username}`,
    CACHE_TTL.SHORT,
    async () => {
      try {
        const res = await axios.get(
          `${CF_BASE}/user.status?handle=${encodeURIComponent(username)}&count=${count}`,
          { timeout: 15000 }
        );
        const submissions = res.data?.result ?? [];

        return submissions.map((s: any) => ({
          platformId: String(s.id),
          platform: "CODEFORCES" as const,
          status: s.verdict === "OK" ? "Accepted" : s.verdict,
          language: s.programmingLanguage,
          submittedAt: new Date(s.creationTimeSeconds * 1000),
        }));
      } catch {
        return [];
      }
    }
  );
}

export async function fetchCodeforcesTopics(username: string): Promise<Record<string, number>> {
  return withCache(
    `cf:topics:${username}`,
    CACHE_TTL.LONG,
    async () => {
      try {
        const res = await axios.get(
          `${CF_BASE}/user.status?handle=${encodeURIComponent(username)}&count=1000`,
          { timeout: 15000 }
        );
        const submissions: any[] = res.data?.result ?? [];

        return countSolvedTopics(submissions);
      } catch {
        return {};
      }
    }
  );
}

export async function fetchCodeforcesRatingHistory(username: string) {
  return withCache(
    `cf:rating:${username}`,
    CACHE_TTL.LONG,
    async () => {
      try {
        const res = await axios.get(
          `${CF_BASE}/user.rating?handle=${encodeURIComponent(username)}`,
          { timeout: 10000 }
        );
        return (res.data?.result ?? []).map((r: any) => ({
          contestName: r.contestName,
          contestId: String(r.contestId),
          rating: r.newRating,
          rank: r.rank,
          recordedAt: new Date(r.ratingUpdateTimeSeconds * 1000),
        }));
      } catch {
        return [];
      }
    }
  );
}

// ─── Deep Analytics (rating distribution + per-topic avg rating + next-practice) ───

const CF_ANALYTICS_EMPTY: CFAnalytics = {
  solvedCount: 0,
  ratingDistribution: {},
  topicAvgRating: {},
  topicMaxRating: {},
  topicCounts: {},
  maxSolvedRating: 0,
  p75Rating: 0,
  nextPracticeMin: 0,
  nextPracticeMax: 0,
};

export async function fetchCodeforcesAnalytics(username: string): Promise<CFAnalytics> {
  return withCache(
    `cf:deep:${username}`,
    CACHE_TTL.LONG,
    async () => {
      try {
        const res = await axios.get(
          `${CF_BASE}/user.status?handle=${encodeURIComponent(username)}&count=2000`,
          { timeout: 20000 }
        );
        const submissions: any[] = res.data?.result ?? [];

        // Deduplicate: one accepted entry per unique problem
        const accepted = uniqueAcceptedProblems(submissions);

        const ratingDistribution: Record<number, number> = {};
        const topicRatingSums: Record<string, number> = {};
        const topicRatingCounts: Record<string, number> = {};
        const topicMaxRating: Record<string, number> = {};
        const topicCounts: Record<string, number> = {};
        const allRatings: number[] = [];

        for (const sub of accepted) {
          const rating: number | undefined = sub.problem?.rating;
          const tags: string[] = sub.problem?.tags ?? [];

          // Rating bucket (round down to nearest 100)
          if (rating && rating > 0) {
            const bucket = Math.floor(rating / 100) * 100;
            ratingDistribution[bucket] = (ratingDistribution[bucket] ?? 0) + 1;
            allRatings.push(rating);
          }

          for (const tag of tags) {
            topicCounts[tag] = (topicCounts[tag] ?? 0) + 1;
            if (rating && rating > 0) {
              topicRatingSums[tag] = (topicRatingSums[tag] ?? 0) + rating;
              topicRatingCounts[tag] = (topicRatingCounts[tag] ?? 0) + 1;
              topicMaxRating[tag] = Math.max(topicMaxRating[tag] ?? 0, rating);
            }
          }
        }

        // Per-topic average rating
        const topicAvgRating: Record<string, number> = {};
        for (const tag of Object.keys(topicRatingSums)) {
          topicAvgRating[tag] = Math.round(topicRatingSums[tag] / topicRatingCounts[tag]);
        }

        // Sort ratings for percentile
        allRatings.sort((a, b) => a - b);
        const solvedCount = accepted.length;
        const maxSolvedRating = allRatings[allRatings.length - 1] ?? 0;
        const p75idx = Math.max(0, Math.floor(allRatings.length * 0.75) - 1);
        const p75Rating = allRatings[p75idx] ?? 0;

        // "Next practice" = highest bucket with >=3 solves + 100–300 above
        const sortedBuckets = Object.entries(ratingDistribution)
          .map(([r, c]) => [Number(r), c] as [number, number])
          .sort(([a], [b]) => a - b);

        let maxComfortableBucket = 800;
        for (const [bucket, count] of sortedBuckets) {
          if (count >= 3) maxComfortableBucket = bucket;
        }
        const nextPracticeMin = maxComfortableBucket + 100;
        const nextPracticeMax = maxComfortableBucket + 300;

        return {
          solvedCount,
          ratingDistribution,
          topicAvgRating,
          topicMaxRating,
          topicCounts,
          maxSolvedRating,
          p75Rating,
          nextPracticeMin,
          nextPracticeMax,
        } satisfies CFAnalytics;
      } catch {
        return CF_ANALYTICS_EMPTY;
      }
    }
  );
}
