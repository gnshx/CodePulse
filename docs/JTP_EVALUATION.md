# CodePulse analytics audit (3 December 2026)

## Original problem and root cause

The Codeforces topic summary counted every accepted submission. Repeated accepted submissions for the same problem inflated topic mastery. The profile fetch also made an unnecessary second rating request, so a rating endpoint failure could hide an otherwise valid profile. Usernames were interpolated into URL query strings without encoding. The landing page showed an unsupported “10K+ Problems Tracked” claim and listed four connected platforms even though CodeChef and GeeksforGeeks are shown as pending in the product.

## Implementation

The Codeforces adapter now deduplicates accepted submissions by contest/problem identity for topic counts and deep analytics, skips malformed problem records, encodes usernames in external URLs, and fetches profile information without the unused rating request. The landing page now describes capabilities without an unverified usage count and distinguishes the two integrated platforms.

```mermaid
flowchart LR
  C[Codeforces API] --> S[Accepted submissions]
  S --> D[Unique problem IDs]
  D --> T[Topic counts and mastery]
  T --> R[Recommendations and dashboard]
```

## Reproduce and evidence

Run `npm run test:analytics`, `npx prisma generate`, `npx tsc --noEmit`, `npm run lint`, and `npm run build`. On this branch, two targeted analytics tests passed, TypeScript checking passed, and the Next build completed. ESLint reported one pre-existing `no-page-custom-font` warning in `src/app/layout.tsx` and no errors. No live deployment or real-user telemetry was changed or measured.

## Limits

The topic counts reflect the Codeforces API result window, not a complete lifetime history. They count solved problems once, but a problem with no usable identity is omitted. The tests use small synthetic responses; a larger real-profile reconciliation and accessibility audit remain open. **Verified resume bullet:** “Corrected duplicate-solve inflation in Codeforces topic analytics, removed an unnecessary API dependency, and added focused regression tests with a passing TypeScript and Next build.”
