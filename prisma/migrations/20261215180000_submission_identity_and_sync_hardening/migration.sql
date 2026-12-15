-- Backward-compatible additive migration for submission idempotency,
-- rating deduplication, handle-scoped history isolation, and sync execution tracking.

-- AlterTable: submissions
ALTER TABLE "submissions"
  ADD COLUMN "platform" "Platform",
  ADD COLUMN "platformUsername" TEXT,
  ADD COLUMN "externalSubmissionId" TEXT;

-- AlterTable: ratings
ALTER TABLE "ratings"
  ADD COLUMN "platformUsername" TEXT;

-- AlterTable: refresh_logs
ALTER TABLE "refresh_logs"
  ADD COLUMN "executionId" TEXT,
  ADD COLUMN "platformResults" JSONB;

-- CreateIndex
CREATE UNIQUE INDEX "submissions_profileId_platform_externalSubmissionId_key"
  ON "submissions"("profileId", "platform", "externalSubmissionId");

CREATE INDEX "submissions_profileId_platform_platformUsername_idx"
  ON "submissions"("profileId", "platform", "platformUsername");

CREATE UNIQUE INDEX "ratings_profileId_platform_contestId_key"
  ON "ratings"("profileId", "platform", "contestId");

CREATE INDEX "ratings_profileId_platform_recordedAt_idx"
  ON "ratings"("profileId", "platform", "recordedAt");

CREATE UNIQUE INDEX "refresh_logs_executionId_key"
  ON "refresh_logs"("executionId");
