import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { z, ZodError } from "zod";
import { checkedRules } from "./check/check.js";
import { emitDraft, EmitRefusedError, type EmitTarget } from "./emitter/emit.js";
import { finalizeDraft } from "./emitter/finalize.js";
import { stripControls } from "./emitter/markers.js";
import { confirmWriteQuestion, previewWrite } from "./emitter/mode.js";
import { JobManager, type JobDeps, type JobManagerApi } from "./jobs/manager.js";
import type { JobStatus } from "./jobs/registry.js";
import { MineConfigSchema, type MineConfig } from "./schemas/mine-config.js";

// Plan Task 3 contract (verbatim shape): every dependency the CLI touches is
// injected, so runMineCli is fully testable without a real terminal, GitHub
// token, model provider, or filesystem write. src/index.ts wires the real ones.
//
// `pollIntervalMs` is NOT part of the plan's literal CliDeps shape — it's this
// implementation's answer to the plan's open question ("keep the poll loop
// testable... your call, disclose"). Defaulting to 5000 (the spec's 5s interval)
// and letting tests override it to 0 collapses the inter-poll delay to nothing
// while still exercising the exact same poll-until-terminal loop a real 5-minute
// mining run drives, against a manager that returns a scripted status sequence.
export interface CliDeps {
  makeDeps: (config: MineConfig, ctx: { repoPath: string; stateDir: string }) => Promise<JobDeps>;
  manager?: JobManagerApi;
  stdout: Writable;
  stderr: Writable;
  confirm: (question: string) => Promise<boolean>;
  now?: () => number;
  pollIntervalMs?: number;
}

const DEFAULT_INTENT = "onboard an AI coding agent to contribute changes matching this repo's conventions";

// Used as the default intent when --author is given and --intent is not:
// mining only your own PRs is normally an OSS-contributor use case ("what did
// maintainers push back on across my PRs, and what should I stop repeating"),
// which is a different job than the general onboarding-intent default above.
const AUTHOR_DEFAULT_INTENT =
  "document the review feedback these authors received and the standing lessons, so future contributions don't repeat past mistakes";

export const USAGE = `usage: prlore mine <owner/repo> [options]

  --intent <text>           what the resulting doc should help with
                             (default: "${DEFAULT_INTENT}")
  --since <ISO-datetime>     only PRs updated at/after this timestamp
  --days <n>                 only PRs updated in the last <n> days
                             (--since and --days are mutually exclusive)
  --author <login>           only mine PRs authored by this login
                             (case-insensitive; repeat --author for multiple
                             logins). When set and --intent is not given, the
                             default intent switches to documenting the
                             review feedback these authors received.
  --budget <usd>             max USD to spend on model calls (default: 10;
                             no cap with claude-cli unless set)
  --model <id>                model id override
  --provider <anthropic|claude-cli|github-models|ollama|openai|auto>
                             which model backend to use (default: auto)
  --base-url <url>            base URL for --provider openai
                             (or OPENAI_BASE_URL); ignored by other providers
  --repo-path <path>         local checkout to mine against (default: cwd)
  --target <file>            output file name (default: AGENTS.md); the mined
                             doc goes to .prlore/<file> and <file> gets a
                             short pointer block
  --output-file <path>       put the full mined doc in this file instead, inside
                             or outside the repo; existing text is kept and
                             only prlore's own marked block is replaced
                             (--target and --output-file are mutually
                             exclusive)
  --max-rules <n>             most rules to put in the doc, best ranked first;
                             the rest are kept only in
                             .prlore/provenance.json (default: 40; must be a
                             positive integer)
  --yes                       skip the write confirmation prompt
  --dry-run                   preview only; never writes, even with --yes
`;

class CliUsageError extends Error {}

interface ParsedMineArgs {
  repoPath: string;
  yes: boolean;
  dryRun: boolean;
  configInput: Record<string, unknown>;
}

const PROVIDER_VALUES = ["anthropic", "claude-cli", "auto", "github-models", "ollama", "openai"] as const;

function parseMineArgs(argv: string[], now: () => number): ParsedMineArgs {
  let values: Record<string, string | boolean | string[] | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        intent: { type: "string" },
        since: { type: "string" },
        days: { type: "string" },
        author: { type: "string", multiple: true },
        budget: { type: "string" },
        model: { type: "string" },
        provider: { type: "string" },
        "base-url": { type: "string" },
        "repo-path": { type: "string" },
        target: { type: "string" },
        "output-file": { type: "string" },
        "max-rules": { type: "string" },
        yes: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
    }));
  } catch (err) {
    throw new CliUsageError(err instanceof Error ? err.message : String(err));
  }

  if (positionals.length !== 1) {
    throw new CliUsageError(
      `expected exactly one positional argument <owner/repo>, got ${positionals.length}`,
    );
  }
  const repo = positionals[0]!;

  if (values.since !== undefined && values.days !== undefined) {
    throw new CliUsageError("--since and --days are mutually exclusive");
  }

  let since: string | undefined = values.since as string | undefined;
  let daysInput: number | undefined;
  if (values.days !== undefined) {
    const days = Number(values.days);
    if (!Number.isFinite(days) || days <= 0) {
      throw new CliUsageError(`--days must be a positive number, got "${values.days as string}"`);
    }
    since = new Date(now() - days * 24 * 60 * 60 * 1000).toISOString();
    daysInput = days;
  }

  let maxBudgetUsd: number | undefined;
  if (values.budget !== undefined) {
    maxBudgetUsd = Number(values.budget);
    if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
      throw new CliUsageError(`--budget must be a positive number, got "${values.budget as string}"`);
    }
  }

  const provider = values.provider as string | undefined;
  if (provider !== undefined && !(PROVIDER_VALUES as readonly string[]).includes(provider)) {
    throw new CliUsageError(
      `--provider must be one of ${PROVIDER_VALUES.join(", ")} — got "${provider}"`,
    );
  }

  const baseUrl = values["base-url"] as string | undefined;

  const repoPath = (values["repo-path"] as string | undefined) ?? process.cwd();
  const target = (values.target as string | undefined) ?? "AGENTS.md";
  if (values.target !== undefined && values["output-file"] !== undefined) {
    throw new CliUsageError("--target and --output-file are mutually exclusive");
  }
  if (values["output-file"] === "") throw new CliUsageError("--output-file must not be empty");
  // Shells leave the ~ in --output-file=~/x alone, so expand it here.
  const file =
    values["output-file"] === undefined
      ? undefined
      : resolve((values["output-file"] as string).replace(/^~(?=\/)/, () => homedir()));
  const authors = (values.author as string[] | undefined) ?? [];

  let maxRules: number | undefined;
  if (values["max-rules"] !== undefined) {
    maxRules = Number(values["max-rules"]);
    if (!Number.isInteger(maxRules) || maxRules <= 0) {
      throw new CliUsageError(`--max-rules must be a positive integer, got "${values["max-rules"] as string}"`);
    }
  }

  // --author changes the default *intent* (not just the config's authors
  // filter) when --intent isn't given explicitly: mining only your own PRs
  // is normally the "lessons from maintainer feedback" use case, which reads
  // oddly with the generic onboarding-intent default.
  const intent =
    (values.intent as string | undefined) ?? (authors.length > 0 ? AUTHOR_DEFAULT_INTENT : DEFAULT_INTENT);

  return {
    repoPath,
    yes: (values.yes as boolean | undefined) ?? false,
    dryRun: (values["dry-run"] as boolean | undefined) ?? false,
    configInput: {
      repo,
      intent,
      authors,
      ...(since !== undefined ? { timeRange: { since, ...(daysInput !== undefined ? { days: daysInput } : {}) } } : {}),
      output: { target, ...(file !== undefined ? { file } : {}), ...(maxRules !== undefined ? { maxRules } : {}) },
      model: {
        ...(provider !== undefined ? { provider } : {}),
        ...(values.model !== undefined ? { model: values.model } : {}),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
      },
    },
  };
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTerminal(state: JobStatus["state"]): boolean {
  return state === "ready-for-preview" || state === "failed" || state === "cancelled";
}

function formatProgress(status: JobStatus): string {
  const parts = [`stage=${status.stage ?? status.state}`];
  if (status.counters) {
    for (const [k, v] of Object.entries(status.counters)) parts.push(`${k}=${v}`);
  }
  parts.push(`spent=$${(status.tokensSpentUsd ?? 0).toFixed(2)}`);
  return `prlore: ${parts.join(" ")}`;
}

/**
 * Runs `prlore mine` end to end in-process: parse args -> validate config ->
 * build deps -> start the job -> poll status to a terminal state -> print the
 * preview -> gate the write on confirm (or --yes) -> write via the exact same
 * finalizeDraft the MCP `write` tool uses. Returns the process exit code;
 * never calls process.exit itself so callers (and tests) stay in control.
 */
export async function runMineCli(argv: string[], deps: CliDeps): Promise<number> {
  const now = deps.now ?? Date.now;
  const pollIntervalMs = deps.pollIntervalMs ?? 5000;

  let parsed: ParsedMineArgs;
  try {
    parsed = parseMineArgs(argv, now);
  } catch (err) {
    deps.stderr.write(`prlore: ${errMessage(err)}\n\n${USAGE}`);
    return 2;
  }

  let config: MineConfig;
  try {
    config = MineConfigSchema.parse(parsed.configInput);
  } catch (err) {
    if (err instanceof ZodError) {
      deps.stderr.write(`prlore: invalid configuration\n${z.prettifyError(err)}\n`);
      return 2;
    }
    throw err;
  }

  const repoPath = parsed.repoPath;
  const stateDir = join(repoPath, ".prlore");

  let jobDeps: JobDeps;
  try {
    jobDeps = await deps.makeDeps(config, { repoPath, stateDir });
  } catch (err) {
    // Provider/transport construction failures (missing ANTHROPIC_API_KEY, no
    // claude CLI on PATH, unresolvable GitHub token) are configuration problems
    // discoverable before any pipeline work runs — treated as usage/config
    // errors (exit 2), not a mid-run job failure (exit 1).
    deps.stderr.write(`prlore: ${errMessage(err)}\n`);
    return 2;
  }

  const manager = deps.manager ?? new JobManager();

  let jobId: string;
  try {
    ({ jobId } = manager.start(config, jobDeps));
  } catch (err) {
    deps.stderr.write(`prlore: ${errMessage(err)}\n`);
    return 1;
  }

  let status = manager.status(jobId);
  while (!isTerminal(status.state)) {
    deps.stderr.write(`${formatProgress(status)}\n`);
    await sleep(pollIntervalMs);
    status = manager.status(jobId);
  }

  if (status.state === "failed") {
    deps.stderr.write(`prlore: job failed: ${status.error ?? "unknown error"}\n`);
    return 1;
  }
  if (status.state === "cancelled") {
    deps.stderr.write("prlore: job was cancelled before completion\n");
    return 1;
  }

  const result = manager.result(jobId);
  if (!result) {
    deps.stderr.write("prlore: job reported ready-for-preview but produced no result\n");
    return 1;
  }

  deps.stdout.write(result.draft.endsWith("\n") ? result.draft : `${result.draft}\n`);

  // Contested items: v1 has no --resolve-contested equivalent (spec is binding —
  // no resolveContested in CLI v1). They are always left out of the written
  // file; the remediation path is the MCP write tool's resolveContested, or a
  // manual edit after the fact.
  for (const item of result.contested) {
    deps.stderr.write(
      `${item.lowConfidence ? "low-confidence" : "contested"}: ${stripControls(item.statement)} — ${stripControls(item.reason)} (left out of the written file; resolve via the MCP write tool or edit manually)\n`,
    );
  }

  for (const rule of result.provenance.dropped) {
    const why =
      rule.droppedReason === "not-actionable"
        ? "not actionable"
        : rule.droppedReason === "in-target-file"
          ? "already in the target file"
          : undefined;
    if (why) deps.stderr.write(`dropped (${why}): ${stripControls(rule.statement)}\n`);
  }

  for (const { statement, check } of checkedRules(result.provenance)) {
    const files = check.extensions ? ` in ${check.extensions.map((e) => stripControls(e)).join(", ")} files` : "";
    deps.stderr.write(`check: /${stripControls(check.pattern)}/${files}: ${stripControls(statement)}\n`);
  }

  deps.stderr.write(
    `prlore: ${result.provenance.rules.length} rules, ${result.provenance.dropped.length} dropped, ` +
      `${result.contested.length} contested, spent $${(status.tokensSpentUsd ?? 0).toFixed(2)}\n`,
  );
  const sidecarOnly = result.provenance.rules.filter((r) => r.renderedTier === "sidecar").length;
  if (sidecarOnly > 0) {
    deps.stderr.write(
      `prlore: ${sidecarOnly} of those rules are not in the doc, only in .prlore/provenance.json (see --max-rules)\n`,
    );
  }
  const corpus = result.provenance.corpus;
  if (corpus) {
    deps.stderr.write(
      `prlore: corpus: ${corpus.prs} PRs, newest updated ${corpus.newestUpdatedAt ?? "n/a"}, ` +
        `${corpus.addedThisRun} new or changed since the last synthesis\n`,
    );
  }

  for (const w of status.warnings ?? []) deps.stderr.write(`warning: ${w}\n`);
  // A reconcile fallback means no probe ran and every rule is "unobservable": the preview
  // above is for inspection only, and the run is a failure rather than a doc to ship.
  if (status.warnings?.some((w) => w.startsWith("reconcile fallback:"))) {
    deps.stderr.write(
      "prlore: reconcile model call failed, rules in a failed batch are unobservable; not written. " +
        "Re-running mine resumes: finished model calls are saved in .prlore/synthesis-cache\n",
    );
    return 1;
  }

  if (parsed.dryRun) {
    deps.stderr.write("dry run: not written\n");
    return 0;
  }

  // Name what will actually be written: the full doc to .prlore/<target> and
  // only a pointer block in <target>, or --output-file. Read-only, shares the exact detection the
  // MCP preview uses so the two can't drift.
  let shouldWrite: boolean;
  if (parsed.yes) {
    shouldWrite = true;
  } else {
    const preview = await previewWrite(repoPath, config.output.target, config.output.file);
    shouldWrite = await deps.confirm(confirmWriteQuestion(preview, config.output.target));
  }
  if (!shouldWrite) {
    deps.stderr.write("not written\n");
    return 0;
  }

  // The never-write-without-preview property holds structurally: every path that
  // reaches here already printed the preview above (draft to stdout, contested to
  // stderr) — there is no branch that calls emitDraft without having done so first.
  const finalDraft = finalizeDraft(result.draft, []); // v1: contested items are never "kept" from the CLI
  const target: EmitTarget = { repoPath, target: config.output.target, layout: config.output.layout, file: config.output.file };

  try {
    const emitResult = await emitDraft(finalDraft, result.provenance, target);
    deps.stderr.write(`wrote: ${emitResult.pathsWritten.join(", ")}\n`);
    return 0;
  } catch (err) {
    if (err instanceof EmitRefusedError) {
      deps.stderr.write(
        `prlore: ${err.message} — fix the target file, or point ${target.file === undefined ? "--target" : "--output-file"} at a fresh file, then re-run\n`,
      );
      return 1;
    }
    throw err;
  }
}
