import assert from "node:assert/strict";
import test from "node:test";
import { countSolvedTopics, uniqueAcceptedProblems } from "../src/modules/codeforces/topics.ts";

test("repeated accepted submissions count a solved problem once", () => {
  const rows = [
    { verdict: "OK", problem: { contestId: 1, index: "A", tags: ["math", "implementation"] } },
    { verdict: "OK", problem: { contestId: 1, index: "A", tags: ["math", "implementation"] } },
    { verdict: "WRONG_ANSWER", problem: { contestId: 1, index: "B", tags: ["math"] } },
    { verdict: "OK", problem: { contestId: 2, index: "A", tags: ["math"] } },
  ];
  assert.equal(uniqueAcceptedProblems(rows).length, 2);
  assert.deepEqual(countSolvedTopics(rows), { math: 2, implementation: 1 });
});

test("missing problem details do not become a shared phantom solution", () => {
  assert.deepEqual(countSolvedTopics([
    { verdict: "OK" },
    { verdict: "OK", problem: { tags: ["graphs"] } },
  ]), {});
});
