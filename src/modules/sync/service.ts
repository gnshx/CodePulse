import { randomUUID } from "node:crypto";
import { inngest } from "@/lib/inngest";
import { checkRateLimit } from "@/shared/cache/rate-limit";
import { prisma } from "@/shared/db/client";

const ACTIVE_SYNC_COOLDOWN_MS = 2 * 60 * 1000;

export async function triggerPlatformSync(userId: string): Promise<{
  executionId: string;
  deduplicated: boolean;
  rateLimited?: boolean;
}> {
  const limit = await checkRateLimit("syncTrigger", userId);
  if (!limit.allowed) {
    return { executionId: "", deduplicated: false, rateLimited: true };
  }
  const cutoff = new Date(Date.now() - ACTIVE_SYNC_COOLDOWN_MS);
  const existingPending = await prisma.refreshLog.findFirst({
    where: {
      userId,
      status: "pending",
      startedAt: { gte: cutoff },
    },
    orderBy: { startedAt: "desc" },
    select: { executionId: true },
  });

  if (existingPending?.executionId) {
    return { executionId: existingPending.executionId, deduplicated: true };
  }

  const executionId = randomUUID();

  await prisma.refreshLog.create({
    data: {
      executionId,
      userId,
      platform: "LEETCODE",
      status: "pending",
      startedAt: new Date(),
    },
  });

  await inngest.send({
    name: "platform/refresh.requested",
    data: { userId, executionId },
  });

  return { executionId, deduplicated: false };
}

export async function getSyncStatus(userId: string) {
  return prisma.refreshLog.findMany({
    where: { userId },
    orderBy: { startedAt: "desc" },
    take: 10,
  });
}
