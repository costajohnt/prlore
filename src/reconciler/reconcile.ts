import { z } from "zod";
import type { GitRunner } from "../analyzer/git.js";
import { trendFor } from "../analyzer/probes.js";
import { MAX_PATTERN_LENGTH, toUsableCheck, usableExtensions } from "../check/pattern.js";
import { BudgetExceededError, OutputTruncatedError, type ModelProvider } from "../model/provider.js";
import { inBatches } from "./batch.js";
import type { PatternsModel } from "../schemas/patterns-model.js";
import type { EvidenceRecord, RuleCheck, Verdict } from "../schemas/provenance.js";
import { MONTH_MS } from "../util/time.js";
import { HIGH_AUTHORITY } from "./authority.js";
import type { Cluster } from "./cluster.js";
import { scoreRule } from "./score.js";
import { UNTRUSTED_DATA_RULE, untrustedFence } from "../util/untrusted.js";
import { maintainerEvidence } from "./verify-evidence.js";

export type ReconciledRule = Omit<Cluster, "id"> & {
  id: number | string;
  verdict: Verdict;
  contestedReason?: string; // set iff verdict === "contested"
  // Set only for 3b conflict-pair contested outcomes: the OTHER rule's id in the
  // pair, so a downstream consumer (synthesize) can merge the two into one
  // ContestedItem with both sides instead of emitting two separate items for what
  // is really one disagreement. 3a-only contested rules (no conflicting cluster)
  // never get this set.
  contestedWith?: number | string;
  probeResult?: { token: string; head: number; recent: number; prior: number };
  check?: RuleCheck;
  exemplars: string[];
  syntheticScore?: number;
  // v0.3 Task 3: set by dedupe.ts when this rule is the KEPT member of a cross-bucket
  // merge — the absorbed rules' original ids, so provenance can record what was
  // folded in. Absent on every rule that wasn't a merge target.
  mergedFrom?: (number | string)[];
};

const ReconciliationDraftSchema = z.object({
  proposals: z.array(
    z.object({
      clusterId: z.number().int().min(0),
      proposedVerdict: z.enum(["corroborated", "trending-toward", "unobservable", "trending-away", "contradicted-stable"]),
      probeToken: z.string().trim().min(2).optional(), // a bare space would match every line
      probeExpectation: z.enum(["presence-supports", "presence-contradicts"]).optional(),
      // A wrong type here costs the rule its check, not the whole batch its verdicts. It
      // becomes an unusable value, so the check is reported as discarded; null is "no check".
      // ("?." because the schema hint calls catch with no context.)
      checkPattern: z.string().optional().catch((ctx) => (ctx?.input == null ? undefined : "")),
      checkExtensions: z.preprocess(
        (v) => (v === undefined || z.array(z.string()).safeParse(v).success ? v : []),
        z.array(z.string()).optional(),
      ),
    }),
  ),
});
type Proposal = z.infer<typeof ReconciliationDraftSchema>["proposals"][number];

// Proposals are independent per cluster, so reconcile runs in batches (audit 2026-11-07
// deep H2: one call over every cluster overflowed the 4096-token output cap).
export const RECONCILE_BATCH = 40;

// Starts the warning for a check that was proposed but can't be used. The rule itself is fine,
// so JobManager doesn't treat it as a model failure.
export const DISCARDED_CHECK = "check discarded";

const SYSTEM = `You review a set of proposed engineering conventions ("clusters") against a
summary of the repo's structural patterns model. For each cluster, propose a verdict: one of
corroborated, trending-toward, unobservable, trending-away, contradicted-stable. If the cluster's
claim concerns a specific token that can be searched for in the codebase (an API name, function,
import, config key, etc.), supply probeToken (the exact token to search for) and probeExpectation:
"presence-supports" if the token's presence in the code supports the claim, "presence-contradicts"
if the claim asserts the token should NOT appear.
If a single line of source code is enough to see that the convention was broken, also supply
checkPattern: a JavaScript regular expression, without slashes or flags and at most
${MAX_PATTERN_LENGTH} characters, that matches a line BREAKING the convention and no line that follows it; and
checkExtensions: the file extensions or whole file names it applies to, such as ["ts", "tsx"]
or ["Dockerfile"]. Leave checkPattern out
when the convention can't be judged from one line or ordinary code would match. Respond with ONLY JSON matching the schema.

${UNTRUSTED_DATA_RULE}`;

const CONTESTED_SCORE_THRESHOLD = 0.3;

function buildPrompt(clusters: Cluster[], patterns: PatternsModel): string {
  const metaLine = `meta: languages=${patterns.meta.languages.join(",")} frameworks=${patterns.meta.frameworks.join(",")} tooling=${patterns.meta.tooling.join(",")}`;
  const areaLines = patterns.areas.map((a) => `${a.path} (${a.stack.join("/")}, ${a.recencyScore})`);
  const patternLines = patterns.patterns.map((p) => `- ${p.statement}`);
  const migrationLines = patterns.migrations.map(
    (m) => `${m.from} -> ${m.to} (${m.status}, ${m.evidence.trend})`,
  );
  const clusterLines = clusters.map((c) => `[${c.id}] ${c.statement} (${c.polarity}, ${c.category})`);
  return [metaLine, ...areaLines, ...patternLines, ...migrationLines, "", untrustedFence()(clusterLines.join("\n"))].join("\n");
}

function citesMaintainer(rule: ReconciledRule): boolean {
  return rule.evidence.some((e) => e.verified && HIGH_AUTHORITY.has(e.association));
}

// Marks the losing side of a conflict as fading, which usually drops it. A rule whose
// maintainer quote doesn't support its wording ("no, Next needs this here") is left alone
// instead: it may be a real rule, and the low-confidence check will list it for a human.
function demote(rule: ReconciledRule): void {
  if (rule.verdict === "contested") return;
  if (citesMaintainer(rule) && maintainerEvidence(rule).length === 0) return;
  rule.verdict = "trending-away";
}

function hasRecentHighAuthorityEvidence(evidence: EvidenceRecord[], now: number): boolean {
  return evidence.some((e) => {
    if (!e.verified || !HIGH_AUTHORITY.has(e.association)) return false;
    const ageMs = now - new Date(e.createdAt).getTime();
    return ageMs <= 6 * MONTH_MS;
  });
}

async function applyProbeRule(
  git: GitRunner,
  repoPath: string,
  now: () => number,
  excludes: string[] | undefined,
  token: string,
  expectation: "presence-supports" | "presence-contradicts",
): Promise<{ verdict: Verdict; probeResult: { token: string; head: number; recent: number; prior: number } }> {
  const probe = await trendFor(git, repoPath, token, now, excludes);
  let verdict: Verdict;
  if (expectation === "presence-supports") {
    verdict = probe.head === 0 ? "contradicted-stable" : probe.trend === "falling" ? "trending-away" : "corroborated";
  } else {
    verdict = probe.head === 0 ? "corroborated" : probe.trend === "falling" ? "trending-toward" : "trending-away";
  }
  return {
    verdict,
    probeResult: { token, head: probe.head, recent: probe.recent, prior: probe.prior },
  };
}

export async function reconcileClusters(
  clusters: Cluster[],
  conflictPairs: [number, number][],
  patterns: PatternsModel,
  deps: {
    provider: ModelProvider;
    git: GitRunner;
    repoPath: string;
    now: () => number;
    excludes?: string[];
    /** Receives one entry per failed batch; that batch's clusters degrade to unobservable. */
    warnings?: string[];
    batchSize?: number;
  },
): Promise<ReconciledRule[]> {
  const { provider, git, repoPath, now, excludes, warnings } = deps;

  const proposals = await inBatches(clusters, deps.batchSize ?? RECONCILE_BATCH, async (batch) => {
    try {
      const draft = await provider.complete({
        system: SYSTEM,
        prompt: buildPrompt(batch, patterns),
        schema: ReconciliationDraftSchema,
        maxTokens: 4096,
      });
      // A proposal may only speak for a cluster this batch showed the model.
      const ids = new Set(batch.map((c) => c.id));
      return draft.proposals.filter((p) => ids.has(p.clusterId));
    } catch (err) {
      if (err instanceof BudgetExceededError || err instanceof OutputTruncatedError) throw err;
      warnings?.push(`reconcile fallback: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  });

  const proposalByCluster = new Map<number, Proposal>();
  for (const p of proposals) {
    if (!proposalByCluster.has(p.clusterId)) proposalByCluster.set(p.clusterId, p);
  }

  const rules: ReconciledRule[] = [];
  const ruleByClusterId = new Map<number, ReconciledRule>();

  for (const cluster of clusters) {
    const proposal = proposalByCluster.get(cluster.id);
    let verdict: Verdict;
    let probeResult: ReconciledRule["probeResult"];

    if (proposal?.probeToken) {
      const expectation = proposal.probeExpectation ?? "presence-supports";
      const result = await applyProbeRule(git, repoPath, now, excludes, proposal.probeToken, expectation);
      verdict = result.verdict;
      probeResult = result.probeResult;
    } else if (proposal && (proposal.proposedVerdict === "corroborated" || proposal.proposedVerdict === "unobservable")) {
      // No-probe rule: the model may only assert these two values without probe evidence;
      // any other proposal (or no proposal at all) demotes to "unobservable".
      verdict = proposal.proposedVerdict;
    } else {
      verdict = "unobservable";
    }

    // A check can fail a push, so an outsider's comment alone must not create one.
    const pattern = maintainerEvidence(cluster).length > 0 ? proposal?.checkPattern : undefined;
    const check = pattern === undefined ? null : toUsableCheck({ pattern, extensions: usableExtensions(proposal?.checkExtensions) });
    if (pattern !== undefined && !check) {
      warnings?.push(`${DISCARDED_CHECK} for rule ${cluster.id}: its pattern or its list of file types is unusable`);
    }
    const rule: ReconciledRule = {
      ...cluster,
      verdict,
      exemplars: [],
      ...(probeResult ? { probeResult } : {}),
      ...(check ? { check } : {}),
    };
    rules.push(rule);
    ruleByClusterId.set(cluster.id, rule);
  }

  // Contested overrides (code-only), run after the probe/no-probe rules above.
  // 3a: recent maintainer guidance contradicting a code-driven demotion → contested.
  for (const rule of rules) {
    if (rule.verdict !== "trending-away" && rule.verdict !== "contradicted-stable") continue;
    if (!hasRecentHighAuthorityEvidence(rule.evidence, now())) continue;
    rule.verdict = "contested";
    rule.contestedReason = "recent maintainer guidance contradicts code trend";
  }

  // 3b: conflicting-guidance pairs, scored on each side's CURRENT verdict.
  for (const [a, b] of conflictPairs) {
    const ruleA = ruleByClusterId.get(a);
    const ruleB = ruleByClusterId.get(b);
    if (!ruleA || !ruleB) continue;

    // Outsiders can't contest or outvote a maintainer: when only one side has maintainer
    // evidence, the other one loses, however many PRs repeat it.
    const trustedA = maintainerEvidence(ruleA);
    const trustedB = maintainerEvidence(ruleB);
    if (trustedA.length > 0 !== trustedB.length > 0) {
      demote(trustedA.length > 0 ? ruleB : ruleA);
      continue;
    }

    // Contested is sticky: a side already contested (3a) must never be silently
    // resolved by the score comparison — corroborationOf(contested)=0 would make
    // it lose every pairing. Instead the conflict drags the other side in too,
    // and the already-contested side keeps its existing contestedReason.
    // Same when only one side cites a maintainer, in a quote that doesn't support it (one
    // that does has won above): a human decides, not the number of outsiders.
    if (ruleA.verdict === "contested" || ruleB.verdict === "contested" || citesMaintainer(ruleA) !== citesMaintainer(ruleB)) {
      if (ruleA.verdict !== "contested") {
        ruleA.verdict = "contested";
        ruleA.contestedReason = "conflicting guidance";
      }
      if (ruleB.verdict !== "contested") {
        ruleB.verdict = "contested";
        ruleB.contestedReason = "conflicting guidance";
      }
      ruleA.contestedWith = ruleB.id;
      ruleB.contestedWith = ruleA.id;
      continue;
    }

    const scoreA = scoreRule(trustedA.length > 0 ? trustedA : ruleA.evidence, ruleA.verdict, now(), ruleA.generality);
    const scoreB = scoreRule(trustedB.length > 0 ? trustedB : ruleB.evidence, ruleB.verdict, now(), ruleB.generality);

    if (scoreA >= CONTESTED_SCORE_THRESHOLD && scoreB >= CONTESTED_SCORE_THRESHOLD) {
      ruleA.verdict = "contested";
      ruleA.contestedReason = "conflicting guidance";
      ruleB.verdict = "contested";
      ruleB.contestedReason = "conflicting guidance";
      ruleA.contestedWith = ruleB.id;
      ruleB.contestedWith = ruleA.id;
    } else if (scoreA === scoreB) {
      // Tie below threshold: both contested.
      ruleA.verdict = "contested";
      ruleA.contestedReason = "conflicting guidance";
      ruleB.verdict = "contested";
      ruleB.contestedReason = "conflicting guidance";
      ruleA.contestedWith = ruleB.id;
      ruleB.contestedWith = ruleA.id;
    } else {
      demote(scoreA < scoreB ? ruleA : ruleB);
    }
  }

  return rules;
}

const SIGNIFICANT_WORD_MIN_LENGTH = 5;

function significantWords(statement: string): Set<string> {
  const tokens = statement.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return new Set(tokens.filter((t) => t.length >= SIGNIFICANT_WORD_MIN_LENGTH));
}

export function mergeCodeOnlyPatterns(rules: ReconciledRule[], patterns: PatternsModel): ReconciledRule[] {
  const ruleWordSets = rules.map((r) => significantWords(r.statement));
  const synthetic: ReconciledRule[] = [];
  let n = 0;

  for (const pattern of patterns.patterns) {
    const patternWords = significantWords(pattern.statement);
    const covered = ruleWordSets.some((words) => {
      for (const w of patternWords) if (words.has(w)) return true;
      return false;
    });
    if (covered) continue;

    synthetic.push({
      id: `code-${n}`,
      statement: pattern.statement,
      category: "architecture",
      polarity: "prescriptive",
      scope: pattern.scope,
      evidence: [],
      exemplars: pattern.exemplars,
      verdict: "corroborated",
      syntheticScore: 0.3 + 0.4 * pattern.confidence,
    });
    n++;
  }

  return [...rules, ...synthetic];
}
