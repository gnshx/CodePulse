/* LeetCode's public GraphQL schema is not published; keep its response boundary isolated here. */
/* eslint-disable @typescript-eslint/no-explicit-any */
import axios from "axios";
import { CACHE_KEYS, CACHE_TTL, withCache } from "@/shared/cache/redis";
import type { PlatformProfile, SubmissionData } from "@/shared/types";
import { isValidSubmissionDate, type NormalizedSubmissionInput } from "@/modules/sync/ingestion";

const LEETCODE_GRAPHQL = "https://leetcode.com/graphql";

const PROFILE_QUERY = `
  query userProfile($username: String!) {
    matchedUser(username: $username) {
      username
      profile {
        realName
        userAvatar
        ranking
      }
      submitStats {
        acSubmissionNum {
          difficulty
          count
        }
      }
    }
  }
`;

const SUBMISSIONS_QUERY = `
  query recentSubmissions($username: String!, $limit: Int!) {
    recentAcSubmissionList(username: $username, limit: $limit) {
      id
      title
      titleSlug
      timestamp
      lang
    }
  }
`;

const TOPIC_TAGS_QUERY = `
  query userSolvedProblems($username: String!) {
    matchedUser(username: $username) {
      tagProblemCounts {
        advanced { tagName problemsSolved }
        intermediate { tagName problemsSolved }
        fundamental { tagName problemsSolved }
      }
    }
  }
`;

async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await axios.post(
    LEETCODE_GRAPHQL,
    { query, variables },
    {
      headers: {
        "Content-Type": "application/json",
        "Referer": "https://leetcode.com",
      },
      timeout: 10000,
    }
  );
  return res.data.data as T;
}

export async function fetchLeetCodeProfile(username: string): Promise<PlatformProfile | null> {
  return withCache(
    CACHE_KEYS.leetcodeProfile(username),
    CACHE_TTL.MEDIUM,
    async () => {
      try {
        const data = await graphql<any>(PROFILE_QUERY, { username });
        const user = data?.matchedUser;
        if (!user) return null;

        const acStats = user.submitStats?.acSubmissionNum ?? [];
        const totalSolved = acStats.find((s: any) => s.difficulty === "All")?.count ?? 0;

        return {
          platform: "LEETCODE",
          username,
          totalSolved,
          rank: user.profile?.ranking ? `#${user.profile.ranking}` : undefined,
          avatarUrl: user.profile?.userAvatar,
          profileUrl: `https://leetcode.com/${username}`,
        } satisfies PlatformProfile;
      } catch {
        return null;
      }
    }
  );
}

export async function fetchLeetCodeTopics(username: string): Promise<Record<string, number>> {
  return withCache(
    `lc:topics:${username}`,
    CACHE_TTL.LONG,
    async () => {
      try {
        const data = await graphql<any>(TOPIC_TAGS_QUERY, { username });
        const tags = data?.matchedUser?.tagProblemCounts;
        if (!tags) return {};

        const result: Record<string, number> = {};
        const allTags = [
          ...(tags.advanced ?? []),
          ...(tags.intermediate ?? []),
          ...(tags.fundamental ?? []),
        ];

        for (const tag of allTags) {
          result[tag.tagName] = (result[tag.tagName] ?? 0) + tag.problemsSolved;
        }
        return result;
      } catch {
        return {};
      }
    }
  );
}

export async function fetchLeetCodeSubmissions(
  username: string,
  limit = 100
): Promise<SubmissionData[]> {
  try {
    const normalized = await fetchLeetCodeSubmissionsForIngestion(username, limit);
    return normalized.map((s) => ({
      platformId: s.externalSubmissionId,
      platform: "LEETCODE" as const,
      status: s.status,
      language: s.language,
      submittedAt: s.submittedAt,
    }));
  } catch {
    return [];
  }
}

/**
 * Fetches recent accepted submissions from LeetCode's public GraphQL endpoint for persistence.
 *
 * API limitation: `recentAcSubmissionList` only returns a limited recent window of
 * *accepted* submissions (typically up to ~20 items) and omits failed attempts,
 * problem difficulty, and per-problem topic tags. We never fabricate missing metadata.
 * Throws on upstream errors so Inngest retries can handle transient failures.
 */
export async function fetchLeetCodeSubmissionsForIngestion(
  username: string,
  limit = 100
): Promise<NormalizedSubmissionInput[]> {
  const data = await graphql<any>(SUBMISSIONS_QUERY, { username, limit });
  if (!data || !Array.isArray(data.recentAcSubmissionList)) {
    throw new Error(`Invalid LeetCode submissions payload for ${username}`);
  }

  const results: NormalizedSubmissionInput[] = [];
  for (const s of data.recentAcSubmissionList) {
    const extId = s?.id !== undefined && s?.id !== null ? String(s.id).trim() : "";
    const slug = typeof s?.titleSlug === "string" ? s.titleSlug.trim() : "";
    const title = typeof s?.title === "string" ? s.title.trim() : "";
    const tsSeconds = Number(s?.timestamp);
    const submittedAt = new Date(tsSeconds * 1000);

    if (!extId || !slug || !title || !Number.isFinite(tsSeconds) || !isValidSubmissionDate(submittedAt)) {
      continue;
    }

    results.push({
      externalSubmissionId: extId,
      platform: "LEETCODE",
      platformUsername: username.trim().toLowerCase(),
      status: "Accepted",
      language: typeof s?.lang === "string" ? s.lang : undefined,
      submittedAt,
      problem: {
        platformId: slug,
        platform: "LEETCODE",
        title,
        slug,
        topics: [],
        url: `https://leetcode.com/problems/${slug}/`,
      },
    });
  }

  return results;
}
