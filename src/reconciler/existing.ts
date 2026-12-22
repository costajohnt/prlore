import { join } from "node:path";
import { isConfinedOnDisk, planOutputFile, readIfExists } from "../emitter/emit.js";
import { BEGIN, checkMarkers, END, isMarkerIssue } from "../emitter/markers.js";

// Dedupe against the file prlore writes to (issue #29): a rule its human author already
// wrote down is not repeated in the generated block. Lexical on purpose, no model call:
// output.file is often a personal file outside the repo, and its text must not be sent
// to a model provider. Like isActionable, it only acts on clear cases, because a rule
// dropped by mistake is worse than one stated twice.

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

// Words that don't change what a rule says. Short on purpose: "any", "only", "before"
// and "from" all carry meaning in a convention.
const FILLER = new Set(
  "a an the to of in on at for by with and is are be do does it its we you our your should must shall always please use uses used using".split(" "),
);
const NEGATION = /^(?:not?|never|avoid|without|cannot|\p{L}+n't)$/u;
const QUALIFIER = /^(?:only|except|unless|until|instead)$/;
const MIN_WORDS = 2;
const MIN_LENGTH_RATIO = 0.75;

interface Norm {
  words: string[];
  flips: string; // negations and qualifiers, which must match exactly
}

function toNorm(text: string): Norm {
  const tokens = text.replace(/\u2019/g, "'").toLowerCase().match(/[\p{L}\p{N}_']+|[=!<>&|?+-]{2,}/gu) ?? [];
  return {
    words: tokens.filter((t) => !NEGATION.test(t) && !FILLER.has(t)).map((t) => (t.length > 3 ? t.replace(/s$/, "") : t)),
    flips: tokens.flatMap((t) => (NEGATION.test(t) ? "not" : QUALIFIER.test(t) ? t : [])).sort().join(" "),
  };
}

// Splits markdown into list items, headings and paragraphs, then sentences, and also the
// parts around a dash, so "- **rule** — why _(#12)_" copied from a prlore doc still matches.
function toUnits(markdown: string): string[] {
  return markdown
    .replace(/&#(\d{1,3});/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/_\((?:#\d+(?:, )?)+\)_/g, "")
    .split(/\r?\n[ \t]*\r?\n|\r?\n(?=[ \t]*(?:[-*+] |\d+[.)] |[#|>]))/)
    .map((block) => block.replace(/^[ \t]*\d+[.)] /, ""))
    .flatMap((block) => block.split(/(?<=[.!?][*_]*)\s+/))
    .flatMap((sentence) => [sentence, ...sentence.split(/\s+[\u2014\u2013-]\s+/)]);
}

function isSubsequence(short: string[], long: string[]): boolean {
  let i = 0;
  for (const word of long) if (word === short[i]) i++;
  return i === short.length;
}

/**
 * True for a statement that one sentence of `text` already makes: the same content words
 * in the same order, the same negations and qualifiers, and at most a few extra words on
 * one side. A substituted word ("2 spaces" / "4 spaces") or a swap ("tabs over spaces") is a
 * different rule and never matches.
 */
export function statedIn(text: string): (statement: string) => boolean {
  const units = toUnits(text).map(toNorm).filter((u) => u.words.length >= MIN_WORDS);
  return (statement) => {
    const rule = toNorm(statement);
    if (rule.words.length < MIN_WORDS) return false;
    return units.some((unit) => {
      if (unit.flips !== rule.flips) return false;
      const [short, long] = unit.words.length < rule.words.length ? [unit.words, rule.words] : [rule.words, unit.words];
      return short.length / long.length >= MIN_LENGTH_RATIO && isSubsequence(short, long);
    });
  };
}
