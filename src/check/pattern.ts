import { runInNewContext } from "node:vm";
import { CONTROLS } from "../emitter/markers.js";
import type { RuleCheck } from "../schemas/provenance.js";

// A rule's regex comes from a model that read strangers' PR text, and `prlore check` runs
// it in hooks and CI. It is only ever used as a RegExp, never as code or in a command.
// Spotting every slow pattern by its shape isn't possible, so each run is also cut off by
// a vm timeout, which V8 honors in the middle of a match. The vm is a stopwatch here, not
// a sandbox: the script is a constant and the pattern is passed to it as data.

export const MAX_PATTERN_LENGTH = 200;
export const PATTERN_TIMEOUT_MS = 500;
const MAX_EXTENSIONS = 20;
const EXTENSION = /^[a-z0-9][a-z0-9_+.-]{0,19}$/;

const FIND_MATCHES = `const re = new RegExp(pattern);
lines.flatMap((line, i) => (re.test(line) ? [i] : []))`;

/** Indexes of the lines `pattern` matches, or null when it fails or needs more than `timeoutMs`. */
export function matchingLines(pattern: string, lines: string[], timeoutMs: number): number[] | null {
  try {
    return [...(runInNewContext(FIND_MATCHES, { pattern, lines }, { timeout: timeoutMs }) as number[])];
  } catch {
    return null;
  }
}

// One that matches an empty line matches every line.
function isUsablePattern(pattern: string): boolean {
  return (
    pattern.length > 0 &&
    pattern.length <= MAX_PATTERN_LENGTH &&
    pattern.search(CONTROLS) === -1 &&
    matchingLines(pattern, [""], PATTERN_TIMEOUT_MS)?.length === 0
  );
}

/**
 * The usable entries of a check's extension list, normalized ("*.TS" to "ts") and capped.
 * Undefined means every file, which is also what a lone "*" says.
 */
export function usableExtensions(extensions: string[] | undefined): string[] | undefined {
  if (extensions === undefined || (extensions.length === 1 && /^\*(\.\*)?$/.test(extensions[0]!))) return undefined;
  return extensions
    .map((e) => e.replace(/^\*?\./, "").toLowerCase())
    .filter((e) => EXTENSION.test(e))
    .slice(0, MAX_EXTENSIONS);
}

/**
 * Applied when a check is stored and again when it is loaded: the normalized check, or null
 * when its pattern or any listed extension is unusable. A model's list is cleaned with
 * usableExtensions before it gets here; one edited by hand is rejected instead, so a typo
 * can't quietly narrow the check.
 */
export function toUsableCheck({ pattern, extensions }: RuleCheck): RuleCheck | null {
  if (!isUsablePattern(pattern)) return null;
  const names = usableExtensions(extensions);
  if (names === undefined) return { pattern };
  return names.length > 0 && names.length === extensions!.length ? { pattern, extensions: names } : null;
}

/**
 * Whether a usable check covers `path`: no extensions means every file. An entry is a file
 * extension or a whole file name ("Dockerfile"). `path` may be a git-quoted name.
 */
export function coversFile(check: RuleCheck, path: string): boolean {
  if (!check.extensions) return true;
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/^"|"$/g, "").toLowerCase();
  return check.extensions.some((ext) => name === ext || name.endsWith(`.${ext}`));
}
