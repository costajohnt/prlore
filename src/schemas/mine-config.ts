import { isAbsolute } from "node:path";
import { z } from "zod";

// Budget for providers that bill per token. claude-cli has no default cap: its costs are
// API-price estimates against a subscription, so it is only capped when one is set.
export const DEFAULT_MAX_BUDGET_USD = 10;

export const MineConfigSchema = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/name"),
  baseUrl: z.string().url().default("https://api.github.com"),
  intent: z.string().min(1),
  focusAreas: z.array(z.string()).default([]),
  // Filters kept PRs down to these author logins, case-insensitive. Empty (the
  // default) applies no author filter — every PR that survives the existing
  // keep/drop rules (bot/LGTM stripping) is kept, matching pre-existing behavior.
  authors: z.array(z.string().min(1)).default([]),
  timeRange: z
    .object({
      since: z.string().datetime({ offset: true }).optional(),
      /** Set by `--days N`: the checkpoint identity hashes this instead of the clock-derived `since`. */
      days: z.number().positive().optional(),
      maxPrs: z.number().int().positive().default(1500),
    })
    .prefault({}),
  output: z
    .object({
      // A plain filename written at the repo root (and under .prlore/). Path
      // separators, "." / "..", and absolute paths are rejected so a target
      // can never point outside the checkout; emitDraft re-checks the
      // resolved paths independently.
      target: z
        .string()
        .min(1)
        .refine((t) => t !== "." && t !== ".." && !/[\\/]/.test(t) && !/^[A-Za-z]:/.test(t), {
          message: "target must be a plain filename (no path separators, '.', or '..')",
        })
        .default("AGENTS.md")
        .describe("File name at the repo root that gets a short pointer block; the mined doc itself always goes to .prlore/<target>"),
      // User-chosen and allowed outside the checkout, unlike target.
      file: z
        .string()
        .refine(isAbsolute, { message: "file must be an absolute path" })
        .optional()
        .describe(
          "Absolute path, inside or outside the repo, that gets the full mined doc in one managed block. Existing text in it is kept. Replaces target: no .prlore/<target> and no pointer block are written",
        ),
      layout: z.enum(["single", "per-area", "auto"]).default("auto"),
      citations: z.enum(["inline-light", "sidecar-only"]).default("inline-light"),
      // v0.3 Task 4: the top maxRules (by score, which is already the sort order
      // rules arrive in) render fully in their planned sections; anything beyond
      // the cap renders as a compact one-liner in a single trailing section
      // instead of being silently dropped. Positive-int only — "no cap" means
      // passing a large value, not 0 (see src/cli.ts's --max-rules validation).
      maxRules: z.number().int().positive().default(60),
    })
    .refine((o) => o.file === undefined || o.layout !== "per-area", {
      path: ["layout"],
      message: "per-area layout can't be combined with file, which holds the whole doc",
    })
    .prefault({}),
  model: z
    .object({
      // "auto" (the default) resolves to "anthropic" whenever ANTHROPIC_API_KEY is
      // set — which is every config that used to omit `provider` and get the old
      // "anthropic" default, since AnthropicProvider was never reachable without a
      // key anyway. So the observed behavior of every pre-existing config is
      // unchanged by this default flip; see selectProvider() in
      // src/model/select-provider.ts for the resolution logic and the "sampling"
      // hard-error, which still lives at the mine tool layer (src/server-tools.ts).
      provider: z
        .enum(["anthropic", "claude-cli", "sampling", "auto", "github-models", "ollama", "openai"])
        .default("auto"),
      model: z.string().optional(),
      baseUrl: z.string().url().optional(),
      maxBudgetUsd: z.number().positive().optional(),
    })
    .prefault({}),
});

export type MineConfig = z.infer<typeof MineConfigSchema>;
