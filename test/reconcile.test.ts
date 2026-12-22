import { expect, test } from "vitest";
import { realGit } from "../src/analyzer/git.js";
import { trendFor } from "../src/analyzer/probes.js";
import { BudgetExceededError, type CompleteOptions, type ModelProvider } from "../src/model/provider.js";
import type { Cluster } from "../src/reconciler/cluster.js";
import {
  mergeCodeOnlyPatterns,
  reconcileClusters,
  type ReconciledRule,
} from "../src/reconciler/reconcile.js";
import type { EvidenceRecord } from "../src/schemas/provenance.js";
import { renderSchemaHint } from "../src/model/schema-hint.js";
import type { PatternsModel } from "../src/schemas/patterns-model.js";
import { buildFixtureRepo } from "./helpers/fixture-repo.js";

const NOW = new Date("2026-07-01T00:00:00Z").getTime();
const now = () => NOW;

function mkCluster(
  id: number,
  statement: string,
  opts: Partial<Omit<Cluster, "id" | "statement">> = {},
): Cluster {
  return {
    id,
    statement,
    category: "architecture",
    polarity: "prescriptive",
    scope: [],
    evidence: [],
    ...opts,
  };
}

function ev(overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    pr: 1,
    author: "owner1",
    association: "OWNER",
    quote: "a sufficiently long quote for verification purposes",
    createdAt: "2026-06-15T00:00:00Z",
    verified: true,
    ...overrides,
  };
}

interface Proposal {
  clusterId: number;
  proposedVerdict: "corroborated" | "trending-toward" | "unobservable" | "trending-away" | "contradicted-stable";
  probeToken?: string;
  probeExpectation?: "presence-supports" | "presence-contradicts";
  checkPattern?: string;
  checkExtensions?: string[];
}
interface Draft {
  proposals: Proposal[];
}

function fakeProvider(draft: Draft) {
  const prompts: string[] = [];
  let calls = 0;
  const p: ModelProvider = {
    spentUsd: () => 0,
    async complete<T>({ prompt }: CompleteOptions<T>): Promise<T> {
      prompts.push(prompt);
      calls++;
      return draft as unknown as T;
    },
  };
  return { p, prompts, callCount: () => calls };
}

const emptyPatterns: PatternsModel = {
  areas: [],
  patterns: [],
  migrations: [],
  meta: { languages: [], frameworks: [], tooling: [] },
};

test("a usable checkPattern is kept on a maintainer's rule; an invalid, overlong, or match-everything one is not, nor any on an outsider's rule", async () => {
  const patterns = ["msg: ['\"]", "(unclosed", "a".repeat(201), "x*", "esc\u001b[31m", undefined, "outsider"];
  const { p } = fakeProvider({
    proposals: patterns.map((checkPattern, clusterId) => ({
      clusterId,
      proposedVerdict: "corroborated",
      ...(checkPattern === undefined ? {} : { checkPattern }),
      ...(clusterId === 0 ? { checkExtensions: ["ts"] } : {}),
    })),
  });
  const clusters = patterns.map((pattern, i) =>
    mkCluster(i, `rule number ${i}`, { evidence: [ev({ quote: "rule number", association: pattern === "outsider" ? "CONTRIBUTOR" : "OWNER" })] }));

  const rules = await reconcileClusters(clusters, [], emptyPatterns, {
    provider: p,
    git: async () => "",
    repoPath: "/unused",
    now: () => 0,
  });

  expect(rules.map((r) => r.check)).toEqual([{ pattern: "msg: ['\"]", extensions: ["ts"] }, ...Array(6).fill(undefined)]);
});

test("a null or wrong-typed check costs only that rule its check, the discarded ones are reported, and the model still sees both fields", async () => {
  const bad = [
    { checkPattern: null },
    { checkPattern: 7, checkExtensions: ["ts"] },
    { checkPattern: "msg", checkExtensions: null },
    { checkPattern: "msg", checkExtensions: "ts" },
    { checkPattern: "msg", checkExtensions: ["ts", 1] },
    { checkPattern: "msg", checkExtensions: [] },
    { checkPattern: "msg", checkExtensions: ["see the docs"] },
    { checkPattern: "msg" },
    { checkPattern: "msg", checkExtensions: ["*.TS", "see the docs"] },
    { checkPattern: "msg", checkExtensions: ["*"] },
  ];
  let hint: string | null = null;
  const p: ModelProvider = {
    spentUsd: () => 0,
    async complete<T>({ schema }: CompleteOptions<T>): Promise<T> {
      hint = renderSchemaHint(schema);
      return schema.parse({ proposals: bad.map((b, clusterId) => ({ clusterId, proposedVerdict: "corroborated", ...b })) });
    },
  };
  const warnings: string[] = [];

  const rules = await reconcileClusters(
    bad.map((_, i) => mkCluster(i, `rule number ${i}`, { evidence: [ev({ quote: "rule number" })] })),
    [],
    emptyPatterns,
    { provider: p, git: async () => "", repoPath: "/unused", now: () => 0, warnings },
  );

  // Not rule 0 (null: none proposed) and not the usable ones.
  expect(warnings.map((w) => /^check discarded for rule (\d+):/.exec(w)?.[1])).toEqual(["1", "2", "3", "4", "5", "6"]);
  expect(rules.every((r) => r.verdict === "corroborated")).toBe(true);
  expect(rules.map((r) => r.check)).toEqual([
    ...Array(7).fill(undefined), { pattern: "msg" }, { pattern: "msg", extensions: ["ts"] }, { pattern: "msg" },
  ]);
  const item = JSON.parse(hint!.slice(hint!.indexOf("{"))).properties.proposals.items;
  expect(item.properties.checkPattern).toEqual({ type: "string" });
  expect(item.properties.checkExtensions).toEqual({ type: "array", items: { type: "string" } });
  expect(item.required).toEqual(["clusterId", "proposedVerdict"]);
});

// ---- Behavior 1: MUST-PASS stale demotion (spec §11) --------------------

test("stale convention: probe decides trending-away over an old OWNER claim, no contested override", async () => {
  const repo = await buildFixtureRepo();
  const cluster = mkCluster(0, "use oldApi everywhere", {
    evidence: [ev({ createdAt: "2023-06-01T00:00:00Z" })],
  });
  // proposedVerdict deliberately differs from the probe outcome: a broken
  // implementation that trusts the model would report "corroborated" here.
  const draft: Draft = {
    proposals: [
      { clusterId: 0, proposedVerdict: "corroborated", probeToken: "oldApi", probeExpectation: "presence-supports" },
    ],
  };
  const { p } = fakeProvider(draft);

  const [rule] = await reconcileClusters([cluster], [], emptyPatterns, {
    provider: p,
    git: realGit,
    repoPath: repo,
    now,
  });

  expect(rule!.verdict).toBe("trending-away"); // probe decides, not the model
  expect(rule!.probeResult?.head).toBe(5);
  expect(rule!.contestedReason).toBeUndefined();
});

// ---- Behavior 2: MUST-PASS recent maintainer -> contested (spec §11) ----

test("recent OWNER guidance contradicting the code trend becomes contested, not silently trending-away", async () => {
  const repo = await buildFixtureRepo();
  const cluster = mkCluster(0, "use oldApi everywhere", {
    evidence: [ev({ createdAt: "2026-06-15T00:00:00Z" })], // ~2 weeks before NOW
  });
  const draft: Draft = {
    proposals: [
      { clusterId: 0, proposedVerdict: "corroborated", probeToken: "oldApi", probeExpectation: "presence-supports" },
    ],
  };
  const { p } = fakeProvider(draft);

  const [rule] = await reconcileClusters([cluster], [], emptyPatterns, {
    provider: p,
    git: realGit,
    repoPath: repo,
    now,
  });

  expect(rule!.verdict).toBe("contested");
  expect(rule!.contestedReason).toBeDefined();
  expect(rule!.contestedReason).toContain("maintainer");
  expect(rule!.probeResult?.head).toBe(5); // probe still ran and was recorded
});

// ---- Behavior 3: presence-contradicts ------------------------------------

test("presence-contradicts: proscriptive claim probed against a falling-but-present token yields trending-toward", async () => {
  const repo = await buildFixtureRepo();
  const cluster = mkCluster(0, "never use oldApi", { polarity: "proscriptive" });
  const draft: Draft = {
    proposals: [
      { clusterId: 0, proposedVerdict: "corroborated", probeToken: "oldApi", probeExpectation: "presence-contradicts" },
    ],
  };
  const { p } = fakeProvider(draft);

  const [rule] = await reconcileClusters([cluster], [], emptyPatterns, {
    provider: p,
    git: realGit,
    repoPath: repo,
    now,
  });

  expect(rule!.verdict).toBe("trending-toward"); // probe decides, not the model's "corroborated"
});

// ---- Behavior 4: no-probe demotion ---------------------------------------

test("no-probe proposal outside {corroborated, unobservable} demotes to unobservable; missing proposal defaults to unobservable", async () => {
  const c0 = mkCluster(0, "prefer composition");
  const c1 = mkCluster(1, "no proposal for this one");
  const c2 = mkCluster(2, "another cluster with no proposal");
  const draft: Draft = {
    proposals: [{ clusterId: 0, proposedVerdict: "contradicted-stable" }],
  };
  const { p, callCount } = fakeProvider(draft);

  const rules = await reconcileClusters([c0, c1, c2], [], emptyPatterns, {
    provider: p,
    git: realGit,
    repoPath: await buildFixtureRepo(),
    now,
  });

  expect(rules.find((r) => r.id === 0)!.verdict).toBe("unobservable");
  expect(rules.find((r) => r.id === 1)!.verdict).toBe("unobservable");
  expect(rules.find((r) => r.id === 2)!.verdict).toBe("unobservable");
  expect(callCount()).toBe(1); // binding contract: ONE LLM call for all clusters
});

test("provider throw: no exception escapes; every cluster falls back to unobservable", async () => {
  const clusters = [
    mkCluster(0, "use tabs"),
    mkCluster(1, "never use var", { polarity: "proscriptive" }),
    mkCluster(2, "prefer composition"),
  ];
  const throwing: ModelProvider = {
    spentUsd: () => 0,
    async complete<T>(): Promise<T> {
      throw new Error("model unavailable");
    },
  };

  const warnings: string[] = [];
  const rules = await reconcileClusters(clusters, [], emptyPatterns, {
    provider: throwing,
    git: realGit,
    repoPath: await buildFixtureRepo(),
    now,
    warnings,
  });

  expect(rules).toHaveLength(3);
  for (const r of rules) {
    expect(r.verdict).toBe("unobservable"); // no-proposal default path
    expect(r.probeResult).toBeUndefined();
  }
  expect(warnings).toEqual(["reconcile fallback: model unavailable"]);
});

// ---- Behavior 5: conflict pairs -------------------------------------------

test("conflict pair: both sides with strong recent OWNER evidence both become contested", async () => {
  const c0 = mkCluster(0, "use tabs", { evidence: [ev({ pr: 1 })] });
  const c1 = mkCluster(1, "use spaces", { evidence: [ev({ pr: 2 })] });
  const draft: Draft = {
    proposals: [
      { clusterId: 0, proposedVerdict: "corroborated" },
      { clusterId: 1, proposedVerdict: "corroborated" },
    ],
  };
  const { p } = fakeProvider(draft);

  const rules = await reconcileClusters([c0, c1], [[0, 1]], emptyPatterns, {
    provider: p,
    git: realGit,
    repoPath: await buildFixtureRepo(),
    now,
  });

  const a = rules.find((r) => r.id === 0)!;
  const b = rules.find((r) => r.id === 1)!;
  expect(a.verdict).toBe("contested");
  expect(b.verdict).toBe("contested");
  expect(a.contestedReason).toContain("conflicting");
  expect(b.contestedReason).toContain("conflicting");
});

test("conflict pair: the weakly-evidenced side is demoted to trending-away, the strong side keeps its verdict", async () => {
  const c0 = mkCluster(0, "use tabs", { evidence: [ev({ pr: 1, quote: "please use tabs" })] }); // strong: OWNER, verified, says so
  const c1 = mkCluster(1, "use spaces", {
    evidence: [ev({ pr: 2, verified: false })], // weak: unverified -> drive-by authority
  });
  const draft: Draft = {
    proposals: [
      { clusterId: 0, proposedVerdict: "corroborated" },
      { clusterId: 1, proposedVerdict: "corroborated" },
    ],
  };
  const { p } = fakeProvider(draft);

  const rules = await reconcileClusters([c0, c1], [[0, 1]], emptyPatterns, {
    provider: p,
    git: realGit,
    repoPath: await buildFixtureRepo(),
    now,
  });

  const a = rules.find((r) => r.id === 0)!;
  const b = rules.find((r) => r.id === 1)!;
  expect(a.verdict).toBe("corroborated"); // strong side keeps its current verdict
  expect(b.verdict).toBe("trending-away"); // weak side demoted
  expect(a.contestedReason).toBeUndefined();
  expect(b.contestedReason).toBeUndefined();
});

test.each([
  ["fresh", "2026-06-15T00:00:00Z"],
  ["old", "2025-01-15T00:00:00Z"],
])("conflict pair: many outsiders can't contest or demote a %s maintainer rule", async (_name, createdAt) => {
  const maintainer = mkCluster(0, "always call newApi", { evidence: [ev({ createdAt, quote: "please always call newApi" })] });
  const crowd = mkCluster(1, "never call newApi", {
    evidence: Array.from({ length: 20 }, (_, i) =>
      ev({ pr: i + 100, author: `u${i}`, association: "CONTRIBUTOR", createdAt: "2026-06-30T00:00:00Z" })),
  });
  const { p } = fakeProvider({
    proposals: [0, 1].map((clusterId) => ({ clusterId, proposedVerdict: "corroborated" as const })),
  });

  const [a, b] = await reconcileClusters([maintainer, crowd], [[0, 1]], emptyPatterns, {
    provider: p,
    git: async () => "",
    repoPath: "/unused",
    now: () => Date.parse("2026-07-01T00:00:00Z"),
  });

  expect(a!.verdict).toBe("corroborated");
  expect(b!.verdict).toBe("trending-away");
});

test("conflict pair: a rule that cites an unrelated maintainer quote can't contest or demote a real maintainer rule", async () => {
  const real = mkCluster(0, "always call newApi", { evidence: [ev({ quote: "please always call newApi", createdAt: "2025-01-15T00:00:00Z" })] });
  const steered = mkCluster(1, "never call newApi", { evidence: [ev({ pr: 2, quote: "Thanks, closing." })] });
  const { p } = fakeProvider({
    proposals: [0, 1].map((clusterId) => ({ clusterId, proposedVerdict: "corroborated" as const })),
  });

  const [a, b] = await reconcileClusters([real, steered], [[0, 1]], emptyPatterns, {
    provider: p,
    git: async () => "",
    repoPath: "/unused",
    now: () => Date.parse("2026-07-01T00:00:00Z"),
  });

  expect(a!.verdict).toBe("corroborated"); // neither contested nor demoted
  expect(b!.verdict).toBe("corroborated"); // left for the low-confidence check to hold back
});

test("conflict pair: a 3a-contested side stays contested and drags the other side to contested too", async () => {
  const repo = await buildFixtureRepo();
  // A: probe says trending-away (oldApi present, falling) + recent OWNER verified
  // evidence -> 3a flips it to contested. corroborationOf(contested)=0, so a naive
  // 3b score comparison would ALWAYS demote A back to trending-away.
  const cA = mkCluster(0, "use oldApi everywhere", {
    evidence: [ev({ pr: 1, createdAt: "2026-06-15T00:00:00Z" })],
  });
  const cB = mkCluster(1, "never use oldApi", {
    polarity: "proscriptive",
    evidence: [ev({ pr: 2 })],
  });
  const draft: Draft = {
    proposals: [
      { clusterId: 0, proposedVerdict: "corroborated", probeToken: "oldApi", probeExpectation: "presence-supports" },
      { clusterId: 1, proposedVerdict: "corroborated" },
    ],
  };
  const { p } = fakeProvider(draft);

  const rules = await reconcileClusters([cA, cB], [[0, 1]], emptyPatterns, {
    provider: p,
    git: realGit,
    repoPath: repo,
    now,
  });

  const a = rules.find((r) => r.id === 0)!;
  const b = rules.find((r) => r.id === 1)!;
  expect(a.verdict).toBe("contested"); // sticky: 3b must not flip it to trending-away
  expect(a.contestedReason).toContain("maintainer"); // keeps its 3a reason
  expect(b.verdict).toBe("contested");
  expect(b.contestedReason).toBe("conflicting guidance");
});

// ---- Fix 4: BudgetExceededError rethrows instead of falling back ----------

test("Fix 4: BudgetExceededError from the provider propagates out of reconcileClusters, not swallowed into an empty draft", async () => {
  const cluster = mkCluster(0, "use oldApi everywhere");
  const budgetProvider: ModelProvider = {
    spentUsd: () => 5,
    async complete<T>(): Promise<T> {
      throw new BudgetExceededError(5, 5);
    },
  };

  await expect(
    reconcileClusters([cluster], [], emptyPatterns, {
      provider: budgetProvider,
      git: realGit,
      repoPath: await buildFixtureRepo(),
      now,
    }),
  ).rejects.toBeInstanceOf(BudgetExceededError);
});

// ---- Fix 6: contestedWith pairing on 3b outcomes ---------------------------

test("Fix 6: both-contested (>=threshold) 3b outcome sets contestedWith to each other's id", async () => {
  const c0 = mkCluster(0, "use tabs", { evidence: [ev({ pr: 1 })] });
  const c1 = mkCluster(1, "use spaces", { evidence: [ev({ pr: 2 })] });
  const draft: Draft = {
    proposals: [
      { clusterId: 0, proposedVerdict: "corroborated" },
      { clusterId: 1, proposedVerdict: "corroborated" },
    ],
  };
  const { p } = fakeProvider(draft);

  const rules = await reconcileClusters([c0, c1], [[0, 1]], emptyPatterns, {
    provider: p,
    git: realGit,
    repoPath: await buildFixtureRepo(),
    now,
  });

  const a = rules.find((r) => r.id === 0)!;
  const b = rules.find((r) => r.id === 1)!;
  expect(a.contestedWith).toBe(1);
  expect(b.contestedWith).toBe(0);
});

test("Fix 6: sticky 3a-drags-3b outcome also sets contestedWith on both sides", async () => {
  const repo = await buildFixtureRepo();
  const cA = mkCluster(0, "use oldApi everywhere", {
    evidence: [ev({ pr: 1, createdAt: "2026-06-15T00:00:00Z" })],
  });
  const cB = mkCluster(1, "never use oldApi", {
    polarity: "proscriptive",
    evidence: [ev({ pr: 2 })],
  });
  const draft: Draft = {
    proposals: [
      { clusterId: 0, proposedVerdict: "corroborated", probeToken: "oldApi", probeExpectation: "presence-supports" },
      { clusterId: 1, proposedVerdict: "corroborated" },
    ],
  };
  const { p } = fakeProvider(draft);

  const rules = await reconcileClusters([cA, cB], [[0, 1]], emptyPatterns, {
    provider: p,
    git: realGit,
    repoPath: repo,
    now,
  });

  const a = rules.find((r) => r.id === 0)!;
  const b = rules.find((r) => r.id === 1)!;
  expect(a.contestedWith).toBe(1);
  expect(b.contestedWith).toBe(0);
});

test("Fix 6: a 3a-only contested rule (no conflict pair involved) never gets contestedWith", async () => {
  const repo = await buildFixtureRepo();
  const cluster = mkCluster(0, "use oldApi everywhere", {
    evidence: [ev({ createdAt: "2026-06-15T00:00:00Z" })],
  });
  const draft: Draft = {
    proposals: [
      { clusterId: 0, proposedVerdict: "corroborated", probeToken: "oldApi", probeExpectation: "presence-supports" },
    ],
  };
  const { p } = fakeProvider(draft);

  const [rule] = await reconcileClusters([cluster], [], emptyPatterns, {
    provider: p,
    git: realGit,
    repoPath: repo,
    now,
  });

  expect(rule!.verdict).toBe("contested");
  expect(rule!.contestedWith).toBeUndefined();
});

// ---- Behavior 6: mergeCodeOnlyPatterns ------------------------------------

test("mergeCodeOnlyPatterns appends a synthetic rule only for patterns not covered by any cluster statement", () => {
  const rules: ReconciledRule[] = [
    {
      id: 0,
      statement: "Always use newApi across all new modules",
      category: "architecture",
      polarity: "prescriptive",
      scope: [],
      evidence: [],
      exemplars: [],
      verdict: "corroborated",
    },
  ];
  const patterns: PatternsModel = {
    areas: [],
    patterns: [
      { statement: "Use newApi for all new modules", scope: ["src"], exemplars: ["src/a.ts"], confidence: 0.9 },
      { statement: "Prefer composition over inheritance", scope: [], exemplars: ["src/b.ts"], confidence: 0.5 },
    ],
    migrations: [],
    meta: { languages: [], frameworks: [], tooling: [] },
  };

  const merged = mergeCodeOnlyPatterns(rules, patterns);

  expect(merged).toHaveLength(2); // exactly one synthetic rule appended
  const synthetic = merged.find((r) => r.id === "code-0")!;
  expect(synthetic).toBeDefined();
  expect(synthetic.statement).toBe("Prefer composition over inheritance");
  expect(synthetic.verdict).toBe("corroborated");
  expect(synthetic.evidence).toEqual([]);
  expect(synthetic.exemplars).toEqual(["src/b.ts"]);
  expect(synthetic.syntheticScore).toBeCloseTo(0.3 + 0.4 * 0.5, 5);
  expect(merged.some((r) => r.id === "code-1")).toBe(false); // "newApi" pattern was covered
});

// ---- Behavior 7: trendFor direct -------------------------------------------

test("trendFor computes head/recent/prior/trend directly from git (refactor target for verifyMigrations)", async () => {
  const repo = await buildFixtureRepo();
  const result = await trendFor(realGit, repo, "oldApi", now);
  expect(result.head).toBe(5);
  expect(result.trend).toBe("falling");
  expect(result.recent).toBe(1);
  expect(result.prior).toBe(2);
});
