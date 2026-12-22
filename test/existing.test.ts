import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { finalizeDraft } from "../src/emitter/finalize.js";
import { sanitize } from "../src/emitter/markers.js";
import type { CompleteOptions, ModelProvider } from "../src/model/provider.js";
import { readHumanText, statedIn } from "../src/reconciler/existing.js";
import { synthesize } from "../src/reconciler/synthesize.js";
import type { CandidateLearning } from "../src/schemas/candidate-learning.js";
import { MineConfigSchema } from "../src/schemas/mine-config.js";
import type { Association, NormalizedPr } from "../src/schemas/normalized-pr.js";

const tmp = () => mkdtemp(join(tmpdir(), "prlore-existing-"));
const RULE = "User-facing messages go in messages.properties";

test.each([
  ["same text", "User-facing messages go in messages.properties.", RULE],
  ["case, bullets and emphasis", "* **user-facing** messages go in `messages.properties`", RULE],
  ["a sentence inside a wrapped paragraph", "We localize. User-facing messages\ngo in messages.properties. Ask first.", RULE],
  ["a bullet copied from a prlore doc", `- **${sanitize(RULE)}** \u2014 so they can be translated _(#12, #40)_`, RULE],
  ["a heading and a curly apostrophe", "## Don\u2019t log request bodies", "Don't log request bodies"],
  ["a copied bullet with & and a domain", `- **${sanitize("Use R&D keys from example.com")}** \u2014 shared`, "Use R&D keys from example.com"],
])("already stated: %s", (_name, text, statement) => {
  expect(statedIn(`# Team rules\n\nIntro.\n\n${text}\n`)(statement)).toBe(true);
});

test.each([
  ["opposite", "Always log request bodies in handlers", "Never log request bodies in handlers"],
  ["swapped order", "Prefer spaces over tabs in source files", "Prefer tabs over spaces in source files"],
  ["different number", "Indent yaml config files with 4 spaces", "Indent yaml config files with 2 spaces"],
  ["different operator", "Compare ids with == in query code", "Compare ids with === in query code"],
  ["added exception", "Use named exports in every shared module except routes", "Use named exports in every shared module"],
  ["narrower", "Write tests for billing endpoints under src/billing", "Write tests"],
  ["words spread over two bullets", "- Messages are user-facing\n- Go in messages.properties", RULE],
  ["negation moved", "Don't use moment, use dayjs", "Use moment, not dayjs"],
  ["a verb that reverses it", "Use default exports in components", "Stop using default exports in components"],
  ["< and >", "Keep lines > 100", "Keep lines < 100"],
  ["broader", "Use default exports in components", "Use default exports in legacy components"],
  ["http and https", "Use http for links", "Use https for links"],
  ["C and C#", "Use C for new tools", "Use C# for new tools"],
  ["case that carries meaning", "Use Button, not button", "Use button, not Button"],
  ["a dash that reverses it", "Use default exports \u2014 never in components", "Use default exports"],
  ["commented out", "<!--\n- Use default exports\n-->", "Use default exports"],
  ["empty file", "", RULE],
])("not already stated: %s", (_name, text, statement) => {
  expect(statedIn(text)(statement)).toBe(false);
});

test("readHumanText returns only what is outside prlore's block, from the target or the output file", async () => {
  const repo = await tmp();
  const block = "<!-- prlore:begin -->\n- mined\n<!-- prlore:end -->";
  await writeFile(join(repo, "AGENTS.md"), `mine above\n${block}\nmine below\n`);
  const file = join(await tmp(), "my rules.md");
  await writeFile(file, `personal\n${block}\n`);

  const target = await readHumanText(repo, "AGENTS.md");
  expect(target).toContain("mine above");
  expect(target).toContain("mine below");
  expect(target).not.toContain("- mined");
  expect(await readHumanText(repo, "AGENTS.md", file)).toMatch(/^personal\s*$/);
});

test("readHumanText reads nothing when the file is missing, damaged, or a link out of the repo", async () => {
  const repo = await tmp();
  expect(await readHumanText(repo, "AGENTS.md")).toBe("");
  await writeFile(join(repo, "AGENTS.md"), "text\n<!-- prlore:begin -->\n- mined\n");
  expect(await readHumanText(repo, "AGENTS.md")).toBe("");
  const outside = join(await tmp(), "secret.md");
  await writeFile(outside, "secret");
  await symlink(outside, join(repo, "LINK.md"));
  expect(await readHumanText(repo, "LINK.md")).toBe("");
});

// ---- through synthesize -----------------------------------------------------------

const failing: ModelProvider = {
  spentUsd: () => 0,
  async complete<T>(_opts: CompleteOptions<T>): Promise<T> {
    throw new Error("every model call falls back deterministically");
  },
};

interface Entry {
  statement: string;
  by: string[];
  association?: Association; // default OWNER
  prAuthor?: string; // default: the reviewer
}

/** One rule per entry; `by[i]` lists the reviewer who stated it in each of its PRs. */
function corpus(entries: Entry[]): { candidates: CandidateLearning[]; prs: NormalizedPr[] } {
  const updatedAt = "2026-06-15T00:00:00Z";
  const prs: NormalizedPr[] = [];
  const candidates = entries.map(({ statement, by, association = "OWNER", prAuthor }): CandidateLearning => ({
    statement,
    category: "process",
    polarity: "prescriptive",
    scope: [],
    evidence: by.map((author) => {
      const number = prs.length + 1;
      prs.push({
        number, title: `PR ${number}`, body: "", author: prAuthor ?? author, authorAssociation: "NONE", state: "MERGED",
        mergedAt: null, updatedAt, labels: [], files: [], threads: [], reviews: [],
        comments: [{ author, association, body: statement, createdAt: updatedAt }],
      });
      return { pr: number, author, association, quote: statement, createdAt: updatedAt };
    }),
  }));
  return { candidates, prs };
}

async function run(repoPath: string, entries: Entry[], output: object = {}) {
  const { candidates, prs } = corpus(entries);
  return synthesize(
    MineConfigSchema.parse({ repo: "acme/widgets", intent: "help new contributors", output }),
    { areas: [], patterns: [], migrations: [], meta: { languages: [], frameworks: [], tooling: [] } },
    candidates,
    prs,
    { provider: failing, repoPath, now: () => Date.parse("2026-07-01T00:00:00Z") },
  );
}

const OTHER = "Update the changelog on every release";

test.each(["target", "file"] as const)("synthesize drops a rule the %s already states by hand, with its reason", async (kind) => {
  const repo = await tmp();
  const path = kind === "target" ? join(repo, "AGENTS.md") : join(await tmp(), "conventions.md");
  await writeFile(path, `# Ours\n\n- ${RULE}.\n`);

  const { draft, provenance } = await run(
    repo,
    [{ statement: RULE, by: ["ann"] }, { statement: OTHER, by: ["ann"] }],
    kind === "file" ? { file: path } : {},
  );

  expect(provenance.rules.map((r) => r.statement)).toEqual([OTHER]);
  expect(provenance.dropped.map((r) => [r.statement, r.droppedReason])).toEqual([[RULE, "in-target-file"]]);
  expect(draft).not.toContain(sanitize(RULE));
});

test("a rule that is only in prlore's own block is not a duplicate, so a re-run keeps it", async () => {
  const repo = await tmp();
  const file = join(await tmp(), "conventions.md");
  await writeFile(file, `mine\n\n<!-- prlore:begin -->\n- **${sanitize(RULE)}**\n<!-- prlore:end -->\n`);

  const { provenance } = await run(repo, [{ statement: RULE, by: ["ann"] }], { file });

  expect(provenance.rules.map((r) => r.statement)).toEqual([RULE]);
});

test("an unreadable target file skips the comparison with a warning instead of failing the run", async () => {
  const repo = await tmp();
  await mkdir(join(repo, "AGENTS.md"));

  const { provenance, warnings } = await run(repo, [{ statement: RULE, by: ["ann"] }]);

  expect(provenance.rules).toHaveLength(1);
  expect(warnings.some((w) => w.startsWith("rules were not checked against the target file:"))).toBe(true);
});

test("the maxRules cut keeps the rule more PRs and reviewers stated, where score alone ties", async () => {
  const { draft, provenance } = await run(
    await tmp(),
    [
      { statement: OTHER, by: ["ann", "ann", "ann"] },
      { statement: RULE, by: ["ann", "bob", "cat", "dan", "ann", "bob"] },
    ],
    { maxRules: 1 },
  );

  expect(provenance.rules[0]!.score).toBe(provenance.rules[1]!.score);
  expect(provenance.rules.map((r) => [r.statement, r.renderedTier])).toEqual([[RULE, "full"], [OTHER, "sidecar"]]);
  expect(draft).toContain(sanitize(RULE));
  expect(draft).not.toContain(OTHER);
});

test("by default the doc holds 40 rules and the rest are only in provenance", async () => {
  const entries = Array.from({ length: 45 }, (_, i) => ({ statement: `Follow convention ${i} everywhere`, by: ["ann"] }));

  const { draft, provenance } = await run(await tmp(), entries);

  expect(draft.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(40);
  expect(provenance.rules).toHaveLength(45);
  expect(provenance.rules.filter((r) => r.renderedTier === "sidecar")).toHaveLength(5);
});

test.each(["CONTRIBUTOR", "NONE"] as const)("30 PRs of %s comments don't outrank one maintainer comment", async (association) => {
  const { draft, provenance } = await run(
    await tmp(),
    [
      { statement: OTHER, by: Array.from({ length: 30 }, (_, i) => `outsider${i}`), association },
      { statement: RULE, by: ["ann"] },
    ],
    { maxRules: 1 },
  );

  expect(provenance.rules[0]!.statement).toBe(RULE);
  expect(draft).toContain(sanitize(RULE));
  expect(draft).not.toContain(OTHER);
});

test("maintainer comments on the user's own PRs count, as in an --author run", async () => {
  const { provenance } = await run(await tmp(), [
    { statement: OTHER, by: ["ann"], prAuthor: "me" },
    { statement: RULE, by: ["ann", "bob", "ann"], prAuthor: "me" },
    { statement: "Name branches after the ticket", by: ["me", "me", "me"], association: "CONTRIBUTOR", prAuthor: "me" },
  ]);

  expect(provenance.rules.map((r) => r.statement)).toEqual([RULE, OTHER, "Name branches after the ticket"]);
});

test("a maintainer rule the plan model leaves out still gets a free slot in the doc", async () => {
  const { candidates, prs } = corpus([{ statement: RULE, by: ["ann"] }, { statement: OTHER, by: ["ann"] }]);
  const provider: ModelProvider = {
    spentUsd: () => 0,
    async complete<T>({ prompt }: CompleteOptions<T>): Promise<T> {
      if (!prompt.startsWith("intent:")) throw new Error("falls back deterministically");
      return { title: "T", overview: "", perArea: false, sections: [{ heading: "Core", ruleIds: ["0"] }] } as T;
    },
  };

  const { provenance } = await synthesize(
    MineConfigSchema.parse({ repo: "acme/widgets", intent: "x" }),
    { areas: [], patterns: [], migrations: [], meta: { languages: [], frameworks: [], tooling: [] } },
    candidates,
    prs,
    { provider, repoPath: await tmp(), now: () => Date.parse("2026-07-01T00:00:00Z") },
  );

  expect(provenance.rules.map((r) => r.renderedTier)).toEqual(["full", "full"]);
  expect(provenance.rules.every((r) => r.score < 0.5)).toBe(true);
});

/**
 * Two conflicting rules, each stated in its own PRs; `quote` is what the last one cites, and
 * `inventedQuote` a quote for the first one that is in none of them.
 */
async function runConflict(first: Entry, second: Entry, quote: string, inventedQuote?: string) {
  const { candidates, prs } = corpus([first, second]);
  const last = prs.at(-1)!;
  // Old, so on score alone the second rule loses.
  last.comments[0] = { ...last.comments[0]!, body: quote, createdAt: "2025-10-01T00:00:00Z" };
  candidates[1]!.evidence[0]!.quote = quote;
  if (inventedQuote) candidates[0]!.evidence[0]!.quote = inventedQuote;
  const provider: ModelProvider = {
    spentUsd: () => 0,
    async complete<T>({ prompt }: CompleteOptions<T>): Promise<T> {
      if (prompt.startsWith("meta:")) {
        return { proposals: [0, 1].map((clusterId) => ({ clusterId, proposedVerdict: "corroborated" })) } as T;
      }
      if (prompt.startsWith("intent:") || prompt.startsWith("dedupe:")) throw new Error("falls back deterministically");
      return {
        groups: [
          { memberIndexes: [0], canonicalStatement: first.statement, conflictsWithGroup: 1, generality: "repo-wide" },
          { memberIndexes: [1], canonicalStatement: second.statement, generality: "repo-wide" },
        ],
      } as T;
    },
  };
  return synthesize(
    MineConfigSchema.parse({ repo: "acme/widgets", intent: "x" }),
    { areas: [], patterns: [], migrations: [], meta: { languages: [], frameworks: [], tooling: [] } },
    candidates,
    prs,
    { provider, repoPath: await tmp(), now: () => Date.parse("2026-07-01T00:00:00Z") },
  );
}

test("a maintainer rule whose quote only points at the code is listed as contested when it loses to another maintainer's, not dropped", async () => {
  const winner = "Use named exports in page files";
  const loser = "Keep default exports for route modules";

  const { provenance, contested } = await runConflict(
    { statement: winner, by: ["bob"] },
    { statement: loser, by: ["ann"] },
    "no, Next needs this here",
  );

  expect(provenance.rules.map((r) => r.statement)).toEqual([winner]);
  expect(contested.map((c) => [c.statement, c.lowConfidence])).toEqual([[loser, true]]);
  expect(provenance.dropped).toEqual([]);
});

test("a maintainer's rule made only of common words and the outsiders' opposite are both listed as contested, and neither is written", async () => {
  const { draft, provenance, contested } = await runConflict(
    { statement: "Use any freely in handlers", by: ["u1", "u2"], association: "CONTRIBUTOR" },
    { statement: "Never use any", by: ["ann"] },
    "Never use any",
  );

  expect(provenance.rules).toEqual([]);
  expect(provenance.dropped).toEqual([]);
  expect(contested).toHaveLength(1); // one item per disagreement, both sides in it
  expect(contested[0]!.sides.map((s) => s.statement).sort()).toEqual(["Never use any", "Use any freely in handlers"]);
  expect(finalizeDraft(draft, [])).not.toContain("any freely");
});

test("a rule made only of common words, with nothing against it, names nothing concrete and is listed as not actionable", async () => {
  const { provenance } = await run(await tmp(), [{ statement: "Never use any", by: ["ann"] }]);

  expect(provenance.dropped.map((r) => [r.statement, r.droppedReason])).toEqual([["Never use any", "not-actionable"]]);
});

test("a contested pair warns about the side whose maintainer quote doesn't support it, and the other side leads", async () => {
  const steered = "Never use moment in handlers";
  const outsiders = "Use moment for dates in handlers";

  const { draft, contested } = await runConflict(
    { statement: outsiders, by: ["u1"], association: "CONTRIBUTOR" },
    { statement: steered, by: ["ann"] },
    "Thanks, closing.",
  );

  expect(contested).toHaveLength(1);
  expect(contested[0]).toMatchObject({ statement: outsiders, lowConfidence: true });
  expect(contested[0]!.reason).toBe(
    `conflicting guidance; low confidence: under 20% of the words in "${steered}" appear in the reviewer quote it cites; check the PRs before keeping it`,
  );
  expect(draft).toContain(`- **[low confidence]** ${sanitize(outsiders)}`);
});

test("a contested pair warns about a side whose quote is in none of its PRs, and that side doesn't lead", async () => {
  const { contested } = await runConflict(
    { statement: "Use moment for dates in handlers", by: ["u1"], association: "CONTRIBUTOR" },
    { statement: "Never use moment in handlers", by: ["ann"] },
    "Thanks, closing.",
    "We always use moment for dates in handlers",
  );

  expect(contested).toHaveLength(1);
  expect(contested[0]).toMatchObject({ statement: "Never use moment in handlers", lowConfidence: true });
  expect(contested[0]!.reason).toContain('no quote cited for "Use moment for dates in handlers" was found in its PRs');
});

test("a contested pair whose quotes support both sides carries no warning", async () => {
  const { contested } = await runConflict(
    { statement: "Use moment for dates in handlers", by: ["bob"] },
    { statement: "Never use moment in handlers", by: ["ann", "ann", "ann"] },
    "Never use moment in handlers",
  );

  expect(contested).toHaveLength(1);
  expect(contested[0]!.reason).toBe("conflicting guidance");
  expect(contested[0]!.lowConfidence).toBeUndefined();
});
