/** Count solved problems once per Codeforces problem, even after repeated AC submissions. */
export type AcceptedSubmission = {
  verdict?: string;
  problem?: {
    contestId?: number;
    problemsetName?: string;
    index?: string;
    name?: string;
    tags?: string[];
    rating?: number;
  };
};

export function uniqueAcceptedProblems<T extends AcceptedSubmission>(submissions: T[]): T[] {
  const seen = new Set<string>();
  const accepted: T[] = [];
  for (const submission of submissions) {
    if (submission.verdict !== "OK" || !submission.problem) continue;
    const problem = submission.problem;
    const source = problem.contestId !== undefined
      ? `contest:${problem.contestId}`
      : problem.problemsetName ? `set:${problem.problemsetName}` : "unknown";
    const identifier = problem.index || problem.name;
    if (!identifier) continue;
    const key = `${source}:${identifier}`;
    if (seen.has(key)) continue;
    seen.add(key);
    accepted.push(submission);
  }
  return accepted;
}

export function countSolvedTopics(submissions: AcceptedSubmission[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const submission of uniqueAcceptedProblems(submissions)) {
    for (const tag of new Set(submission.problem?.tags ?? [])) {
      counts[tag] = (counts[tag] ?? 0) + 1;
    }
  }
  return counts;
}
