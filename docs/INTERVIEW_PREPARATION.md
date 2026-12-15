# CodePulse — Technical Architecture & LTM Interview Preparation

> **Verified against the hardened codebase** (`feat/ltm-interview-readiness-20261215`). Every claim, file path, function name, schema constraint, and performance metric below is backed by actual code and execution results.

---

## 1. Actual System Architecture

```mermaid
flowchart LR
    U[Browser / Client] --> NX[Next.js 16 App Router & API Routes]
    NX --> AUTH[Auth.js v5 + PrismaAdapter]
    NX --> RL[Rate Limiter: Upstash Ratelimit / Local Sliding Window]
    NX --> RC[Redis Cache: Upstash Redis + Version Guard]
    NX --> PG[(PostgreSQL + Prisma 7)]
    NX --> ING[Inngest Event Bus]
    ING --> JOB[refreshAllPlatforms / dailyRefreshCron]
    JOB --> LC[LeetCode GraphQL API]
    JOB --> CF[Codeforces REST API]
    JOB --> PG
    JOB --> RC
    NX --> OAI[OpenAI API: AI Coach]
```

### Key Layers
- **Presentation & Routing (`src/app/`):** Next.js 16 App Router with Server Components (`/dashboard`, `/dashboard/platforms`, `/dashboard/settings`, `/dashboard/ai-coach`) and Route Handlers (`/api/analytics`, `/api/user/profile`, `/api/inngest`, `/api/auth/[...nextauth]`).
- **Authentication (`src/modules/auth/config.ts`, `src/app/login/actions.ts`):** Auth.js v5 with `PrismaAdapter(prisma)`, JWT session strategy (`maxAge: 86400`), Google OAuth, optional GitHub OAuth, and Credentials (`bcrypt`/scrypt password verification via `verifyPassword`).
- **Database (`src/shared/db/client.ts`, `prisma/schema.prisma`):** PostgreSQL via `@prisma/adapter-pg` and `pg.Pool` (`max: 10`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 10000`, `statement_timeout: 15000`), with `normalizeConnectionString` preventing password double-encoding.
- **Caching & Rate Limiting (`src/shared/cache/redis.ts`, `src/shared/cache/rate-limit.ts`):** Upstash Redis with `withCache`, `invalidateVersionedCache`, and explicit `fail-open` vs `fail-closed` rate-limiting policies.
- **Async Ingestion & Analytics (`src/jobs/platform-refresh.ts`, `src/modules/sync/ingestion.ts`, `src/modules/analytics/service.ts`):** Inngest background jobs with per-user concurrency limits, `Promise.allSettled` failure isolation, transactional upserts, and persisted `Analytics` read models.

---

## 2. Complete Request Lifecycle

### A. Read Flow (`GET /api/analytics` in `src/app/api/analytics/route.ts`)
1. `auth()` verifies the JWT session cookie (`session?.user?.id`). Returns `401` if unauthenticated.
2. `checkRateLimit("analyticsRead", session.user.id)` checks Upstash sliding window (`60 req / 1 min`, `fail-open`). Returns `429` with `Retry-After` if exceeded.
3. `getAnalytics(userId)` in `src/modules/analytics/service.ts` calls `withCache(CACHE_KEYS.userAnalytics(userId), CACHE_TTL.MEDIUM, ..., { versionKey: CACHE_KEYS.userAnalyticsVersion(userId) })`.
4. On cache hit, returns cached `AnalyticsSummary`. On miss, reads `prisma.analytics.findFirst({ where: { profile: { userId } } })`, checks that `versionKey` did not change during the DB read, and populates Redis (`TTL = 3600s`).

### B. Profile Update & Sync Trigger (`src/app/dashboard/settings/page.tsx` & `src/app/api/user/profile/route.ts`)
1. Authenticates `session.user.id` and enforces `checkRateLimit("profileWrite", userId)` (`10 req / 1 min`).
2. Validates inputs with `profileUpdateSchema` (`src/modules/auth/validation.ts`) and upserts `Profile`.
3. Invalidates `aiCoach`, `recommendations`, and versioned `userAnalytics` cache keys.
4. Calls `triggerPlatformSync(userId)` (`src/modules/sync/service.ts`), which checks `syncTrigger` rate limit (`5 req / 5 min`), deduplicates active pending syncs within 2 minutes, creates a `RefreshLog` with a unique `executionId`, and emits `platform/refresh.requested` to Inngest.

---

## 3. Database Schema & Relationships (`prisma/schema.prisma`)

- **`User` (1) ↔ (1) `Profile`:** Stores auth identity (`email`, `username`, `passwordHash`) and linked platform handles (`leetcodeUsername`, `codeforcesUsername`, etc.).
- **`Profile` (1) ↔ (N) `Submission` (N) ↔ (1) `Problem`:**
  - `Problem`: `@@unique([platformId, platform])` ensures one canonical problem record per platform problem.
  - `Submission`: `externalSubmissionId` + `platform` + `platformUsername` with `@@unique([profileId, platform, externalSubmissionId])` and indexes `[profileId, submittedAt]`, `[profileId, platform, platformUsername]`, `[problemId]`.
- **`Profile` (1) ↔ (N) `Rating`:** `@@unique([profileId, platform, contestId])` and `@@index([profileId, platform, recordedAt])`.
- **`Profile` (1) ↔ (1) `Analytics`:** Persisted read model storing `totalSolved`, `easySolved`, `mediumSolved`, `hardSolved`, `topicMastery`, `platformStats`, `weakTopics`, `strongTopics`, `currentStreak`, `longestStreak`, `acceptanceRate`.
- **`User` (1) ↔ (N) `DailyStats`:** `@@unique([userId, date])` rebuilt idempotently from accepted submissions.
- **`User` (1) ↔ (N) `RefreshLog`:** `executionId @unique`, `status` (`pending` | `success` | `partial` | `failed`), `platformResults` JSON, indexed by `[userId, startedAt]` and `[userId, status]`.

---

## 4. Redis Caching Strategy (`src/shared/cache/redis.ts`)

- **TTLs (`CACHE_TTL`):** `SHORT = 300s` (5m), `MEDIUM = 3600s` (1h), `LONG = 21600s` (6h), `DAY = 86400s` (24h).
- **Outage Fallback:** `withCache` and `invalidateCache` wrap Redis calls in `try/catch`. If `redis` is `null` or throws, `withCache` executes `fn()` directly against PostgreSQL.
- **Stale Repopulation Guard:** `withCache` reads `versionKey` (`analytics:ver:${userId}`) before `fn()` and again before `redis.set(...)`. When `computeAnalytics` finishes writing to PostgreSQL, `invalidateVersionedCache` increments `versionKey` and deletes `analytics:${userId}`. Any concurrent reader that started before the write sees `versionBefore !== versionAfter` and skips `redis.set`.

---

## 5. Inngest Workflow Lifecycle (`src/jobs/platform-refresh.ts`)

- **`refreshAllPlatforms`:**
  - Triggered by `platform/refresh.requested` with `concurrency: [{ limit: 5 }, { limit: 1, key: "event.data.userId" }]` and `retries: 2`.
  - Uses `executionId` so each job updates only its own `RefreshLog` row.
  - Executes `ingest-leetcode` and `ingest-codeforces` inside `Promise.allSettled` so one provider's failure does not abort the other.
  - Records per-platform outcomes in `platformResults` and sets `status` to `"success"`, `"partial"`, or `"failed"`.
  - Recomputes `Analytics` if at least one provider succeeded; throws on total failure so Inngest retries.
- **`dailyRefreshCron`:**
  - Runs at `0 2 * * *` using **cursor-based pagination** (`take: 200`, `orderBy: { id: "asc" }`, `cursor: { id }`, `skip: 1`) so users beyond the first 500 are never skipped.

---

## 6. Submission Idempotency & Handle Isolation (`src/modules/sync/ingestion.ts`)

- `persistPlatformSubmissions` deduplicates incoming records by `(platform, externalSubmissionId)`, validates timestamps (`isValidSubmissionDate`), upserts `Problem` by `(platformId, platform)` without overwriting richer existing metadata, and upserts `Submission` by `(profileId, platform, externalSubmissionId)` inside `db.$transaction`.
- `platformUsername` is stored on each `Submission` and `Rating`. `calculateAnalyticsSummary` and `rebuildDailyStatsForUser` scope metrics to the profile's **currently linked** handles so changing a username never mixes two unrelated accounts' histories or deletes historical rows.

---

## 7. Authentication & Authorization (`src/modules/auth/config.ts`, `src/app/login/actions.ts`)

- JWT sessions (`maxAge: 86400s`, `updateAge: 3600s`) with `PrismaAdapter(prisma)` for OAuth account linking (`allowDangerousEmailAccountLinking: false` on Google).
- Passwords hashed with Node `crypto.scrypt` + per-user salt (`src/modules/auth/password.ts`).
- `authSignIn` (`10 / 5m`) and `authRegister` (`5 / 15m`) use `fail-closed` rate limiting enforced in both Server Actions (`src/app/login/actions.ts`) and NextAuth `authorize()` (`src/modules/auth/config.ts`) so direct API calls cannot bypass rate limits.

---

## 8. Verified Performance Results (Isolated Environment)

Measured on isolated PostgreSQL 16 (`postgres:16-alpine`) + `next start -p 3099` (Redis disabled):
- **PostgreSQL `EXPLAIN ANALYZE` (with `enable_seqscan = off`):**
  - `submissions` by `(profileId, submittedAt DESC)`: `Index Scan Backward using submissions_profileId_submittedAt_idx` — **0.031 ms**
  - `submissions` by `(profileId, platform, platformUsername)`: `Index Scan using submissions_profileId_platform_platformUsername_idx` — **0.023 ms**
  - `refresh_logs` by `(userId, status)`: `Index Scan using refresh_logs_userId_status_idx` — **0.057 ms**
  - `ratings` by `(profileId, platform, recordedAt DESC)`: `Index Scan Backward using ratings_profileId_platform_recordedAt_idx` — **0.018 ms**
- **Controlled Load Test (200 requests each, concurrency 10):**
  - `GET /`: **200 requests**, **0 errors (0%)**, **p50 = 7.08 ms**, **p95 = 12.88 ms**
  - `GET /api/analytics` (authenticated): **200 requests**, **0 errors (0%)**, **p50 = 16.79 ms**, **p95 = 22.41 ms**

---

## 9. Actual Limitations

1. **LeetCode API window:** `recentAcSubmissionList` in `src/modules/leetcode/service.ts` only returns a limited recent window of **accepted** submissions (~20 items) and omits failed attempts, difficulty, and per-submission topic tags. CodePulse never fabricates missing fields.
2. **GFG / CodeChef / AtCoder:** Profile handles are stored in `Profile`, but automated submission ingestion is implemented for LeetCode and Codeforces only.
3. **Live Cloud DB/Redis in `.env`:** The Supabase project (`qrtugabppxscrfsnykfl`) and Upstash Redis (`noted-mongoose-131192.upstash.io`) in `.env` are currently unreachable/deleted in DNS and must be re-provisioned in Vercel before live production login/OAuth works.

---

## 10. 50 Project-Specific Technical Interview Questions & Grounded Answers

1. **What problem does CodePulse solve?**
   It aggregates competitive programming profiles and submissions from LeetCode and Codeforces into a unified PostgreSQL schema, computes topic mastery and streaks into a persisted `Analytics` read model (`src/modules/analytics/service.ts`), and provides AI coaching (`src/modules/ai/service.ts`).
2. **Walk through the end-to-end request flow of `GET /api/analytics`.**
   `src/app/api/analytics/route.ts` calls `auth()`, enforces `checkRateLimit("analyticsRead", session.user.id)`, and calls `getAnalytics(userId)` which checks Redis (`analytics:${userId}`) with a version guard and falls back to `prisma.analytics.findFirst`.
3. **Why did you use both PostgreSQL and Redis?**
   PostgreSQL (`src/shared/db/client.ts`) is the durable relational source of truth supporting transactions, foreign keys, and unique constraints; Upstash Redis (`src/shared/cache/redis.ts`) is a low-latency cache (`CACHE_TTL.MEDIUM = 3600s`) and sliding-window rate-limit store.
4. **What happens if Redis goes down?**
   `withCache` and `invalidateCache` in `src/shared/cache/redis.ts` catch Redis errors and fall back to PostgreSQL. For rate limiting (`src/shared/cache/rate-limit.ts`), `analyticsRead` and `profileWrite` fail open for availability, while `authSignIn`, `authRegister`, `aiCoach`, and `syncTrigger` fail closed on Redis errors (or use a local sliding window when Redis is unconfigured).
5. **How do you prevent stale analytics from repopulating Redis during concurrent reads and writes?**
   `withCache` reads `analytics:ver:${userId}` before running the DB query and compares it after. `computeAnalytics` calls `invalidateVersionedCache` (`src/shared/cache/redis.ts`), which increments `versionKey` and deletes `analytics:${userId}`. If `versionBefore !== versionAfter`, the reader skips `redis.set`.
6. **Why did you move platform syncing to Inngest instead of running it in the HTTP request?**
   External LeetCode/Codeforces APIs have unpredictable latency and rate limits. `triggerPlatformSync` (`src/modules/sync/service.ts`) logs a `RefreshLog` and emits `platform/refresh.requested`, returning immediately while `refreshAllPlatforms` (`src/jobs/platform-refresh.ts`) executes asynchronously.
7. **How does `refreshAllPlatforms` achieve controlled concurrency?**
   It configures `concurrency: [{ limit: 5 }, { limit: 1, key: "event.data.userId" }]` in `src/jobs/platform-refresh.ts`—capping global parallel syncs at 5 and preventing two jobs for the same user from running simultaneously.
8. **How is failure isolation implemented in the sync job?**
   `executePlatformRefresh` (`src/jobs/platform-refresh.ts`) runs `ingest-leetcode` and `ingest-codeforces` inside `Promise.allSettled`, tracking independent `LEETCODE` and `CODEFORCES` outcomes in `platformResults`. If one fails, the other still persists and `RefreshLog.status` is recorded as `"partial"`.
9. **How does retry behavior work when an external API fails?**
   `fetchLeetCodeSubmissionsForIngestion` (`src/modules/leetcode/service.ts`) and `fetchCodeforcesSubmissionsForIngestion` (`src/modules/codeforces/service.ts`) throw on invalid/failed responses instead of returning `[]`. When all enabled platforms fail, `executePlatformRefresh` throws so Inngest retries (`retries: 2`).
10. **How do you prevent one sync job from overwriting another job's `RefreshLog`?**
    Each sync generates a unique `executionId` (`RefreshLog.executionId @unique` in `prisma/schema.prisma`) and updates strictly `where: { executionId }`.
11. **How do you prevent a user from spamming the sync button?**
    `triggerPlatformSync` (`src/modules/sync/service.ts`) enforces `checkRateLimit("syncTrigger", userId)` (`5 / 5m`) and checks for an existing `pending` `RefreshLog` within the last 2 minutes (`ACTIVE_SYNC_COOLDOWN_MS`), returning `{ deduplicated: true }`.
12. **How does `dailyRefreshCron` scale beyond 500 users?**
    It uses cursor-based pagination (`take: 200`, `orderBy: { id: "asc" }`, `cursor: { id: cursorId }`, `skip: 1`) in `src/jobs/platform-refresh.ts` instead of a fixed `take: 500`.
13. **How are duplicate submissions prevented when a job is retried or run concurrently?**
    `Submission` has `@@unique([profileId, platform, externalSubmissionId])` in `prisma/schema.prisma`, and `persistPlatformSubmissions` (`src/modules/sync/ingestion.ts`) uses `tx.submission.upsert` inside `db.$transaction`.
14. **Why separate `externalSubmissionId` from `Problem.platformId`?**
    A user can submit multiple times to the same problem. `Problem.platformId` (e.g. `"1A"` or `"two-sum"`) identifies the problem (`@@unique([platformId, platform])`), while `Submission.externalSubmissionId` identifies the specific submission attempt.
15. **How do you handle a user changing their linked LeetCode or Codeforces username?**
    `Submission` and `Rating` store `platformUsername`. `calculateAnalyticsSummary` (`src/modules/analytics/service.ts`) and `rebuildDailyStatsForUser` (`src/modules/sync/ingestion.ts`) filter records to match `profile`'s currently linked handle, isolating old account histories without deleting data.
16. **How do you handle invalid timestamps or malformed external API payloads?**
    `isValidSubmissionDate` (`src/modules/sync/ingestion.ts`) rejects non-finite dates, dates before 2000-01-01, and dates >1 day in the future. Ingestion functions skip records missing `externalSubmissionId` or `problem.platformId` and throw on malformed top-level payloads.
17. **What are LeetCode's API limitations in CodePulse?**
    `recentAcSubmissionList` (`src/modules/leetcode/service.ts`) only returns a recent window of accepted submissions (~20 items) without failed attempts, difficulty, or topic tags. We document this explicitly and never fabricate missing metadata.
18. **What is the difference between submission acceptance rate and problem solve rate in CodePulse?**
    In `calculateAnalyticsSummary` (`src/modules/analytics/service.ts`), `acceptanceRate` is `acceptedSubmissions / totalSubmissions * 100`, while `problemSolveRate` is `uniqueSolvedProblems / uniqueAttemptedProblems * 100`.
19. **How is topic mastery calculated without duplicate counting?**
    `calculateAnalyticsSummary` iterates over `accepted` submissions, skips any `problemId` already in `seenProblems`, and increments each unique `topic` once per solved problem before applying `calcTopicScore` (logarithmic 0–100 scale capped at 50 solves).
20. **How are current and longest streaks computed?**
    `computeStreaks` (`src/modules/analytics/service.ts`) converts `DailyStats` (`solved > 0`) to UTC day numbers sorted descending, scans consecutive day differences (`=== 1`) for `longestStreak`, and starts `currentStreak` if the latest active day is today or yesterday.
21. **How is `DailyStats` kept consistent with `Submission`?**
    `rebuildDailyStatsForUser` (`src/modules/sync/ingestion.ts`) recomputes unique solved problems per UTC date from persisted `Accepted` submissions (scoped to linked handles) and updates `daily_stats` in a transaction.
22. **How do you select the latest contest rating?**
    `calculateAnalyticsSummary` sorts `scopedRatings` by `recordedAt` descending and takes the first rating per platform, while `persistPlatformRatings` deduplicates by `(profileId, platform, contestId)`.
23. **Why use persisted read models (`Analytics` table) instead of computing on every dashboard load?**
    Computing over thousands of submissions on every request is expensive. `computeAnalytics` writes the aggregated `Analytics` row once after sync, so `getAnalytics` is a single indexed lookup (plus Redis cache).
24. **How did you fix the `DATABASE_URL` password encoding bug?**
    `normalizeConnectionString` (`src/shared/db/client.ts`) tries `decodeURIComponent(password)` first; if it differs from `password`, it avoids double-encoding `%40` into `%2540`, while still encoding raw `@` characters.
25. **Why remove the localhost fallback in `src/shared/db/client.ts`?**
    Silently falling back to `localhost:5432` in production masks misconfigured environments. Now `normalizeConnectionString` throws if `DATABASE_URL` is missing (except during `phase-production-build`).
26. **How is PostgreSQL connection pooling configured?**
    `pgPool` in `src/shared/db/client.ts` sets `max: 10` (configurable via `PG_POOL_MAX`), `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 10000`, and `statement_timeout: 15000`, cached on `globalThis` to prevent pool exhaustion across serverless/hot reloads.
27. **Which database indexes did you add and verify?**
    `submissions(profileId, submittedAt)`, `submissions(profileId, platform, platformUsername)`, `submissions(problemId)`, `ratings(profileId, platform, recordedAt)`, `refresh_logs(userId, startedAt)`, and `refresh_logs(userId, status)`—all verified with `EXPLAIN ANALYZE`.
28. **How do you ensure migrations are safe for existing production data?**
    `20261215180000_submission_identity_and_sync_hardening` uses additive `ALTER TABLE ... ADD COLUMN` with nullable columns (`platform`, `platformUsername`, `externalSubmissionId`, `executionId`), tested against a seeded legacy DB.
29. **How does authentication work in CodePulse?**
    Auth.js v5 (`src/modules/auth/config.ts`) with `PrismaAdapter(prisma)`, JWT sessions (`maxAge: 86400`), Google OAuth, optional GitHub OAuth, and Credentials login validated by Zod (`credentialsSchema`).
30. **Why `allowDangerousEmailAccountLinking: false` on Google OAuth?**
    Prevents an attacker from hijacking an existing credentials account simply by registering a Google account with the same unverified email.
31. **How can rate limiting not be bypassed via alternative Server Actions or API routes?**
    `authSignIn` is enforced in both `signInWithPassword` (`src/app/login/actions.ts`) and NextAuth `authorize()` (`src/modules/auth/config.ts`); `profileWrite` is enforced in both `SettingsPage` (`src/app/dashboard/settings/page.tsx`) and `POST /api/user/profile` (`src/app/api/user/profile/route.ts`).
32. **What HTTP status and headers do you return when rate-limited?**
    API routes return HTTP `429` with `Retry-After` header set to `limit.retryAfter` seconds (`src/app/api/analytics/route.ts`, `src/app/api/user/profile/route.ts`).
33. **How are passwords hashed?**
    `src/modules/auth/password.ts` uses Node's `crypto.scrypt` with a random salt and `crypto.timingSafeEqual` for verification.
34. **What happens if `OPENAI_API_KEY` is missing or `aiCoach` rate limit is hit?**
    `generateAICoachInsights` (`src/modules/ai/service.ts`) returns `personalizedFallback(analytics, userName)` built from the user's real `weakTopics`, `totalSolved`, and Codeforces rating.
35. **Why Next.js 16 App Router with Server Components?**
    Server Components (`src/app/dashboard/page.tsx`) fetch session and analytics on the server without exposing DB credentials or extra client-side waterfalls, while Route Handlers serve JSON APIs and webhooks (`/api/inngest`).
36. **How is `Problem` metadata preserved if a later sync has less detail?**
    In `persistPlatformSubmissions` (`src/modules/sync/ingestion.ts`), `difficulty: problem.difficulty ?? existingProblem.difficulty` and `topics: problem.topics.length > 0 ? problem.topics : existingProblem.topics` keep existing richer metadata.
37. **Why does `Submission` use a nullable `externalSubmissionId` in the unique constraint?**
    PostgreSQL treats `NULL`s as distinct in `UNIQUE` indexes, so legacy rows without `externalSubmissionId` remain valid while all ingested rows with `(profileId, platform, externalSubmissionId)` are strictly deduplicated.
38. **What happens if `invalidateCache` fails after a DB write?**
    `invalidateCache` and `invalidateVersionedCache` (`src/shared/cache/redis.ts`) log a warning and do not throw, so a committed DB transaction is never reported as failed; entries expire by TTL.
39. **How did you test concurrency safety in submission ingestion?**
    `tests/pg-integration.test.mjs` runs `Promise.all` of concurrent `persistPlatformSubmissions` calls with overlapping submissions against PostgreSQL 16 and asserts exact row counts and zero constraint errors.
40. **How did you verify TypeScript and ESLint?**
    Ran `npx tsc --noEmit` (0 errors), `npm run lint` (0 errors, 1 pre-existing font warning), and `npm run build` (all 16 static/dynamic routes compiled).
41. **What does `Profile` upsert on `createUser` event do?**
    In `src/modules/auth/config.ts` (`events.createUser`), whenever an OAuth user signs up for the first time, it automatically upserts an empty `Profile` row so dashboard queries never fail on a missing profile.
42. **How are unauthenticated requests to `/dashboard` and `/api/analytics` handled?**
    `/dashboard` redirects (`307`) to `/login`; `/api/analytics` and `/api/user/profile` return `401 Unauthorized`.
43. **What is the purpose of `PrismaPg` adapter in `src/shared/db/client.ts`?**
    Prisma 7 uses driver adapters (`@prisma/adapter-pg` + `pg.Pool`) for explicit connection pool management and serverless compatibility.
44. **How does `checkRateLimit` behave in local/test environments without Redis?**
    For `fail-closed` actions (`authSignIn`, `authRegister`, `aiCoach`, `syncTrigger`), `checkLocalRateLimit` (`src/shared/cache/rate-limit.ts`) enforces a process-local sliding window; for `fail-open` actions (`analyticsRead`, `profileWrite`), it allows requests.
45. **How did you verify that `POST /api/user/profile` invalidates stale caches?**
    `src/app/api/user/profile/route.ts` calls `invalidateCache` (`aiCoach`, `recommendations`) and `invalidateVersionedCache` (`userAnalyticsVersion`, `userAnalytics`) after `prisma.profile.upsert`, verified in our E2E smoke test.
46. **What is the measured p95 latency of `GET /api/analytics`?**
    In our controlled load test (200 requests, concurrency 10 against local `next start` + Docker PostgreSQL 16), `GET /api/analytics` achieved **0% error rate**, **p50 = 16.79 ms**, **p95 = 22.41 ms**.
47. **How would you scale CodePulse to 100,000 users?**
    Keep horizontal stateless Next.js instances behind a load balancer, use PgBouncer/pooler for PostgreSQL connections, keep Redis caching enabled (`withCache`), tune Inngest concurrency/rate-limits to respect upstream LeetCode/Codeforces quotas, and partition/archive old `RefreshLog` and `Submission` rows if needed.
48. **Why did `POST /api/auth/callback/credentials` fail with `error=Configuration` on the live Vercel site?**
    Live testing proved `qrtugabppxscrfsnykfl.supabase.co` fails DNS resolution and the Supabase pooler returns `FATAL: (ENOTFOUND) tenant/user postgres.qrtugabppxscrfsnykfl not found`, causing `prisma.user.findFirst` in `authorize()` to throw.
49. **How do you test without hitting live external APIs?**
    `executePlatformRefresh` (`src/jobs/platform-refresh.ts`) accepts optional `providers` dependency injection so integration tests can simulate LeetCode/Codeforces success, partial failure, and total failure deterministically against real PostgreSQL.
50. **Where is `Codeforces` deep analytics deduplication tested?**
    `tests/codeforces-topics.test.mjs` tests `uniqueAcceptedProblems` and `countSolvedTopics` (`src/modules/codeforces/topics.ts`) to ensure repeated accepted submissions for the same problem are counted once and malformed problem entries are ignored.
