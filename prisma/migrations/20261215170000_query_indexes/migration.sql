-- Add non-unique indexes for submission queries and refresh history/status lookups.
CREATE INDEX "submissions_profileId_submittedAt_idx" ON "submissions"("profileId", "submittedAt");
CREATE INDEX "submissions_problemId_idx" ON "submissions"("problemId");
CREATE INDEX "refresh_logs_userId_startedAt_idx" ON "refresh_logs"("userId", "startedAt");
CREATE INDEX "refresh_logs_userId_status_idx" ON "refresh_logs"("userId", "status");
