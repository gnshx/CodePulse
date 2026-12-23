import OpenAI from "openai";
import { withCache, CACHE_KEYS, CACHE_TTL } from "@/shared/cache/redis";
import type { AnalyticsSummary } from "@/shared/types";
import cfBankRaw from "./cf_problems_curated.json";

export interface VerifiedPracticeProblem {
  id: string;
  platform: "CODEFORCES" | "LEETCODE";
  topic: string;
  title: string;
  difficulty: string;
  url: string;
  pattern: string;
  pitfall: string;
}

export interface AICoachResponse {
  summary: string;
  weeklyPlan: string[];
  readinessLevel: string;
  topPriority: string;
  motivationalNote: string;
  verifiedProblems?: VerifiedPracticeProblem[];
  sourceModel?: string;
}

type CFBankEntry = { id: string; name: string; rating: number; solvedCount: number };
type CFBank = Record<string, Record<string, CFBankEntry[]>>;
const cfBank = cfBankRaw as CFBank;

const TOPIC_META: Record<string, { cfTag: string; pattern: string; pitfall: string; lc: Array<[string, string, string]> }> = {
  "Dynamic Programming": {
    cfTag: "dp",
    pattern: "1D/2D state transitions & knapsack",
    pitfall: "jumping into tabulation before defining dp[i] and base cases",
    lc: [
      ["Coin Change", "Medium", "https://leetcode.com/problems/coin-change/"],
      ["Longest Increasing Subsequence", "Medium", "https://leetcode.com/problems/longest-increasing-subsequence/"],
      ["House Robber", "Medium", "https://leetcode.com/problems/house-robber/"],
    ],
  },
  "Binary Search": {
    cfTag: "binary search",
    pattern: "binary search on answer & bounds",
    pitfall: "off-by-one loops from inconsistent [l, r] vs [l, r) invariants",
    lc: [
      ["Koko Eating Bananas", "Medium", "https://leetcode.com/problems/koko-eating-bananas/"],
      ["Search in Rotated Sorted Array", "Medium", "https://leetcode.com/problems/search-in-rotated-sorted-array/"],
    ],
  },
  Graphs: {
    cfTag: "graphs",
    pattern: "BFS/DFS traversal & topological sort",
    pitfall: "marking nodes visited on pop instead of push in BFS",
    lc: [
      ["Number of Islands", "Medium", "https://leetcode.com/problems/number-of-islands/"],
      ["Course Schedule", "Medium", "https://leetcode.com/problems/course-schedule/"],
    ],
  },
  Trees: {
    cfTag: "trees",
    pattern: "post-order DFS & range validation",
    pitfall: "confusing global answer updates with recursive return values",
    lc: [
      ["Validate Binary Search Tree", "Medium", "https://leetcode.com/problems/validate-binary-search-tree/"],
      ["Lowest Common Ancestor of a Binary Tree", "Medium", "https://leetcode.com/problems/lowest-common-ancestor-of-a-binary-tree/"],
    ],
  },
  Greedy: {
    cfTag: "greedy",
    pattern: "sort-by-endpoint & exchange argument",
    pitfall: "trusting an unproven local heuristic without counterexample checks",
    lc: [
      ["Non-overlapping Intervals", "Medium", "https://leetcode.com/problems/non-overlapping-intervals/"],
      ["Jump Game", "Medium", "https://leetcode.com/problems/jump-game/"],
    ],
  },
  "Two Pointers": {
    cfTag: "two pointers",
    pattern: "inward pointers & sorted shrinkage",
    pitfall: "losing pointer monotonicity or missing duplicate skips",
    lc: [
      ["Two Sum II", "Medium", "https://leetcode.com/problems/two-sum-ii-input-array-is-sorted/"],
      ["Container With Most Water", "Medium", "https://leetcode.com/problems/container-with-most-water/"],
    ],
  },
  "Segment Trees": {
    cfTag: "data structures",
    pattern: "point update / range query & lazy prop",
    pitfall: "wrong identity element or off-by-one 0-index vs 1-index mapping",
    lc: [
      ["Range Sum Query - Mutable", "Medium", "https://leetcode.com/problems/range-sum-query-mutable/"],
    ],
  },
  "Bit Manipulation": {
    cfTag: "bitmasks",
    pattern: "XOR cancellation & bit contribution",
    pitfall: "operator precedence bugs or 32-bit shift overflow (use 1LL << k)",
    lc: [
      ["Single Number III", "Medium", "https://leetcode.com/problems/single-number-iii/"],
      ["Counting Bits", "Easy", "https://leetcode.com/problems/counting-bits/"],
    ],
  },
  "Arrays & Hashing": {
    cfTag: "hashing",
    pattern: "prefix sums & frequency hashing",
    pitfall: "missing empty/duplicate edge cases or O(n^2) nested loops",
    lc: [
      ["Subarray Sum Equals K", "Medium", "https://leetcode.com/problems/subarray-sum-equals-k/"],
      ["Group Anagrams", "Medium", "https://leetcode.com/problems/group-anagrams/"],
    ],
  },
};

function findCFMeta(topic: string) {
  if (TOPIC_META[topic]) return TOPIC_META[topic];
  const lower = topic.toLowerCase();
  for (const [k, v] of Object.entries(TOPIC_META)) {
    if (lower.includes(k.toLowerCase()) || k.toLowerCase().includes(lower)) return v;
  }
  return {
    cfTag: lower in cfBank ? lower : "implementation",
    pattern: "core pattern decomposition",
    pitfall: "skipping edge-case tracing before submitting",
    lc: [["Two Sum", "Easy", "https://leetcode.com/problems/two-sum/"] as [string, string, string]],
  };
}

function cfProblemUrl(cfId: string): string {
  const m = cfId.match(/^(\d+)([A-Z]\d?)$/i);
  if (!m) return `https://codeforces.com/problemset`;
  return `https://codeforces.com/problemset/problem/${m[1]}/${m[2]}`;
}

export function buildVerifiedPracticePool(analytics: AnalyticsSummary): VerifiedPracticeProblem[] {
  const weak = analytics.weakTopics.length > 0 ? analytics.weakTopics.slice(0, 3) : ["Dynamic Programming", "Binary Search", "Graphs"];
  const rating = analytics.platformStats.CODEFORCES?.rating;
  const targetRating = rating
    ? Math.max(800, Math.min(2400, Math.round((rating + 100) / 100) * 100))
    : analytics.totalSolved < 50 ? 900 : analytics.totalSolved < 150 ? 1200 : 1500;

  const pool: VerifiedPracticeProblem[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < weak.length; i++) {
    const topic = weak[i];
    const meta = findCFMeta(topic);
    const byRating = cfBank[meta.cfTag];
    if (byRating) {
      const ratings = Object.keys(byRating).map(Number).sort((a, b) => Math.abs(a - (targetRating + i * 100)) - Math.abs(b - (targetRating + i * 100)));
      for (const r of ratings.slice(0, 2)) {
        const entry = byRating[String(r)]?.find((e) => !seen.has(e.id));
        if (entry) {
          seen.add(entry.id);
          pool.push({
            id: `CF ${entry.id}`,
            platform: "CODEFORCES",
            topic,
            title: entry.name,
            difficulty: String(entry.rating),
            url: cfProblemUrl(entry.id),
            pattern: meta.pattern,
            pitfall: meta.pitfall,
          });
          break;
        }
      }
    }
    const lc = meta.lc[0];
    if (lc && !seen.has(lc[0])) {
      seen.add(lc[0]);
      pool.push({
        id: `LC-${lc[0].toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        platform: "LEETCODE",
        topic,
        title: lc[0],
        difficulty: lc[1],
        url: lc[2],
        pattern: meta.pattern,
        pitfall: meta.pitfall,
      });
    }
  }
  return pool;
}

function personalizedFallback(
  analytics: AnalyticsSummary,
  userName?: string,
  verifiedProblems?: VerifiedPracticeProblem[]
): AICoachResponse {
  const focus = analytics.weakTopics[0] ?? "core problem-solving patterns";
  const nextFocus = analytics.weakTopics[1] ?? "implementation accuracy";
  const rating = analytics.platformStats.CODEFORCES?.rating;
  const volume = analytics.totalSolved;
  return {
    summary: `${userName ?? "Your"} profile shows ${volume} solved problems. Your next biggest opportunity is ${focus}; build consistency there before increasing difficulty.`,
    weeklyPlan: [
      `Days 1–2: solve 3 ${focus} problems and write down the pattern used.`,
      `Days 3–4: solve 3 ${nextFocus} problems one level above your comfort zone.`,
      "Days 5–7: review missed solutions, repeat one problem without help, then take a timed virtual contest.",
    ],
    readinessLevel: rating ? `Build from your current Codeforces rating of ${rating}` : `Build from ${volume} solved problems`,
    topPriority: `Turn ${focus} into a reliable pattern through deliberate practice.`,
    motivationalNote: "Small daily reviews compound into contest-level strength.",
    verifiedProblems: verifiedProblems ?? [],
    sourceModel: "fallback",
  };
}

function getAIClientConfig(): { baseURL?: string; apiKey: string; model: string; label: string } | null {
  const localBase = process.env.LOCAL_AI_BASE_URL?.trim();
  if (localBase) {
    return {
      baseURL: localBase,
      apiKey: process.env.LOCAL_AI_API_KEY?.trim() || "local-codepulse",
      model: process.env.LOCAL_AI_MODEL?.trim() || "codepulse-coach-qwen25-3b-v2",
      label: "Qwen2.5-3B v2 RAG (RTX 3060)",
    };
  }
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (openaiKey && !openaiKey.startsWith("sk-...")) {
    return {
      apiKey: openaiKey,
      model: "gpt-4o-mini",
      label: "gpt-4o-mini",
    };
  }
  return null;
}

export async function generateAICoachInsights(
  userId: string,
  analytics: AnalyticsSummary,
  userName?: string
): Promise<AICoachResponse> {
  const verifiedProblems = buildVerifiedPracticePool(analytics);
  const fallbackResponse = personalizedFallback(analytics, userName, verifiedProblems);
  const cfg = getAIClientConfig();

  if (!cfg) {
    return fallbackResponse;
  }

  return withCache(
    CACHE_KEYS.aiCoach(userId),
    CACHE_TTL.DAY,
    async () => {
      try {
        const client = new OpenAI({
          apiKey: cfg.apiKey,
          ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}),
        });

        const verifiedLines = verifiedProblems
          .map((p) => `  - ${p.topic}: ${p.id} '${p.title}' (${p.difficulty})`)
          .join("\n");

        const prompt = `
You are an expert competitive programming coach. Analyze this user's coding statistics and provide personalized, actionable advice.
Cite ONLY problems from the Verified Practice Pool below — never invent problem IDs or titles.

User: ${userName ?? "Coder"}

Statistics:
- Total Problems Solved: ${analytics.totalSolved}
- Easy: ${analytics.easySolved} | Medium: ${analytics.mediumSolved} | Hard: ${analytics.hardSolved}
- Current Streak: ${analytics.currentStreak} days
- Acceptance Rate: ${analytics.acceptanceRate}%

Topic Mastery (0-100 score):
${Object.entries(analytics.topicMastery)
  .sort(([, a], [, b]) => b - a)
  .slice(0, 10)
  .map(([topic, score]) => `  - ${topic}: ${score}%`)
  .join("\n")}

Weak Topics: ${analytics.weakTopics.slice(0, 5).join(", ")}
Strong Topics: ${analytics.strongTopics.slice(0, 5).join(", ")}

Codeforces Rating: ${analytics.platformStats.CODEFORCES?.rating ?? "Not connected"}

Verified Practice Pool:
${verifiedLines}

Respond with a JSON object with these exact keys:
{
  "summary": "2-3 sentence overall assessment",
  "weeklyPlan": ["Day 1-2: ...", "Day 3-4: ...", "Day 5-7: ..."],
  "readinessLevel": "concise tier matching the user's exact rating/stats",
  "topPriority": "The single most impactful thing to work on",
  "motivationalNote": "A short, personalized motivational message"
}
`;

        const completion = await client.chat.completions.create({
          model: cfg.model,
          messages: [{ role: "user", content: prompt }],
          max_tokens: 600,
          temperature: 0.0,
        });

        const raw = completion.choices[0]?.message?.content ?? "{}";
        const parsed = JSON.parse(raw) as AICoachResponse;
        return {
          ...parsed,
          verifiedProblems,
          sourceModel: cfg.label,
        };
      } catch {
        return fallbackResponse;
      }
    }
  );
}
