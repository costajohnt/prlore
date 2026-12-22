import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test } from "vitest";
import { parsePatch, runCheckCli } from "../src/check/check.js";
import { coversFile, matchingLines, toUsableCheck, usableExtensions } from "../src/check/pattern.js";
import type { CompleteOptions, ModelProvider } from "../src/model/provider.js";
import { synthesize } from "../src/reconciler/synthesize.js";
import { MineConfigSchema } from "../src/schemas/mine-config.js";
import { ProvenanceSchema, type RuleCheck, type RuleRecord } from "../src/schemas/provenance.js";
import { git } from "./helpers/fixture-repo.js";

const RULE = "User-facing messages go in messages.properties";
const SLOW = "^(a+)+$";
const CRAFTED_COPIES = 500_000; // 4 MB
// Every " and b/" is a place where a backtracking regex for git's binary-file line starts over.
const CRAFTED = `\rBinary files ${" and b/x".repeat(CRAFTED_COPIES)}`;
const MSG: RuleCheck = { pattern: "msg: ['\"]" };

function mkRule(id: string, check?: RuleCheck, extra: Partial<RuleRecord> = {}): RuleRecord {
  return {
    id, statement: RULE, category: "domain", polarity: "prescriptive", scope: [], score: 0.9, verdict: "corroborated",
    evidence: [], exemplars: [], lastCorroborated: null, ...(check ? { check } : {}), ...extra,
  };
}

async function put(repo: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content);
}

async function putSidecar(repo: string, rules: RuleRecord[], dropped: RuleRecord[] = []): Promise<void> {
  const provenance = ProvenanceSchema.parse({ generatedAt: "2026-07-01T00:00:00Z", intent: "x", rules, dropped, contested: [] });
  await put(repo, ".prlore/provenance.json", JSON.stringify(provenance));
}

async function commit(repo: string): Promise<void> {
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "c"]);
}

/** A repo whose `base` branch holds `before`; the caller edits files and commits on top. */
async function mkRepo(before: Record<string, string> = { "README.md": "hi\n" }): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "prlore-check-")));
  await git(repo, ["init", "-q", "-b", "main"]);
  for (const [path, content] of Object.entries(before)) await put(repo, path, content);
  await commit(repo);
  await git(repo, ["branch", "base"]);
  return repo;
}

async function check(repo: string, args: string[] = ["base"], totalTimeoutMs?: number): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += String(c)));
  stderr.on("data", (c) => (err += String(c)));
  const code = await runCheckCli(["--repo-path", repo, ...args], { stdout, stderr, totalTimeoutMs });
  return { code, out, err };
}

/** The "file:line" part of each finding. */
const places = (out: string) => out.split("\n").filter(Boolean).map((l) => l.split(": ")[0]);

test("a matching added line is printed as file:line with the rule and exits 1; old and removed lines are not checked", async () => {
  const repo = await mkRepo({ "src/a.ts": "one\nmsg: 'old'\nmsg: 'gone'\nfour\n" });
  await put(repo, "src/a.ts", "one\nmsg: 'old'\nfour\nfive\nmsg: 'new'\n");
  await commit(repo);
  await putSidecar(repo, [mkRule("12", MSG), mkRule("13")]);

  const { code, out, err } = await check(repo);

  expect(out).toBe(`src/a.ts:5: ${RULE} (rule 12)\n`);
  expect(code).toBe(1);
  expect(err).toContain("1 checks from");
});

test("a clean diff exits 0 and prints nothing on stdout; uncommitted changes are not checked", async () => {
  const repo = await mkRepo();
  await put(repo, "a.ts", "fine\n");
  await commit(repo);
  await putSidecar(repo, [mkRule("1", MSG)]);
  await put(repo, "a.ts", "fine\nmsg: 'x'\n");

  expect(await check(repo)).toMatchObject({ code: 0, out: "" });
});

test("only commits since the merge base count, not what the base changed meanwhile", async () => {
  const repo = await mkRepo({ "a.ts": "msg: 'x'\n" });
  await git(repo, ["checkout", "-q", "base"]);
  await put(repo, "a.ts", "fine\n");
  await commit(repo);
  await git(repo, ["checkout", "-q", "main"]);
  await put(repo, "b.ts", "fine\n");
  await commit(repo);
  await putSidecar(repo, [mkRule("1", MSG)]);

  expect(await check(repo)).toMatchObject({ code: 0, out: "" });
});

test("file names with spaces, quotes and non-ASCII letters are reported as they are", async () => {
  const repo = await mkRepo();
  for (const name of ["my  dir/a b.ts", "r\u00e9sum\u00e9.ts", 'qu"ote.ts']) await put(repo, name, "msg: 'x'\n");
  await commit(repo);
  await putSidecar(repo, [mkRule("1", { ...MSG, extensions: ["ts"] })]);

  expect(places((await check(repo)).out).sort()).toEqual(
    ['"qu\\"ote.ts":1', "my  dir/a b.ts:1", "r\u00e9sum\u00e9.ts:1"].sort(),
  );
});

test("a deleted file is ignored, and a renamed one is reported under its new name for its added lines only", async () => {
  const body = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
  const repo = await mkRepo({ "gone.ts": "msg: 'x'\n", "old.ts": `msg: 'moved'\n${body}\n` });
  await git(repo, ["config", "diff.renames", "false"]);
  await rm(join(repo, "gone.ts"));
  await rename(join(repo, "old.ts"), join(repo, "new.ts"));
  await writeFile(join(repo, "new.ts"), `msg: 'moved'\n${body}\nmsg: 'added'\n`);
  await commit(repo);
  await putSidecar(repo, [mkRule("1", MSG)]);

  expect((await check(repo)).out).toBe(`new.ts:22: ${RULE} (rule 1)\n`);
});

test("extensions limit a check to those files, and .prlore/ is never checked", async () => {
  const repo = await mkRepo();
  await putSidecar(repo, [mkRule("1", { pattern: "msg", extensions: [".TS", "*.tsx"] }), mkRule("2", { pattern: "generatedAt" })]);
  for (const name of ["a.ts", "b.tsx", "c.md", "tsx.md"]) await put(repo, name, "msg\n");
  await commit(repo);

  expect(places((await check(repo)).out)).toEqual(["a.ts:1", "b.tsx:1"]);
});

test("the user's git diff settings don't change the result", async () => {
  const repo = await mkRepo({ "a.ts": "one\ntwo\nthree\n" });
  const config = { "diff.noprefix": "true", "diff.mnemonicPrefix": "true", "color.ui": "always", "diff.external": "false", "diff.interHunkContext": "5" };
  for (const [key, value] of Object.entries(config)) await git(repo, ["config", key, value]);
  await put(repo, "a.ts", "msg: '1'\ntwo\nmsg: '3'\n");
  await commit(repo);
  await putSidecar(repo, [mkRule("1", MSG)]);

  expect(places((await check(repo)).out)).toEqual(["a.ts:1", "a.ts:3"]);
});

// ---- untrusted patterns -------------------------------------------------------------

test("a catastrophic pattern is cut off and skipped with a note, and the other checks still run", async () => {
  const repo = await mkRepo();
  await put(repo, "a.ts", `${"a".repeat(60)}!\nmsg: 'x'\n`);
  await commit(repo);
  await putSidecar(repo, [mkRule("slow", { pattern: SLOW }), mkRule("ok", MSG)]);

  const started = Date.now();
  const { code, out, err } = await check(repo);

  expect(Date.now() - started).toBeLessThan(5_000);
  expect(err).toContain("skipped the check for rule slow");
  expect(out).toBe(`a.ts:2: ${RULE} (rule ok)\n`);
  expect(code).toBe(1);
}, 20_000);

test("a run whose only check was cut off exits 2, because nothing was proved clean", async () => {
  const repo = await mkRepo();
  await put(repo, "a.ts", `${"a".repeat(60)}!\n`);
  await commit(repo);
  await putSidecar(repo, [mkRule("slow", { pattern: SLOW })]);

  expect(await check(repo)).toMatchObject({ code: 2, out: "", err: expect.stringContaining("not a clean result") });
}, 20_000);

test("many catastrophic patterns together stay inside the total time limit", async () => {
  const repo = await mkRepo();
  await put(repo, "a.ts", `${"a".repeat(60)}!\n`);
  await commit(repo);
  await putSidecar(repo, Array.from({ length: 100 }, (_, i) => mkRule(String(i), { pattern: SLOW })));

  const started = Date.now();
  const { code, err } = await check(repo, ["base"], 1_000);

  expect(Date.now() - started).toBeLessThan(5_000); // 100 patterns at 0.5s each would take 50s
  expect(err).toContain("the remaining checks were skipped");
  expect(code).toBe(2);
}, 60_000);

test("an edited sidecar's unusable checks are skipped on load, and a run that found nothing without them exits 2", async () => {
  const repo = await mkRepo();
  await put(repo, "a.ts", "anything\n");
  await commit(repo);
  const checks: RuleCheck[] = [
    ...["(", "", "x*", "b".repeat(201)].map((pattern) => ({ pattern })),
    ...[[], ["not an extension"], ["ts", "\u202e"], ["x".repeat(21)], Array(21).fill("ts")].map((extensions) => ({ pattern: "b", extensions })),
  ];
  await putSidecar(repo, checks.map((c, i) => mkRule(String(i), c)));

  const { code, out, err } = await check(repo);

  expect([code, out]).toEqual([2, ""]);
  expect(err.match(/skipped the check/g)).toHaveLength(9);
});

test("a pattern is data: shell and script text in it runs nothing", async () => {
  const repo = await mkRepo();
  await put(repo, "a.ts", "x\n");
  await commit(repo);
  await putSidecar(repo, [mkRule("1", { pattern: '$(touch pwned)|`touch pwned`|"\\); process.exit\\(9\\); \\("' })]);

  expect((await check(repo)).code).toBe(0);
  await expect(realpath(join(repo, "pwned"))).rejects.toThrow();
});

test("control characters are stripped from printed names, rules and ids", async () => {
  const repo = await mkRepo();
  await put(repo, "a\u202eb.ts", "msg: 'x'\n");
  await commit(repo);
  await putSidecar(repo, [mkRule("1\u001b[2J", MSG, { statement: "Do\u001b]52;c;x\u0007 this\nnow" })]);

  expect((await check(repo)).out).toBe("ab.ts:1: Do]52;c;x this now (rule 1[2J)\n");
});

test("matchingLines and toUsableCheck: time limit, empty-line match, invalid pattern, normalized extensions", () => {
  expect(matchingLines("b", ["a", "b", "abc"], 500)).toEqual([1, 2]);
  expect(matchingLines(SLOW, [`${"a".repeat(60)}!`], 50)).toBeNull();
  expect(toUsableCheck({ pattern: "console\\.log\\(" })).toEqual({ pattern: "console\\.log\\(" });
  expect(toUsableCheck({ pattern: "a", extensions: ["*.TS", ".d.ts", "c++"] })?.extensions).toEqual(["ts", "d.ts", "c++"]);
  for (const bad of ["", "(", "a*", "^", "x".repeat(201), "a\u0000"]) expect(toUsableCheck({ pattern: bad })).toBeNull();
});

// ---- sidecar and arguments ------------------------------------------------------------

test("a sidecar without checks says so and exits 0", async () => {
  const repo = await mkRepo();
  await putSidecar(repo, [mkRule("1")]);
  expect(await check(repo)).toMatchObject({ code: 0, out: "", err: expect.stringContaining("has no checks") });
});

test("a missing or unreadable sidecar exits 2 without quoting the file", async () => {
  const repo = await mkRepo();
  expect(await check(repo)).toMatchObject({ code: 2, err: expect.stringContaining("run prlore mine first") });

  await put(repo, "other", "hunter2");
  await mkdir(join(repo, ".prlore"));
  await symlink(join(repo, "other"), join(repo, ".prlore", "provenance.json"));
  const { code, err } = await check(repo);
  expect(code).toBe(2);
  expect(err).toContain("not a readable prlore provenance file");
  expect(err).not.toContain("hunter2");
});

test("a linked worktree without its own sidecar uses the main checkout's", async () => {
  const repo = await mkRepo();
  await putSidecar(repo, [mkRule("1", MSG)]);
  const tree = `${repo}-tree`;
  await git(repo, ["worktree", "add", "-q", "-b", "topic", tree]);
  await put(tree, "a.ts", "msg: 'x'\n");
  await commit(tree);

  expect(await check(tree)).toMatchObject({ code: 1, out: `a.ts:1: ${RULE} (rule 1)\n` });
});

test("a rule dropped only because the target file states it is still checked; other dropped rules are not", async () => {
  const repo = await mkRepo();
  await put(repo, "a.ts", "msg: 'x'\n");
  await commit(repo);
  await putSidecar(repo, [], [mkRule("1", MSG, { droppedReason: "in-target-file" }), mkRule("2", MSG, { droppedReason: "recurrence-floor" })]);

  expect((await check(repo)).out).toBe(`a.ts:1: ${RULE} (rule 1)\n`);
});

test.each([
  ["an unknown base", ["nope"], '"nope" is not a commit'],
  ["a base that looks like an option", ["--", "--output=pwned"], '"--output=pwned" is not a commit'],
  ["no base and no origin/HEAD", [], '"origin/HEAD" is not a commit'],
  ["two bases", ["a", "b"], "usage: prlore check"],
  ["an unknown flag", ["--fix"], "usage: prlore check"],
])("%s exits 2", async (_name, args, message) => {
  const repo = await mkRepo();
  await putSidecar(repo, [mkRule("1", MSG)]);
  expect(await check(repo, args)).toMatchObject({ code: 2, out: "", err: expect.stringContaining(message) });
});

test("--help prints the usage on stdout and exits 0", async () => {
  expect(await check("/nonexistent", ["--help"])).toMatchObject({ code: 0, out: expect.stringContaining("usage: prlore check"), err: "" });
});

test("binary files and over-long lines are named on stderr and don't change the exit code", async () => {
  const repo = await mkRepo();
  await put(repo, ".gitattributes", "*.gen -diff\n");
  await put(repo, "my  file.gen", "msg: 'x'\n");
  await put(repo, "a.ts", `msg: '${"x".repeat(2_001)}'\nfine\n`);
  await commit(repo);
  await putSidecar(repo, [mkRule("1", MSG)]);

  const { code, out, err } = await check(repo);

  expect([code, out]).toEqual([0, ""]);
  expect(err).toContain("git treats them as binary: my  file.gen\n");
  expect(err).toContain("1 added lines over 2000 characters were not checked");
});

test("added text can't fake a binary file, whatever line separators it holds", async () => {
  const fake = "Binary files a/x and b/fake.ts differ";
  const repo = await mkRepo();
  await put(repo, "a.ts", `${fake}\nx\r${fake}\rx\u2028${fake}\u2029${fake}\n`);
  await commit(repo);
  await putSidecar(repo, [mkRule("1", MSG)]);

  const { code, err } = await check(repo);

  expect(code).toBe(0);
  expect(err).not.toContain("binary");
});

test("a crafted line of several megabytes is parsed in linear time", () => {
  const evil = CRAFTED;
  const header = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -0,0 +1 @@"];
  const started = Date.now();

  expect(parsePatch([...header, `+${evil}`, ""].join("\n"))).toMatchObject({ lines: [{ file: "x", line: 1 }], binary: [] });
  // The same text where git's own line would be, outside any hunk.
  expect(parsePatch(`Binary files ${evil}\n`).binary).toEqual([]);
  expect(parsePatch(`Binary files ${evil} differ\n`).binary).toHaveLength(1);

  expect(Date.now() - started).toBeLessThan(1_000);
});

test("the CLI reads a multi-megabyte crafted line quickly", async () => {
  const repo = await mkRepo();
  await put(repo, "a.ts", `${CRAFTED}\n`);
  await commit(repo);
  await putSidecar(repo, [mkRule("1", MSG)]);
  const started = Date.now();

  expect(await check(repo)).toMatchObject({ code: 0, err: expect.stringContaining("1 added lines over 2000") });
  expect(Date.now() - started).toBeLessThan(3_000);
}, 120_000);

test("a deleted binary file is not named", () => {
  const patch = "Binary files a/x.png and /dev/null differ\nBinary files /dev/null and b/new one.png differ\n" +
    'Binary files "a/q\\"1.png" and "b/q\\"1.png" differ\n';
  expect(parsePatch(patch).binary).toEqual(["new one.png", '"q\\"1.png"']);
});

test("a check's file types: extensions, whole names, a lone * for all, and unusable entries", () => {
  expect(usableExtensions(["ts", "see the docs", "*.TSX"])).toEqual(["ts", "tsx"]);
  expect(usableExtensions(["see the docs"])).toEqual([]);
  expect(usableExtensions(["*"])).toBeUndefined();
  expect(usableExtensions(undefined)).toBeUndefined();
  const docker = toUsableCheck({ pattern: "a", extensions: ["Dockerfile"] })!;
  const covered = ["Dockerfile", "a b/Dockerfile", '"q\\"/Dockerfile"', "dev.dockerfile", "notDockerfile", "Dockerfile/x.ts"];
  expect(covered.map((path) => coversFile(docker, path))).toEqual([true, true, true, true, false, false]);
});

test("a very large number of matches is reported and exits 1", async () => {
  const repo = await mkRepo();
  await put(repo, "a.ts", "msg: 'x'\n".repeat(200_000));
  await commit(repo);
  await putSidecar(repo, [mkRule("1", MSG)]);

  const { code, err } = await check(repo);

  expect(code).toBe(1);
  expect(err).toContain("200000 matches");
}, 30_000);

test("an unexpected error exits 2, not 1", async () => {
  const repo = await mkRepo();
  await put(repo, "a.ts", "msg: 'x'\n");
  await commit(repo);
  await putSidecar(repo, [mkRule("1", MSG)]);
  const stdout = new PassThrough();
  stdout.write = () => {
    throw new Error("boom");
  };
  const stderr = new PassThrough();

  expect(await runCheckCli(["base", "--repo-path", repo], { stdout, stderr })).toBe(2);
  expect(String(stderr.read())).toContain("unexpected error: boom");
});

test("a submodule's own lines are not checked, whatever diff.submodule says", async () => {
  const repo = await mkRepo();
  const sub = join(repo, "sub");
  await mkdir(sub);
  await git(sub, ["init", "-q", "-b", "main"]);
  await put(sub, "x.ts", "fine\n");
  await commit(sub);
  await commit(repo);
  await git(repo, ["branch", "-f", "base"]);
  await put(sub, "x.ts", "msg: 'x'\n");
  await commit(sub);
  await commit(repo);
  await git(repo, ["config", "diff.submodule", "diff"]);
  await putSidecar(repo, [mkRule("1", MSG)]);

  expect(await check(repo)).toMatchObject({ code: 0, out: "" });
});

test("parsePatch starts over at the next file when a hunk is shorter than it claims", () => {
  const patch = [
    "diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1,9 +1,9 @@", "-gone", "+one", "+diff --git a/f b/f",
    "diff --git a/y b/y", "--- a/y", "+++ b/y", "@@ -0,0 +5 @@", "+two", "",
  ].join("\n");
  expect(parsePatch(patch).lines).toEqual([
    { file: "x", line: 1, text: "one" },
    { file: "x", line: 2, text: "diff --git a/f b/f" },
    { file: "y", line: 5, text: "two" },
  ]);
});

test("a directory that is not a git repo exits 2", async () => {
  expect(await check(await mkdtemp(join(tmpdir(), "prlore-norepo-")))).toMatchObject({ code: 2, out: "" });
});

test("parsePatch counts hunk lines, so added text that looks like a header stays content", () => {
  const patch = [
    "diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", "--- a/old", "-gone", "+++ b/fake", "+@@ -1 +9 @@",
    "\\ No newline at end of file", "@@ -9,0 +10 @@ fn", "+last\r", "",
  ].join("\n");
  expect(parsePatch(patch).lines).toEqual([
    { file: "x", line: 1, text: "++ b/fake" },
    { file: "x", line: 2, text: "@@ -1 +9 @@" },
    { file: "x", line: 10, text: "last" },
  ]);
});

// ---- mine stores the check ------------------------------------------------------------

test("synthesize stores a rule's check in provenance, except on a rule that is trending away", async () => {
  const fading = "Never call oldApi for widgets in handlers";
  const updatedAt = "2025-12-01T00:00:00Z"; // over 6 months old, so the fading rule isn't contested
  const provider: ModelProvider = {
    spentUsd: () => 0,
    async complete<T>({ prompt, schema }: CompleteOptions<T>): Promise<T> {
      if (!prompt.startsWith("meta:")) throw new Error("falls back deterministically");
      return schema.parse({
        proposals: [...prompt.matchAll(/^\[(\d+)] (.*)$/gm)].map(([, id, text]) => ({
          clusterId: Number(id), proposedVerdict: "corroborated", checkPattern: "msg: '", checkExtensions: ["ts"],
          ...(text!.includes("oldApi") ? { probeToken: "oldApi", probeExpectation: "presence-contradicts" } : {}),
        })),
      });
    },
  };
  const prsOf = (i: number) => [i + 1, i + 11, i + 21];
  const statements = [RULE, fading];

  const { provenance } = await synthesize(
    MineConfigSchema.parse({ repo: "acme/widgets", intent: "x" }),
    { areas: [], patterns: [], migrations: [], meta: { languages: [], frameworks: [], tooling: [] } },
    statements.map((statement, i) => ({
      statement, category: "domain", polarity: "prescriptive", scope: [],
      evidence: prsOf(i).map((pr) => ({ pr, author: "ann", association: "OWNER", quote: statement, createdAt: updatedAt })),
    })),
    statements.flatMap((body, i) => prsOf(i).map((number) => ({
      number, title: "t", body, author: "ann", authorAssociation: "OWNER" as const, state: "MERGED" as const,
      mergedAt: null, updatedAt, labels: [], files: [], threads: [], reviews: [], comments: [],
    }))),
    { provider, repoPath: await mkRepo({ "a.ts": "oldApi()\n" }), now: () => Date.parse("2026-07-01T00:00:00Z") },
  );

  const byStatement = new Map(provenance.rules.map((r) => [r.statement, r]));
  expect(byStatement.get(RULE)!.check).toEqual({ pattern: "msg: '", extensions: ["ts"] });
  expect(byStatement.get(fading)).toMatchObject({ verdict: "trending-away" });
  expect(byStatement.get(fading)!.check).toBeUndefined();
});
