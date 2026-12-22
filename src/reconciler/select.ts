import { z } from "zod";
import { BudgetExceededError, type ModelProvider } from "../model/provider.js";
import type { PatternsModel } from "../schemas/patterns-model.js";
import type { RuleRecord } from "../schemas/provenance.js";
import { UNTRUSTED_DATA_RULE, untrustedFence } from "../util/untrusted.js";

export const DocPlanSchema = z.object({
  title: z.string().min(1),
  overview: z.string(),
  sections: z.array(z.object({ heading: z.string().min(1), ruleIds: z.array(z.string()) })),
  perArea: z.boolean(),
});
export type DocPlan = z.infer<typeof DocPlanSchema>;
type DocPlanSection = DocPlan["sections"][number];

const SYSTEM = `You plan the structure of a generated engineering-conventions document. You are
given the intent the document must serve, the repo's areas, and a list of corroborated rules.
Choose a title and an overview paragraph whose voice fits the intent. Group the rules into 3-7
sections ordered by usefulness to the intent, listing each section's ruleIds in the order they
should appear. Set perArea to true only if the areas' stacks or concerns genuinely diverge enough
to warrant per-area sections; otherwise false. Respond with ONLY JSON matching the schema.

${UNTRUSTED_DATA_RULE}`;

const OTHER_CONVENTIONS_HEADING = "Other conventions";
const LINE_BUDGET = 400;
const HEADER_LINES = 6;
const SECTION_OVERHEAD_LINES = 3;

function buildPrompt(rules: RuleRecord[], intent: string, areas: PatternsModel["areas"]): string {
  const areaLines = areas.map((a) => `${a.path} (${a.stack.join("/")}, ${a.recencyScore})`);
  const ruleLines = rules.map((r) => `[${r.id}] ${r.statement} (${r.score}, ${r.verdict}, ${r.category})`);
  return [`intent: ${intent}`, "", "areas:", ...areaLines, "", "rules:", untrustedFence()(ruleLines.join("\n"))].join("\n");
}

function dropUnknownAndDuplicates(sections: DocPlanSection[], knownIds: Set<string>): { sections: DocPlanSection[]; seen: Set<string> } {
  const seen = new Set<string>();
  const cleaned = sections
    .map((s) => ({
      heading: s.heading,
      ruleIds: s.ruleIds.filter((id) => {
        if (!knownIds.has(id)) return false;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      }),
    }))
    .filter((s) => s.ruleIds.length > 0);
  return { sections: cleaned, seen };
}

// The rules are already ranked and capped at output.maxRules, so every one the model left
// out goes back in; trimToBudget makes any cut that is still needed.
function rescueOmitted(sections: DocPlanSection[], rules: RuleRecord[], seen: Set<string>): DocPlanSection[] {
  const rescued = rules.filter((r) => !seen.has(r.id));
  if (rescued.length === 0) return sections;

  const out = sections.map((s) => ({ heading: s.heading, ruleIds: [...s.ruleIds] }));
  const existing = out.find((s) => s.heading === OTHER_CONVENTIONS_HEADING);
  if (existing) {
    existing.ruleIds.push(...rescued.map((r) => r.id));
  } else {
    out.push({ heading: OTHER_CONVENTIONS_HEADING, ruleIds: rescued.map((r) => r.id) });
  }
  return out;
}

function estimateLines(sections: DocPlanSection[]): number {
  return HEADER_LINES + sections.reduce((sum, s) => sum + SECTION_OVERHEAD_LINES + s.ruleIds.length, 0);
}

function trimToBudget(sections: DocPlanSection[], rules: RuleRecord[]): DocPlanSection[] {
  const position = new Map(rules.map((r, i) => [r.id, i]));
  let current = sections.map((s) => ({ heading: s.heading, ruleIds: [...s.ruleIds] }));

  while (estimateLines(current) > LINE_BUDGET) {
    let largestIndex = -1;
    let largestSize = -1;
    for (let i = 0; i < current.length; i++) {
      const size = current[i]!.ruleIds.length;
      if (size > largestSize) {
        largestSize = size;
        largestIndex = i;
      }
    }
    if (largestIndex === -1 || largestSize <= 0) break; // nothing left to trim; terminates the loop

    const section = current[largestIndex]!;
    let lowestIndex = -1;
    let lowestPosition = -1;
    for (let i = 0; i < section.ruleIds.length; i++) {
      const p = position.get(section.ruleIds[i]!)!;
      if (p > lowestPosition) {
        lowestPosition = p;
        lowestIndex = i;
      }
    }
    section.ruleIds.splice(lowestIndex, 1);
    current = current.filter((s) => s.ruleIds.length > 0);
  }

  return current;
}

function enforce(draft: DocPlan, rules: RuleRecord[]): DocPlan {
  const knownIds = new Set(rules.map((r) => r.id));

  const { sections: deduped, seen } = dropUnknownAndDuplicates(draft.sections, knownIds);
  const rescued = rescueOmitted(deduped, rules, seen);

  return { ...draft, sections: trimToBudget(rescued, rules) };
}

// Deterministic degradation, mirroring cluster/reconcile: if the model is unavailable at this
// last step, emit a single best-ranked-first section rather than failing after all the expensive work.
function fallbackDraft(rules: RuleRecord[]): DocPlan {
  const ruleIds = rules.map((r) => r.id);
  return {
    title: "Project conventions",
    overview: "",
    sections: [{ heading: "Conventions", ruleIds }],
    perArea: false,
  };
}

/** `rules` must be best-ranked first: the fallback plan and the line-budget trim go by that order. */
export async function planDoc(
  rules: RuleRecord[],
  intent: string,
  areas: PatternsModel["areas"],
  provider: ModelProvider,
  warnings?: string[],
): Promise<DocPlan> {
  let draft: DocPlan;
  try {
    draft = await provider.complete({
      system: SYSTEM,
      prompt: buildPrompt(rules, intent, areas),
      schema: DocPlanSchema,
      maxTokens: 4096,
    });
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
    warnings?.push(`plan fallback: ${err instanceof Error ? err.message : String(err)}`);
    draft = fallbackDraft(rules);
  }

  return enforce(draft, rules);
}
