import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { CompleteOptions, ModelProvider } from "../src/model/provider.js";
import { isActionable } from "../src/reconciler/actionable.js";
import { synthesize } from "../src/reconciler/synthesize.js";
import type { CandidateLearning } from "../src/schemas/candidate-learning.js";
import { MineConfigSchema } from "../src/schemas/mine-config.js";
import type { NormalizedPr } from "../src/schemas/normalized-pr.js";

// The four examples quoted in issue #29, plus the rule it says was buried by them.
const ISSUE_NOISE = [
  "These suggestions make sense to me.",
  "Copilot comments are worth a look.",
  "Jira ticket key analysis.",
  "be cautious when modifying critical parts of the system.",
];
const ISSUE_RULE = "User-facing messages go in messages.properties";

test.each([
  ...ISSUE_NOISE,
  "LGTM, nice work!",
  "Should we use a shared helper here?",
  "Follow best practices.",
])("not actionable: %s", (statement) => {
  expect(isActionable(statement)).toBe(false);
});

test.each([
  ISSUE_RULE,
  "Be careful when changing the auth middleware",
  "Require one LGTM before merging",
  "Don\u2019t merge until CI looks good",
  "Tests live beside the code they cover",
  "Named exports only",
  "Services own their configuration",
  "Tabs over spaces",
  "Use dependency injection",
  "Use ===, not ==",
  "Release PRs skip manual review",
  "Avoid breaking changes",
  "Keep PRs small",
  "コミットは小さくする",
])("actionable: %s", (statement) => {
  expect(isActionable(statement)).toBe(true);
});

test("synthesize drops the issue's non-actionable statements even with verified maintainer evidence, and keeps the real rule", async () => {
  const statements = [...ISSUE_NOISE, ISSUE_RULE];
  const candidates: CandidateLearning[] = statements.map((statement, i) => ({
    statement,
    category: "process",
    polarity: "prescriptive",
    scope: [],
    evidence: [{ pr: i + 1, author: "owner1", association: "OWNER", quote: statement, createdAt: "2026-06-15T00:00:00Z" }],
  }));
  const prs: NormalizedPr[] = statements.map((body, i) => ({
    number: i + 1, title: `PR ${i + 1}`, body, author: "owner1", authorAssociation: "OWNER",
    state: "MERGED", mergedAt: null, updatedAt: "2026-06-15T00:00:00Z",
    labels: [], files: [], threads: [], reviews: [], comments: [],
  }));
  const provider: ModelProvider = {
    spentUsd: () => 0,
    async complete<T>(_opts: CompleteOptions<T>): Promise<T> {
      throw new Error("every model call falls back deterministically");
    },
  };

  const { draft, provenance, contested } = await synthesize(
    MineConfigSchema.parse({ repo: "acme/widgets", intent: "help new contributors" }),
    { areas: [], patterns: [], migrations: [], meta: { languages: [], frameworks: [], tooling: [] } },
    candidates,
    prs,
    { provider, repoPath: await mkdtemp(join(tmpdir(), "prlore-actionable-")), now: () => Date.parse("2026-07-01T00:00:00Z") },
  );

  expect(provenance.rules.map((r) => r.statement)).toEqual([ISSUE_RULE]);
  expect(contested).toEqual([]);
  expect(provenance.dropped.map((r) => r.statement).sort()).toEqual([...ISSUE_NOISE].sort());
  expect(provenance.dropped.every((r) => r.droppedReason === "not-actionable")).toBe(true);
  expect(draft).not.toContain("Copilot");
});
