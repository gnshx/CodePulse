import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { inngest } from "@/lib/inngest";
import { prisma } from "@/shared/db/client";
import { fetchLeetCodeSubmissionsForIngestion } from "@/modules/leetcode/service";
import {
  fetchCodeforcesRatingHistoryForIngestion,
  fetchCodeforcesSubmissionsForIngestion,
} from "@/modules/codeforces/service";
import {
  persistPlatformRatings,
  persistPlatformSubmissions,
} from "@/modules/sync/ingestion";
import { computeAnalytics } from "@/modules/analytics/service";

type PlatformOutcome = {
  status: "success" | "failed" | "skipped";
  processed?: number;
  accepted?: number;
  ratingsPersisted?: number;
  error?: string;
};

export type RefreshExecutionResult = {
  executionId: string;
  status: "success" | "partial" | "failed";
  platformResults: {
    LEETCODE: PlatformOutcome;
    CODEFORCES: PlatformOutcome;
  };
};

export type RefreshProviders = {
  fetchLeetCodeSubmissions?: typeof fetchLeetCodeSubmissionsForIngestion;
  fetchCodeforcesSubmissions?: typeof fetchCodeforcesSubmissionsForIngestion;
  fetchCodeforcesRatings?: typeof fetchCodeforcesRatingHistoryForIngestion;
};

export async function executePlatformRefresh(
  userId: string,
  executionId: string,
  runStep: <T>(id: string, fn: () => Promise<T>) => Promise<T> = (_id, fn) => fn(),
  providers: RefreshProviders = {}
): Promise<RefreshExecutionResult> {
  const getLcSubs = providers.fetchLeetCodeSubmissions ?? fetchLeetCodeSubmissionsForIngestion;
  const getCfSubs = providers.fetchCodeforcesSubmissions ?? fetchCodeforcesSubmissionsForIngestion;
  const getCfRatings = providers.fetchCodeforcesRatings ?? fetchCodeforcesRatingHistoryForIngestion;
  // Ensure a RefreshLog row exists for this executionId (e.g. cron-dispatched runs)
  await runStep("ensure-refresh-log", async () => {
    await prisma.refreshLog.upsert({
      where: { executionId },
      update: {},
      create: {
        executionId,
        userId,
        platform: "LEETCODE",
        status: "pending",
        startedAt: new Date(),
      },
    });
  });

  const profile = await runStep("fetch-profile", async () => {
    return prisma.profile.findUnique({ where: { userId } });
  });

  if (!profile) {
    await prisma.refreshLog.update({
      where: { executionId },
      data: {
        status: "failed",
        message: `Profile not found for user ${userId}`,
        endedAt: new Date(),
      },
    });
    throw new Error(`Profile not found for user ${userId}`);
  }

  const platformResults: RefreshExecutionResult["platformResults"] = {
    LEETCODE: { status: "skipped" },
    CODEFORCES: { status: "skipped" },
  };

  const tasks: Array<Promise<void>> = [];

  if (profile.leetcodeUsername) {
    const lcHandle = profile.leetcodeUsername;
    tasks.push(
      runStep("ingest-leetcode", async () => {
        const submissions = await getLcSubs(lcHandle);
        return persistPlatformSubmissions(profile.id, userId, submissions);
      })
        .then((res) => {
          platformResults.LEETCODE = {
            status: "success",
            processed: res.processed,
            accepted: res.accepted,
          };
        })
        .catch((err: unknown) => {
          platformResults.LEETCODE = {
            status: "failed",
            error: err instanceof Error ? err.message : "LeetCode sync failed",
          };
        })
    );
  }

  if (profile.codeforcesUsername) {
    const cfHandle = profile.codeforcesUsername;
    tasks.push(
      runStep("ingest-codeforces", async () => {
        const [submissions, ratings] = await Promise.all([
          getCfSubs(cfHandle),
          getCfRatings(cfHandle),
        ]);
        const subRes = await persistPlatformSubmissions(profile.id, userId, submissions);
        const ratingsPersisted = await persistPlatformRatings(profile.id, ratings);
        return { ...subRes, ratingsPersisted };
      })
        .then((res) => {
          platformResults.CODEFORCES = {
            status: "success",
            processed: res.processed,
            accepted: res.accepted,
            ratingsPersisted: res.ratingsPersisted,
          };
        })
        .catch((err: unknown) => {
          platformResults.CODEFORCES = {
            status: "failed",
            error: err instanceof Error ? err.message : "Codeforces sync failed",
          };
        })
    );
  }

  await Promise.allSettled(tasks);

  const activeOutcomes = Object.values(platformResults).filter((r) => r.status !== "skipped");
  const successCount = activeOutcomes.filter((r) => r.status === "success").length;
  const failedCount = activeOutcomes.filter((r) => r.status === "failed").length;

  let finalStatus: RefreshExecutionResult["status"] = "success";
  if (activeOutcomes.length > 0) {
    if (failedCount === activeOutcomes.length) {
      finalStatus = "failed";
    } else if (failedCount > 0 && successCount > 0) {
      finalStatus = "partial";
    }
  }

  // Recompute analytics if at least one platform succeeded (or none configured)
  if (successCount > 0 || activeOutcomes.length === 0) {
    await runStep("compute-analytics", async () => {
      await computeAnalytics(userId);
    });
  }

  const summaryMessage =
    finalStatus === "success"
      ? "All enabled platforms synchronized"
      : finalStatus === "partial"
        ? "Partial sync: one or more platforms failed; existing data preserved"
        : "All enabled platforms failed to synchronize";

  await runStep("log-completion", async () => {
    await prisma.refreshLog.update({
      where: { executionId },
      data: {
        status: finalStatus,
        message: summaryMessage,
        platformResults: platformResults as unknown as Prisma.InputJsonValue,
        endedAt: new Date(),
      },
    });
  });

  if (finalStatus === "failed") {
    throw new Error(summaryMessage);
  }

  return { executionId, status: finalStatus, platformResults };
}

// ─────────────────────────────────────────────
// Refresh All Platforms for a User
// ─────────────────────────────────────────────
export const refreshAllPlatforms = inngest.createFunction(
  {
    id: "refresh-all-platforms",
    name: "Refresh All Platform Data",
    concurrency: [
      { limit: 5 },
      { limit: 1, key: "event.data.userId" },
    ],
    retries: 2,
    triggers: [{ event: "platform/refresh.requested" }],
  },
  async ({ event, step }) => {
    const { userId, executionId } = event.data as {
      userId: string;
      executionId?: string;
    };

    const resolvedExecutionId = executionId ?? `inngest-${event.id ?? randomUUID()}`;
    return executePlatformRefresh(
      userId,
      resolvedExecutionId,
      <T,>(id: string, fn: () => Promise<T>) => step.run(id, fn) as Promise<T>
    );
  }
);

// ─────────────────────────────────────────────
// Daily Scheduled Refresh (Cron) with Cursor Pagination
// ─────────────────────────────────────────────
export const dailyRefreshCron = inngest.createFunction(
  {
    id: "daily-refresh-cron",
    name: "Daily Data Refresh (2 AM)",
    triggers: [{ cron: "0 2 * * *" }],
  },
  async ({ step }) => {
    const BATCH_SIZE = 200;
    let cursorId: string | undefined;
    let dispatched = 0;
    let page = 0;

    while (true) {
      const batch = await step.run(`get-active-users-page-${page}`, async () => {
        return prisma.user.findMany({
          where: { profile: { isNot: null } },
          select: { id: true },
          orderBy: { id: "asc" },
          take: BATCH_SIZE,
          ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        });
      });

      if (batch.length === 0) break;

      await step.sendEvent(
        `dispatch-refresh-batch-${page}`,
        batch.map((user) => ({
          name: "platform/refresh.requested",
          data: { userId: user.id, executionId: `cron-${page}-${user.id}-${Date.now()}` },
        }))
      );

      dispatched += batch.length;
      if (batch.length < BATCH_SIZE) break;
      cursorId = batch[batch.length - 1].id;
      page++;
    }

    return { dispatched, pages: page + 1 };
  }
);
