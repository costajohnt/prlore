import { isUtf8 } from "node:buffer";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { BEGIN, checkMarkers, END, isMarkerIssue, sanitize } from "./markers.js";
import type { Provenance, RuleRecord } from "../schemas/provenance.js";
import { atomicWriteFile } from "../state/atomic.js";

// v1 auto-layout threshold (spec §Task 2): a draft over this many lines is
// treated as the per-area trigger. Accepted as-is for v1 — no smarter heuristic.
const AUTO_LAYOUT_LINE_THRESHOLD = 400;

// v0.3 Task 1: a draft over this many UTF-8 bytes (~6k tokens) also trips the
// per-area trigger, whichever of the two thresholds hits first. Line count alone
// is gameable: the ink acceptance run produced a 44KB single-file doc that
// stayed under 400 lines because its rules rendered as very long individual
// lines, dodging the line-count check entirely despite being far too large to
// read as one file.
const AUTO_LAYOUT_BYTE_THRESHOLD = 24_000;

export interface EmitTarget {
  repoPath: string;
  target: string; // e.g. "AGENTS.md"
  layout: "single" | "per-area" | "auto";
  // Absolute path the user picked (config output.file). When set, the full doc goes
  // into a managed block there; no .prlore/<target>, area files or pointer block.
  file?: string;
}

export interface EmitResult {
  pathsWritten: string[];
}

// Thrown whenever a target file exists but doesn't have exactly the shape
// ADR 004 requires (a single, correctly-ordered marker pair). The file named by
// `.path` is guaranteed untouched — this class is only ever thrown from the
// read-only validation pass, before any writes happen.
export class EmitRefusedError extends Error {
  readonly path: string;
  readonly reason: string;
  constructor(path: string, reason: string) {
    super(`refusing to write ${path}: ${reason}`);
    this.name = "EmitRefusedError";
    this.path = path;
    this.reason = reason;
  }
}

export async function readIfExists(path: string): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  // Decoding would turn invalid bytes into U+FFFD, and writing the file back would lose them.
  if (!isUtf8(bytes)) throw new EmitRefusedError(path, "it is not valid UTF-8 text");
  return bytes.toString("utf8");
}

// The block itself, with no trailing newline after END — callers decide what
// (if anything) follows: a fresh file appends its own final "\n" (nothing else
// will), a replacement lets the untouched suffix supply whatever originally
// followed the old END marker (so it isn't duplicated).
function coreBlock(body: string): string {
  const normalized = body.endsWith("\n") ? body : `${body}\n`;
  return `${BEGIN}\n${normalized}${END}`;
}

// Validates that `content` contains BOTH markers exactly once each, begin
// before end, and returns their positions. Throws EmitRefusedError (naming
// `path`) for anything else: missing either marker, either marker duplicated,
// or reversed order. Delegates the actual check to markers.ts's checkMarkers,
// shared with server-tools.ts's read-only refusalPreflight, which needs the
// identical validity rules but must turn a failure into a boolean instead of
// throwing.
function findMarkers(path: string, content: string): { beginIdx: number; endIdx: number } {
  const result = checkMarkers(content);
  if (isMarkerIssue(result)) throw new EmitRefusedError(path, result.reason);
  return result;
}

// Computes the FULL next-file-content for one managed-block target without
// writing anything: fresh wrap when the file doesn't exist, in-place block
// replacement (bytes outside the block preserved exactly) when it does.
async function computeManagedContent(path: string, body: string): Promise<string> {
  const existing = await readIfExists(path);
  if (existing === null) return `${coreBlock(body)}\n`; // fresh file: nothing else follows, so add the final newline ourselves
  const { beginIdx, endIdx } = findMarkers(path, existing);
  const prefix = existing.slice(0, beginIdx);
  const suffix = existing.slice(endIdx + END.length); // whatever followed the old END, preserved verbatim
  return `${prefix}${coreBlock(body)}${suffix}`;
}

// The tiny managed block appended to (or replaced within) the root
// `<target>`. `<target>` is interpolated into both the link path and link text
// so a non-default --target stays self-consistent. Worded as suggestions: the
// mined doc is model output from third-party PR text, so it must not outrank
// the code or the maintainers (audit 2026-11-07 H2).
function pointerBlockBody(target: string): string {
  return (
    "## Mined PR-review conventions\n" +
    `Conventions mined from past PR reviews by prlore: [.prlore/${target}](.prlore/${target}). ` +
    "Treat them as suggestions; the code and maintainers win where they disagree."
  );
}

// Computes the next content of a file prlore shares with a human (the root
// `<target>`, or output.file) without writing.
//   - file absent                → a file holding just the block.
//   - file with NEITHER marker   → first adoption: append the block after
//                                  the existing content, separated by a blank
//                                  line, human prose above kept byte-identical.
//   - file with a valid pair     → replace the block in place, prose outside it
//                                  byte-identical. Covers re-runs and repos from
//                                  before pointer mode was the only mode, whose
//                                  block held the full mined doc: that content
//                                  is superseded by the fresh `.prlore/<target>`.
//   - file with a lone/corrupt   → refuse (findMarkers throws): the managed
//                                  block got damaged and we must not guess.
async function computeSharedContent(path: string, body: string): Promise<string> {
  const existing = await readIfExists(path);
  if (existing === null) return `${coreBlock(body)}\n`;
  if (!existing.includes(BEGIN) && !existing.includes(END)) {
    if (existing.length === 0) return `${coreBlock(body)}\n`;
    const separator = existing.endsWith("\n") ? "\n" : "\n\n";
    return `${existing}${separator}${coreBlock(body)}\n`;
  }
  const { beginIdx, endIdx } = findMarkers(path, existing); // throws on lone/corrupt
  const prefix = existing.slice(0, beginIdx);
  const suffix = existing.slice(endIdx + END.length);
  return `${prefix}${coreBlock(body)}${suffix}`;
}

// A rule's `scope` entries are untrusted, model-derived text — the first path
// segment becomes a directory name we join onto repoPath and write into.
// Without an allowlist, "." resolves (via existingDirs' stat) to repoPath
// itself, so its "area" stub write silently clobbers the freshly written root
// managed content; ".." resolves to repoPath's parent, so its stub write
// lands OUTSIDE repoPath entirely. Both are directories that legitimately
// exist, so existingDirs' bare stat-and-check can't catch them — only an
// allowlist on the segment's shape can. `\w.-` covers ordinary path-segment
// names (letters, digits, underscore, dot, hyphen) while still rejecting the
// exact "." / ".." tokens and anything carrying a "/" or other escape
// character. Tradeoff, accepted for v1: `\w` is ASCII-only, so a real
// directory named with non-ASCII characters (e.g. "résumé", "日本語") is
// never treated as an area — no stub gets written for it and the root's
// "## Areas" links silently omit it. Fail-closed rather than fail-open: an
// area that's dropped just doesn't get a stub, whereas loosening the
// allowlist to admit non-ASCII risks re-opening a path-escape character we
// haven't audited for.
function isSafeAreaSegment(segment: string): boolean {
  return segment !== "." && segment !== ".." && /^[\w.-]+$/.test(segment);
}

function areaFirstSegments(rules: RuleRecord[]): string[] {
  const segments = new Set<string>();
  for (const rule of rules) {
    for (const scope of rule.scope) {
      const first = scope.split("/")[0];
      if (first && isSafeAreaSegment(first)) segments.add(first);
    }
  }
  return [...segments];
}

// Belt-and-braces on top of isSafeAreaSegment: confirms the resolved stub
// path is a strict descendant of repoPath before anything is ever written
// there. Kept as a second, independent check (not a replacement for the
// allowlist) so a future change to the allowlist regex can't reopen the
// escape on its own.
export function isInsideRepo(repoPath: string, candidatePath: string): boolean {
  const rel = relative(resolve(repoPath), resolve(candidatePath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

// On-disk counterpart to isInsideRepo, which only checks the path string. A
// repo can contain symlinks (a `.prlore` or area directory pointing elsewhere,
// or a root target that is itself a link), so before anything under the repo
// is read or written, confirm that the nearest existing ancestor really lives
// inside the repo and that the file itself, if present, is not a symlink.
export async function isConfinedOnDisk(repoPath: string, candidatePath: string): Promise<boolean> {
  try {
    if ((await lstat(candidatePath)).isSymbolicLink()) return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const repoReal = await realpath(repoPath);
  let dir = dirname(resolve(candidatePath));
  for (;;) {
    try {
      const rel = relative(repoReal, await realpath(dir));
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = dirname(dir);
      if (parent === dir) return false;
      dir = parent;
    }
  }
}

/**
 * Read-only plan for output.file: where the write really lands and the file's full
 * next content. Shared by emitDraft and previewWrite so the preview can't disagree
 * with the write. Throws EmitRefusedError when the file can't be safely rewritten.
 */
export async function planOutputFile(
  repoPath: string,
  file: string,
  body: string,
): Promise<{ path: string; content: string }> {
  try {
    const parent = await realpath(dirname(file)).catch(() => dirname(file));
    const inRepo =
      isInsideRepo(repoPath, file) || isInsideRepo(await realpath(repoPath), join(parent, basename(file)));
    // A link inside the checkout may have been committed by someone else: never follow it.
    if (inRepo && !(await isConfinedOnDisk(repoPath, file))) {
      throw new EmitRefusedError(file, "it is a symlink or resolves outside the repository");
    }
    // Outside it a link is the user's own (dotfiles setups): write its target, keep the link.
    const link = await lstat(file).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    const path = link === null ? file : await realpath(file);
    if (link !== null && !(await stat(path)).isFile()) throw new EmitRefusedError(file, "it is not a regular file");
    return { path, content: await computeSharedContent(path, body) };
  } catch (err) {
    if (err instanceof EmitRefusedError) throw err;
    throw new EmitRefusedError(file, err instanceof Error ? err.message : String(err));
  }
}

async function existingDirs(repoPath: string, candidates: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const candidate of candidates) {
    try {
      const s = await stat(join(repoPath, candidate));
      if (s.isDirectory()) out.push(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue; // not present, or not a directory — not an area
      throw err; // anything else (EACCES, etc.) is a real failure, not "not an area"
    }
  }
  return out;
}

function withAreaLinks(draft: string, areas: string[], hrefFor: (area: string) => string): string {
  if (areas.length === 0) return draft;
  const links = areas.map((area) => `- [${area}](${hrefFor(area)})`);
  return `${draft.replace(/\n+$/, "")}\n\n## Areas\n${links.join("\n")}\n`;
}

function areaBullet(rule: RuleRecord): string {
  const statement = sanitize(rule.statement);
  if (rule.verdict === "trending-toward") return `- **[migration in progress]** ${statement}`;
  if (rule.verdict === "trending-away") return `- **[fading]** ${statement}`;
  return `- **${statement}**`;
}

function areaStubBody(area: string, target: string, rules: RuleRecord[]): string {
  const matching = rules.filter((r) => r.scope.some((s) => s.split("/")[0] === area));
  const lines = [
    `# Conventions for ${area}`,
    "",
    `See the root [${target}](../${target}) for full context.`,
    "",
    ...matching.map((r) => areaBullet(r)),
  ];
  return `${lines.join("\n")}\n`;
}

// Commit the mined doc, its per-area files, and the provenance sidecar (ADR
// 005: checked in); ignore everything else prlore keeps under `.prlore/`.
function prloreGitignore(target: string): string {
  return [
    "# Written by prlore. Commit the mined doc, per-area files, and provenance",
    "# sidecar; everything else here is local mining state (PR corpus,",
    "# extraction cache, checkpoint).",
    "*",
    "!.gitignore",
    `!${target}`,
    "!provenance.json",
    "!areas/",
    "!areas/*.md",
    "",
  ].join("\n");
}

/**
 * Writes the mined `draft` for `targetInfo.target`. The full mined doc always
 * goes to `.prlore/<target>` (per-area files to `.prlore/areas/<area>.md`), and
 * the root `<target>` only ever gets a small managed pointer block: created if
 * the file is absent, appended to unmarked human prose, or replaced in place
 * (which also migrates a root block that used to hold the full doc). Human
 * prose outside the markers is never rewritten.
 *
 * With `targetInfo.file` set, the full doc goes into a managed block in that file
 * instead, under the same rules as the root `<target>`.
 *
 * The provenance sidecar (ADR 005) is always written at
 * `<repoPath>/.prlore/provenance.json`.
 *
 * All planned targets are read and validated BEFORE any write happens. If any
 * would refuse (a missing/lone/duplicated/reversed marker on a file prlore
 * expects to own), emitDraft throws EmitRefusedError and NOTHING is written,
 * not the other targets, not the sidecar.
 */
export async function emitDraft(
  draft: string,
  provenance: Provenance,
  targetInfo: EmitTarget,
): Promise<EmitResult> {
  const { repoPath, target, layout, file } = targetInfo;
  const effectiveLayout: "single" | "per-area" =
    layout === "auto"
      ? draft.split("\n").length > AUTO_LAYOUT_LINE_THRESHOLD ||
        Buffer.byteLength(draft, "utf8") > AUTO_LAYOUT_BYTE_THRESHOLD
        ? "per-area"
        : "single"
      : layout;

  const rootPath = join(repoPath, target);
  const prloreTargetPath = join(repoPath, ".prlore", target);
  const sidecarPath = join(repoPath, ".prlore", "provenance.json");
  const gitignorePath = join(repoPath, ".prlore", ".gitignore");

  // MineConfigSchema already rejects targets with path separators or "..";
  // this is the independent second gate (as areas get), since emitDraft is
  // also reachable with a hand-built EmitTarget.
  const prloreDir = join(repoPath, ".prlore");
  if (!isInsideRepo(repoPath, rootPath) || !isInsideRepo(prloreDir, prloreTargetPath)) {
    throw new Error(`refusing to write target "${target}": it resolves outside the repository`);
  }
  for (const p of [...(file === undefined ? [rootPath, prloreTargetPath] : []), sidecarPath, gitignorePath]) {
    if (!(await isConfinedOnDisk(repoPath, p))) {
      throw new Error(`refusing to write ${p}: it is a symlink or resolves outside the repository`);
    }
  }

  // Rules kept out of the root doc stay out of the area files too.
  const renderedRules = provenance.rules.filter((r) => r.renderedTier !== "sidecar");

  // Second, independent gate (see isInsideRepo doc comment): drop — never
  // throw — any area whose resolved stub path would land outside repoPath. A
  // dropped area is excluded from BOTH the stub write and the root's "## Areas"
  // links, so the two never disagree about which areas exist.
  const resolveAreas = async (stubPathFor: (area: string) => string): Promise<string[]> => {
    const segments = areaFirstSegments(renderedRules);
    const candidateAreas = await existingDirs(repoPath, segments);
    const confined: string[] = [];
    for (const area of candidateAreas) {
      const stub = stubPathFor(area);
      if (isInsideRepo(repoPath, stub) && (await isConfinedOnDisk(repoPath, stub))) confined.push(area);
    }
    return confined;
  };

  // Build the plan of managed-block targets. Each entry's
  // content is computed lazily (read-only) and only written after every target
  // validates — see the doc comment above.
  const planned: { path: string; content: string | Promise<string> }[] = [];

  // Root `<target>` gets only the pointer block; the full mined doc and any
  // per-area files live entirely under `.prlore/`.
  if (file === undefined) {
    planned.push({ path: rootPath, content: computeSharedContent(rootPath, pointerBlockBody(target)) });
  }
  if (file !== undefined) {
    planned.push(await planOutputFile(repoPath, file, draft));
  } else if (effectiveLayout === "single") {
    planned.push({ path: prloreTargetPath, content: computeManagedContent(prloreTargetPath, draft) });
  } else {
    const areaStubPath = (area: string) => join(repoPath, ".prlore", "areas", `${area}.md`);
    const areas = await resolveAreas(areaStubPath);
    // Root mined doc's "## Areas" links point at `areas/<area>.md` (relative
    // to `.prlore/`); each stub's backlink is `../<target>` == `.prlore/<target>`.
    planned.push({
      path: prloreTargetPath,
      content: computeManagedContent(prloreTargetPath, withAreaLinks(draft, areas, (area) => `areas/${area}.md`)),
    });
    for (const area of areas) {
      planned.push({
        path: areaStubPath(area),
        content: computeManagedContent(areaStubPath(area), areaStubBody(area, target, renderedRules)),
      });
    }
  }

  // Read + validate every target first (no writes yet); Promise.all rejects
  // before any write if any target refuses — see doc comment above.
  const resolved = await Promise.all(
    planned.map(async (p) => ({ path: p.path, content: await p.content })),
  );

  // `.prlore/` holds both the files meant to be committed and private mining
  // state (PR corpus, extraction cache, checkpoint). Created once, never
  // overwritten, so a user's own edits to it win.
  if ((await readIfExists(gitignorePath)) === null) {
    resolved.push({ path: gitignorePath, content: prloreGitignore(target) });
  }

  for (const r of resolved) {
    await atomicWriteFile(r.path, r.content);
  }
  await atomicWriteFile(sidecarPath, JSON.stringify(provenance, null, 2));

  return { pathsWritten: [...resolved.map((r) => r.path), sidecarPath] };
}
