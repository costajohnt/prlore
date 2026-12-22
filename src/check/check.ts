import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { realGit } from "../analyzer/git.js";
import { CONTROLS, stripControls } from "../emitter/markers.js";
import { ProvenanceSchema, type Provenance, type RuleCheck, type RuleRecord } from "../schemas/provenance.js";
import { coversFile, matchingLines, PATTERN_TIMEOUT_MS, toUsableCheck } from "./pattern.js";

export const CHECK_USAGE = `usage: prlore check [base] [options]

  Runs the regex checks stored in .prlore/provenance.json on the lines that
  the commits since <base> added (git diff base...HEAD). Uncommitted changes
  are not checked. Prints file:line and the rule for each match.

  [base]                     branch, tag or commit to compare with
                             (default: origin/HEAD)
  --repo-path <path>         local checkout to check (default: cwd)

  --help                     print this text

  exit codes: 0 no matches, 1 matches found, 2 a usage error, or no matches
  but some or all checks could not run
`;

const TOTAL_TIMEOUT_MS = 10_000;
// shortcut: longer lines (minified or generated code) are not checked; raise it if real source is missed.
const MAX_LINE_LENGTH = 2_000;

class CheckError extends Error {}

export interface AddedLine {
  file: string;
  line: number;
  text: string;
}

/**
 * Added lines of a `git diff --unified=0` patch, and the files git only calls binary. Counts
 * each hunk's lines, so content that looks like a header isn't one. The patch holds
 * untrusted text of any length: split it on "\n" only, and run no regex that can backtrack.
 */
export function parsePatch(patch: string): { lines: AddedLine[]; binary: string[] } {
  const lines: AddedLine[] = [];
  const binary: string[] = [];
  let file = "";
  let line = 0;
  let removed = 0;
  let added = 0;
  for (const text of patch.split("\n")) {
    // Content always starts with "+", "-" or a space, so this is a real header even when
    // the last hunk was shorter than it claimed.
    if (text.startsWith("diff --git ")) removed = added = 0;
    else if (removed > 0 && text.startsWith("-")) removed--;
    else if (added > 0 && text.startsWith("+")) {
      lines.push({ file, line: line++, text: text.slice(1).replace(/\r$/, "") });
      added--;
    } else if (text.startsWith("+++ ")) {
      // git ends a name that contains a space with a tab, and quotes one with special characters.
      file = text.slice(4).replace(/\t$/, "").replace(/^("?)b\//, "$1");
    } else if (removed === 0 && added === 0 && text.startsWith("Binary files ") && text.endsWith(" differ")) {
      // "Binary files a/x and b/x differ"; the new side is /dev/null for a deleted file.
      const at = Math.max(text.lastIndexOf(" and b/"), text.lastIndexOf(' and "b/'));
      if (at !== -1) binary.push(text.slice(at + " and ".length, -" differ".length).replace(/^("?)b\//, "$1"));
    } else {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
      if (!hunk) continue;
      removed = Number(hunk[1] ?? 1);
      line = Number(hunk[2]);
      added = Number(hunk[3] ?? 1);
    }
  }
  return { lines, binary };
}

/**
 * The rules `prlore check` enforces: every kept rule with a check, in the doc or not, plus
 * those left out of the doc only because the target file already states them.
 */
export function checkedRules(provenance: Pick<Provenance, "rules" | "dropped">): (RuleRecord & { check: RuleCheck })[] {
  return [...provenance.rules, ...provenance.dropped.filter((r) => r.droppedReason === "in-target-file")].filter(
    (r): r is RuleRecord & { check: RuleCheck } => r.check !== undefined,
  );
}

async function git(args: string[], cwd: string): Promise<string> {
  try {
    return await realGit(args, cwd);
  } catch (err) {
    const { stderr, message } = err as { stderr?: string; message: string };
    throw new CheckError(`git failed: ${stderr || message}`);
  }
}

async function findSidecar(repoPath: string, root: string): Promise<string> {
  // A linked worktree usually has no .prlore/ of its own, so fall back to the main checkout's.
  const gitDir = resolve(repoPath, (await git(["rev-parse", "--git-common-dir"], repoPath)).trimEnd());
  for (const dir of [repoPath, root, dirname(gitDir)]) {
    const path = join(dir, ".prlore", "provenance.json");
    if ((await stat(path).catch(() => null))?.isFile()) return path;
  }
  throw new CheckError("no .prlore/provenance.json in this checkout; run prlore mine first");
}

async function loadChecks(path: string): Promise<ReturnType<typeof checkedRules>> {
  try {
    return checkedRules(ProvenanceSchema.pick({ rules: true, dropped: true }).parse(JSON.parse(await readFile(path, "utf8"))));
  } catch {
    // The parser's message quotes the file, so it is not repeated here.
    throw new CheckError(`${path} is not a readable prlore provenance file; run prlore mine again`);
  }
}

async function readDiff(root: string, base: string): Promise<ReturnType<typeof parsePatch>> {
  const commit = base.startsWith("-")
    ? ""
    : (await git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`], root)).trim();
  if (commit === "") throw new CheckError(`"${base}" is not a commit in this checkout; name the base, e.g. prlore check origin/main`);
  // Flags pin the output format against the user's git config. The sidecar itself quotes
  // the patterns, so .prlore is left out.
  const patch = await git(
    [
      "-c", "core.quotePath=false", "diff", "--unified=0", "--inter-hunk-context=0", "--no-color", "--no-ext-diff",
      "--no-textconv", "--find-renames", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/", `${commit}...HEAD`, "--", ".", ":(exclude).prlore",
    ],
    root,
  );
  return parsePatch(patch);
}

/** Runs `prlore check`. Returns the exit code; findings go to stdout, everything else to stderr. */
export async function runCheckCli(
  argv: string[],
  { stdout, stderr, totalTimeoutMs = TOTAL_TIMEOUT_MS }: { stdout: Writable; stderr: Writable; totalTimeoutMs?: number },
): Promise<number> {
  let base: string;
  let repoPath: string;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { "repo-path": { type: "string" }, help: { type: "boolean" } },
    });
    if (values.help) {
      stdout.write(CHECK_USAGE);
      return 0;
    }
    if (positionals.length > 1) throw new Error(`expected at most one base, got ${positionals.length}`);
    base = positionals[0] ?? "origin/HEAD";
    repoPath = values["repo-path"] ?? process.cwd();
  } catch (err) {
    stderr.write(`prlore: ${err instanceof Error ? err.message : String(err)}\n\n${CHECK_USAGE}`);
    return 2;
  }

  // Not stripControls: it also squeezes spaces, which would misname a file.
  const printable = (text: string) => text.replace(/[\n\v\f\r\u2028\u2029]+/g, " ").replace(CONTROLS, "").trim();
  const note = (text: string) => stderr.write(`prlore: ${printable(text)}\n`);
  try {
    const root = (await git(["rev-parse", "--show-toplevel"], repoPath)).trimEnd();
    const sidecar = await findSidecar(repoPath, root);
    const rules = await loadChecks(sidecar);
    const { lines: allLines, binary } = await readDiff(root, base);
    if (rules.length === 0) {
      note(`${sidecar} has no checks, so nothing was checked; re-run prlore mine to add them`);
      return 0;
    }

    const lines = allLines.filter((l) => l.text.length <= MAX_LINE_LENGTH);
    if (lines.length < allLines.length) {
      note(`${allLines.length - lines.length} added lines over ${MAX_LINE_LENGTH} characters were not checked`);
    }
    if (binary.length > 0) note(`not checked, git treats them as binary: ${binary.join(", ")}`);

    let incomplete = false;
    const findings: { at: AddedLine; rule: RuleRecord }[] = [];
    const deadline = Date.now() + totalTimeoutMs;
    for (const rule of rules) {
      const timeLeft = deadline - Date.now();
      if (timeLeft <= 0) {
        note(`stopped after ${totalTimeoutMs / 1000}s; the remaining checks were skipped`);
        incomplete = true;
        break;
      }
      const check = toUsableCheck(rule.check);
      const covered = check ? lines.filter((l) => coversFile(check, l.file)) : [];
      const hits = check && matchingLines(check.pattern, covered.map((l) => l.text), Math.min(PATTERN_TIMEOUT_MS, timeLeft));
      if (hits === null) {
        note(`skipped the check for rule ${rule.id}: it is invalid or too slow`);
        incomplete = true;
        continue;
      }
      for (const i of hits) findings.push({ at: covered[i]!, rule });
    }

    const order = new Map(lines.map((l, i) => [l, i]));
    findings.sort((a, b) => order.get(a.at)! - order.get(b.at)!);
    for (const { at, rule } of findings) {
      stdout.write(`${printable(at.file)}:${at.line}: ${stripControls(rule.statement)} (rule ${stripControls(rule.id)})\n`);
    }
    note(`${rules.length} checks from ${sidecar}, ${lines.length} added lines since ${base}, ${findings.length} matches`);
    if (findings.length > 0) return 1;
    if (incomplete) note("some checks did not run, so this is not a clean result");
    return incomplete ? 2 : 0;
  } catch (err) {
    // Never let an error escape: node would exit 1, which means "matches found".
    note(err instanceof CheckError ? err.message : `unexpected error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}
