import type { EvidenceRecord, Generality, Verdict } from "../schemas/provenance.js";
import { MONTH_MS } from "../util/time.js";
import { HIGH_AUTHORITY } from "./authority.js";
import { maintainerEvidence } from "./verify-evidence.js";

export const SCORING = {
  authority: { high: 1, contributor: 0.5, driveBy: 0.25 },
  recurrenceBase: 0.5,
  recurrencePerPr: 0.25,
  halfLifeMonths: 12,
  corroboration: {
    corroborated: 1,
    "trending-toward": 0.9,
    unobservable: 0.6,
    "trending-away": 0.25,
    "contradicted-stable": 0.1,
    contested: 0,
  } as Record<Verdict, number>,
} as const;

export const INCLUDE_THRESHOLD = 0.15;

export function authorityOf(evidence: EvidenceRecord[]): number {
  let max: number = SCORING.authority.driveBy;
  for (const e of evidence) {
    const w = !e.verified
      ? SCORING.authority.driveBy
      : HIGH_AUTHORITY.has(e.association)
        ? SCORING.authority.high
        : e.association === "CONTRIBUTOR"
          ? SCORING.authority.contributor
          : SCORING.authority.driveBy;
    if (w > max) max = w;
  }
  return max;
}

export function recurrenceOf(evidence: EvidenceRecord[]): number {
  const prs = new Set(evidence.filter((e) => e.verified).map((e) => e.pr));
  return Math.min(1, SCORING.recurrenceBase + SCORING.recurrencePerPr * Math.max(0, prs.size - 1));
}

export function recencyOf(evidence: EvidenceRecord[], now: number): number {
  // Only VERIFIED evidence may drive recency: unverified entries keep the model's
  // claimed createdAt (verification never corrected it), so counting them would let
  // a fabricated "dated today" entry reset the decay clock — the one spoofable
  // scoring factor authority/recurrence already guard against. Unverified-only
  // rules get recency 1, which is harmless: their score is already capped at
  // drive-by authority (0.25) x recurrence (0.5) = 0.125 < INCLUDE_THRESHOLD.
  // Unparseable createdAt values (garbage/corrupted dates) must never poison the
  // max: Math.max(0, NaN, ...) === NaN, which would propagate into scoreRule and
  // crash every downstream sort/threshold check. Filter them out too, then treat
  // "nothing left" the same as "no dated evidence" (synthetic rules) — no decay.
  const times = evidence
    .filter((e) => e.verified)
    .map((e) => new Date(e.createdAt).getTime())
    .filter((t) => !Number.isNaN(t));
  const newest = Math.max(0, ...times);
  if (newest === 0) return 1; // no dated evidence (synthetic rules) — no decay
  const ageMonths = Math.max(0, (now - newest) / MONTH_MS);
  return 2 ** (-ageMonths / SCORING.halfLifeMonths);
}

export function corroborationOf(verdict: Verdict): number {
  return SCORING.corroboration[verdict];
}

// Recurrence-floor gate (spec v0.3 Task 1): distinct from the score threshold below.
// A rule backed by a single low-authority PR is exactly the "single-PR trivia" the
// ink acceptance run flagged (e.g. "showcase entries need 100+ stars") — it can still
// clear INCLUDE_THRESHOLD on authority*recurrence*recency alone, so the floor has to
// be checked as its own gate, not folded into the threshold comparison.
export const RECURRENCE_FLOOR_MIN_PRS = 2;

// Only VERIFIED evidence counts for both the distinct-PR count and the
// maintainer-tier check — same spoof-resistance principle as authorityOf/recurrenceOf:
// an unverified entry's claimed PR number or association is model-asserted and was
// never corroborated against the actual PR, so it must never be able to buy a rule's
// way past the floor.
export function failsRecurrenceFloor(evidence: EvidenceRecord[]): boolean {
  const distinctPrs = new Set(evidence.filter((e) => e.verified).map((e) => e.pr)).size;
  const hasMaintainerEvidence = evidence.some((e) => e.verified && HIGH_AUTHORITY.has(e.association));
  return distinctPrs < RECURRENCE_FLOOR_MIN_PRS && !hasMaintainerEvidence;
}

// Generality-scoped scoring penalty (spec v0.3 Task 2): a rule that only matters
// for one specific function/file/internal shouldn't stand at the same weight as a
// repo-wide norm — the ink acceptance run elevated one-off bug-fix narratives
// (rules naming a particular internal helper) to the same standing as genuine
// conventions. Exported so tests can assert the exact multipliers directly.
export const GENERALITY_MULTIPLIER: Record<Generality, number> = {
  "repo-wide": 1.0,
  area: 0.85,
  "site-specific": 0.5,
};

// Missing/absent tag (old cached paths predating this field, code-only synthetic
// rules from mergeCodeOnlyPatterns, or a cluster orphaned with no draft group to
// source a tag from) is treated as "repo-wide" — no penalty. This is the
// back-compat default: only an explicit area/site-specific tag can reduce a score.
function generalityMultiplierOf(generality: Generality | undefined): number {
  return GENERALITY_MULTIPLIER[generality ?? "repo-wide"];
}

export function scoreRule(evidence: EvidenceRecord[], verdict: Verdict, now: number, generality?: Generality): number {
  const generalityWeight = generalityMultiplierOf(generality);
  if (verdict === "unobservable") {
    // Spec §6.3: keep iff authority × recurrence clears threshold. Recency is
    // deliberately omitted here — process norms (e.g. "PRs need two approvals")
    // aren't re-corroborated by code activity, so time-decay would wrongly kill
    // an otherwise-stable norm just because nobody re-typed it recently.
    return authorityOf(evidence) * recurrenceOf(evidence) * corroborationOf(verdict) * generalityWeight;
  }
  return (
    authorityOf(evidence) * recurrenceOf(evidence) * recencyOf(evidence, now) * corroborationOf(verdict) * generalityWeight
  );
}

// Order of the rendered doc and of the maxRules cut (issue #29), best first. Kept apart
// from the score, which stays 0..1 for the include and contested thresholds, stops
// counting at 3 PRs, and lets outsiders raise a rule's recurrence and recency.
//   - Rules a maintainer stated, and patterns found in the code, come before every rule
//     only outsiders stated, however often those repeat it.
//   - Among them only the maintainers' own evidence counts, raised by the number of
//     distinct PRs and maintainers. A rule from one of each ranks at its plain score.
export function rankOf(
  rule: { statement: string; evidence: EvidenceRecord[]; verdict: Verdict; generality?: Generality; syntheticScore?: number },
  now: number,
): number {
  const trusted = maintainerEvidence(rule);
  if (trusted.length === 0) {
    // An outsider-only score is at most 0.5 (contributor authority), so 1 is above them all.
    return rule.syntheticScore === undefined
      ? scoreRule(rule.evidence, rule.verdict, now, rule.generality)
      : 1 + rule.syntheticScore;
  }
  const prs = new Set(trusted.map((e) => e.pr)).size;
  const maintainers = new Set(trusted.map((e) => e.author)).size;
  const score = Math.max(rule.syntheticScore ?? 0, scoreRule(trusted, rule.verdict, now, rule.generality));
  return 1 + score * (1 + Math.log2(prs * maintainers));
}
