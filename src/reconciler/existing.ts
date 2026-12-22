import { join } from "node:path";
import { isConfinedOnDisk, planOutputFile, readIfExists } from "../emitter/emit.js";
import { BEGIN, checkMarkers, END, isMarkerIssue } from "../emitter/markers.js";

// Dedupe against the file prlore writes to (issue #29): a rule its human author already
// wrote down is not repeated in the generated block. Lexical on purpose, no model call:
// output.file is often a personal file outside the repo, and its text must not be sent
// to a model provider. Like isActionable, it only acts on clear cases: a rule dropped
// by mistake is worse than one stated twice.

/**
 * What the human wrote in the file this run would write to: everything outside prlore's
 * own block. Empty when the file is missing or the write would be refused.
 */
export async function readHumanText(repoPath: string, target: string, file?: string): Promise<string> {
  let path = join(repoPath, target);
  if (file !== undefined) ({ path } = await planOutputFile(repoPath, file, ""));
  else if (!(await isConfinedOnDisk(repoPath, path))) return "";
  const text = (await readIfExists(path)) ?? "";
  if (!text.includes(BEGIN) && !text.includes(END)) return text;
  const markers = checkMarkers(text);
  if (isMarkerIssue(markers)) return "";
  return `${text.slice(0, markers.beginIdx)}\n\n${text.slice(markers.endIdx + END.length)}`;
}

// Case matters except in the first letter ("Use Button, not button"), and so does all
// punctuation except markdown emphasis and what ends the sentence.
function normalize(text: string): string {
  return text
    .replace(/&#(\d{1,3});/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/\\([!-/:-@[-`{-~])/g, "$1") // backslash escapes, as in a copied prlore bullet
    .replace(/&amp;/g, "&")
    .replace(/\*\*|`/g, "")
    .replace(/\u2019/g, "'")
    .replace(/\s+/g, " ")
    .replace(/[.!:; ]+$/, "")
    .trim()
    .replace(/^./u, (c) => c.toLowerCase());
}

// List items, headings, quotes and paragraphs without their markers, then their sentences.
// "**rule** — why _(#12)_", as copied from a prlore doc, counts as the rule.
function toUnits(markdown: string): string[] {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/_\((?:#\d+(?:, )?)+\)_/g, "")
    .split(/\r?\n[ \t]*\r?\n|\r?\n(?=[ \t]*(?:[-*+] |\d+[.)] |[#|>]))/)
    .map((block) => block.trim().replace(/^(?:[-*+]|\d+[.)]|#+|>) +/, ""))
    .flatMap((block) => [/^\*\*(.+?)\*\* \u2014 /.exec(block)?.[1] ?? "", ...block.split(/(?<=[.!?][*_]*)\s+/)]);
}

/**
 * True for a statement that one sentence of `text` already makes, word for word. Anything
 * looser drops rules that say the opposite ("Use moment, not dayjs" / "Don't use moment,
 * use dayjs"), and a duplicate that stays in the doc is harmless.
 */
export function statedIn(text: string): (statement: string) => boolean {
  const units = new Set(toUnits(text).map(normalize));
  units.delete("");
  return (statement) => units.has(normalize(statement));
}
