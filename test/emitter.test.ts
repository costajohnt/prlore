import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { emitDraft, EmitRefusedError } from "../src/emitter/emit.js";
import { previewWrite } from "../src/emitter/mode.js";
import { ProvenanceSchema, type Provenance, type RuleRecord } from "../src/schemas/provenance.js";

const BEGIN = "<!-- prlore:begin -->";
const END = "<!-- prlore:end -->";

const tmpRepo = () => mkdtemp(join(tmpdir(), "prlore-emit-"));
const POINTER_LINK = "[.prlore/AGENTS.md](.prlore/AGENTS.md)";
const POINTER_HEADING = "## Mined PR-review conventions";
const POINTER_BLOCK =
  `${BEGIN}\n${POINTER_HEADING}\n` +
  `Conventions mined from past PR reviews by prlore: ${POINTER_LINK}. ` +
  `Treat them as suggestions; the code and maintainers win where they disagree.\n${END}\n`;
const minedPath = (repoPath: string) => join(repoPath, ".prlore", "AGENTS.md");
const areaPath = (repoPath: string, area: string) => join(repoPath, ".prlore", "areas", `${area}.md`);

function mkRule(overrides: Partial<RuleRecord> = {}): RuleRecord {
  return {
    id: "1",
    statement: "Always write tests first",
    category: "testing",
    polarity: "prescriptive",
    scope: [],
    score: 0.9,
    verdict: "corroborated",
    evidence: [],
    exemplars: [],
    lastCorroborated: "2026-06-01T00:00:00Z",
    ...overrides,
  };
}

function mkProvenance(rules: RuleRecord[] = [mkRule()]): Provenance {
  return ProvenanceSchema.parse({
    generatedAt: "2026-07-01T00:00:00Z",
    intent: "help contributors",
    rules,
    dropped: [],
    contested: [],
  });
}

// ---- fresh write -------------------------------------------------------

test("fresh repo: AGENTS.md gets only the softened pointer block; the mined doc goes to .prlore/AGENTS.md", async () => {
  const repoPath = await tmpRepo();
  const provenance = mkProvenance();
  const result = await emitDraft("# Conventions\n\nWrite tests.\n", provenance, {
    repoPath,
    target: "AGENTS.md",
    layout: "single",
  });

  expect(await readFile(join(repoPath, "AGENTS.md"), "utf8")).toBe(POINTER_BLOCK);
  expect(await readFile(minedPath(repoPath), "utf8")).toBe(`${BEGIN}\n# Conventions\n\nWrite tests.\n${END}\n`);
  expect(result.pathsWritten).toEqual(
    expect.arrayContaining([join(repoPath, "AGENTS.md"), minedPath(repoPath)]),
  );
});

// ---- managed-block replacement -----------------------------------------

test("upgrade: a full doc an older prlore wrote into AGENTS.md's managed block moves to .prlore/ and becomes the pointer; prose outside the markers byte-identical", async () => {
  const repoPath = await tmpRepo();
  const above = "# My Project\n\nSome human-written intro that must survive untouched.\n\n";
  const below = "\n## Human section below\n\nMore hand-written prose, untouched.\n";
  const original = `${above}${BEGIN}\nold draft content\n${END}${below}`;
  await writeFile(join(repoPath, "AGENTS.md"), original, "utf8");

  const provenance = mkProvenance();
  await emitDraft("new draft content\n", provenance, { repoPath, target: "AGENTS.md", layout: "single" });

  const written = await readFile(join(repoPath, "AGENTS.md"), "utf8");
  expect(written).toBe(`${above}${POINTER_BLOCK.replace(/\n$/, "")}${below}`);
  expect(written).not.toContain("old draft content");
  expect(written).not.toContain("new draft content");
  expect(await readFile(minedPath(repoPath), "utf8")).toBe(`${BEGIN}\nnew draft content\n${END}\n`);
});

// ---- refusal cases -------------------------------------------------------

test("refuses when begin marker is duplicated; file untouched", async () => {
  const repoPath = await tmpRepo();
  const original = `intro\n${BEGIN}\nfirst\n${END}\nmiddle\n${BEGIN}\nsecond\n${END}\nend\n`;
  const path = join(repoPath, "AGENTS.md");
  await writeFile(path, original, "utf8");

  await expect(emitDraft("draft\n", mkProvenance(), { repoPath, target: "AGENTS.md", layout: "single" })).rejects.toThrow(
    EmitRefusedError,
  );

  expect(await readFile(path, "utf8")).toBe(original);
});

test("refuses when markers are reversed (end before begin); file untouched", async () => {
  const repoPath = await tmpRepo();
  const original = `intro\n${END}\nmiddle\n${BEGIN}\nend\n`;
  const path = join(repoPath, "AGENTS.md");
  await writeFile(path, original, "utf8");

  await expect(emitDraft("draft\n", mkProvenance(), { repoPath, target: "AGENTS.md", layout: "single" })).rejects.toThrow(
    EmitRefusedError,
  );

  expect(await readFile(path, "utf8")).toBe(original);
});

test("refusal leaves the sidecar unwritten too — nothing written at all", async () => {
  const repoPath = await tmpRepo();
  // A lone BEGIN (damaged managed file) genuinely refuses; an unmarked file
  // now adopts pointer mode (see rule-4 tests below).
  await writeFile(join(repoPath, "AGENTS.md"), `${BEGIN}\nlone begin, no end\n`, "utf8");

  await expect(emitDraft("draft\n", mkProvenance(), { repoPath, target: "AGENTS.md", layout: "single" })).rejects.toThrow(
    EmitRefusedError,
  );

  await expect(stat(join(repoPath, ".prlore", "provenance.json"))).rejects.toThrow();
});

// ---- sidecar -------------------------------------------------------------

test("sidecar is always written to <repoPath>/.prlore/provenance.json and is schema-valid on re-read", async () => {
  const repoPath = await tmpRepo();
  const provenance = mkProvenance();
  const result = await emitDraft("draft\n", provenance, { repoPath, target: "AGENTS.md", layout: "single" });

  const sidecarPath = join(repoPath, ".prlore", "provenance.json");
  expect(result.pathsWritten).toContain(sidecarPath);
  const reread = JSON.parse(await readFile(sidecarPath, "utf8"));
  expect(ProvenanceSchema.parse(reread)).toEqual(provenance);
});

// ---- per-area mode ---------------------------------------------------------

test("per-area layout (fresh repo): .prlore/AGENTS.md gets links + full draft, .prlore/areas/ get filtered stubs, non-existent dirs skipped", async () => {
  const repoPath = await tmpRepo();
  await mkdir(join(repoPath, "auth"), { recursive: true });
  await mkdir(join(repoPath, "webapp"), { recursive: true });
  // no "ghost" dir created — its rule scope must NOT produce an area file

  const authRule = mkRule({ id: "a1", statement: "Hash passwords with bcrypt", scope: ["auth/login.ts"] });
  const webappRule = mkRule({ id: "w1", statement: "Use functional components", scope: ["webapp"] });
  const ghostRule = mkRule({ id: "g1", statement: "Ghost dir rule", scope: ["ghost/thing.ts"] });
  const provenance = mkProvenance([authRule, webappRule, ghostRule]);

  const draft = "# Conventions\n\nFull draft body with everything.\n";
  const result = await emitDraft(draft, provenance, { repoPath, target: "AGENTS.md", layout: "per-area" });

  expect(await readFile(join(repoPath, "AGENTS.md"), "utf8")).toBe(POINTER_BLOCK);
  const root = await readFile(minedPath(repoPath), "utf8");
  expect(root).toContain("Full draft body with everything.");
  expect(root).toContain("areas/auth.md");
  expect(root).toContain("areas/webapp.md");
  expect(root).not.toContain("ghost");

  const authStub = await readFile(areaPath(repoPath, "auth"), "utf8");
  expect(authStub).toContain("# Conventions for auth");
  expect(authStub).toContain("Hash passwords with bcrypt");
  expect(authStub).not.toContain("Use functional components");

  const webappStub = await readFile(areaPath(repoPath, "webapp"), "utf8");
  expect(webappStub).toContain("# Conventions for webapp");
  expect(webappStub).toContain("Use functional components");
  expect(webappStub).not.toContain("Hash passwords with bcrypt");

  await expect(stat(areaPath(repoPath, "ghost"))).rejects.toThrow();
  await expect(stat(join(repoPath, "auth", "AGENTS.md"))).rejects.toThrow();

  expect(result.pathsWritten).toEqual(
    expect.arrayContaining([
      join(repoPath, "AGENTS.md"),
      minedPath(repoPath),
      areaPath(repoPath, "auth"),
      areaPath(repoPath, "webapp"),
      join(repoPath, ".prlore", "provenance.json"),
    ]),
  );

  const sidecar = JSON.parse(await readFile(join(repoPath, ".prlore", "provenance.json"), "utf8"));
  expect(ProvenanceSchema.parse(sidecar)).toEqual(provenance);
});

test("per-area: a sidecar-only rule gets no stub and no line in another rule's stub", async () => {
  const repoPath = await tmpRepo();
  await mkdir(join(repoPath, "auth"));
  await mkdir(join(repoPath, "webapp"));
  const provenance = mkProvenance([
    mkRule({ id: "1", statement: "shown rule", scope: ["auth/**"], renderedTier: "full" }),
    mkRule({ id: "2", statement: "tail rule", scope: ["auth/**", "webapp/**"], renderedTier: "sidecar" }),
  ]);

  await emitDraft("# Conventions\n\nbody\n", provenance, { repoPath, target: "AGENTS.md", layout: "per-area" });

  const stub = await readFile(join(repoPath, ".prlore", "areas", "auth.md"), "utf8");
  expect(stub).toContain("shown rule");
  expect(stub).not.toContain("tail rule");
  await expect(stat(join(repoPath, ".prlore", "areas", "webapp.md"))).rejects.toThrow();
});

test("per-area stub files are managed blocks too: existing stub with valid markers gets its region replaced only", async () => {
  const repoPath = await tmpRepo();
  await mkdir(join(repoPath, "auth"), { recursive: true });
  await mkdir(join(repoPath, ".prlore", "areas"), { recursive: true });
  const above = "# hand-authored heading for auth\n\n";
  await writeFile(areaPath(repoPath, "auth"), `${above}${BEGIN}\nold stub\n${END}\n`, "utf8");

  const authRule = mkRule({ id: "a1", statement: "Hash passwords with bcrypt", scope: ["auth/login.ts"] });
  const provenance = mkProvenance([authRule]);
  await emitDraft("# Conventions\n\nbody\n", provenance, { repoPath, target: "AGENTS.md", layout: "per-area" });

  const authStub = await readFile(areaPath(repoPath, "auth"), "utf8");
  expect(authStub.startsWith(above)).toBe(true);
  expect(authStub).toContain("Hash passwords with bcrypt");
  expect(authStub).not.toContain("old stub");
});

// ---- auto layout ------------------------------------------------------------

test("auto layout falls back to single when the draft is under the line threshold", async () => {
  const repoPath = await tmpRepo();
  await mkdir(join(repoPath, "auth"), { recursive: true });
  const authRule = mkRule({ id: "a1", statement: "Hash passwords with bcrypt", scope: ["auth/login.ts"] });
  const provenance = mkProvenance([authRule]);

  await emitDraft("short draft\n", provenance, { repoPath, target: "AGENTS.md", layout: "auto" });

  await expect(stat(areaPath(repoPath, "auth"))).rejects.toThrow();
  const root = await readFile(minedPath(repoPath), "utf8");
  expect(root).toContain("short draft");
});

// ---- Fix (per-area escape): untrusted scope segments must stay inside repoPath --
//
// Area names come from `rule.scope[]`'s first path segment — untrusted,
// model-derived text. Without an allowlist, "." resolves to repoPath itself
// (its "area" stub write silently clobbers the freshly written root managed
// content) and ".." resolves to repoPath's parent (its stub write lands
// OUTSIDE repoPath entirely) — both are real, existing directories, so
// existingDirs' bare stat-and-check alone can't catch either case.

test("Fix (per-area escape): a scope segment of '..' does not escape repoPath — no file is written to the parent directory", async () => {
  const parent = await mkdtemp(join(tmpdir(), "prlore-emit-escape-"));
  const repoPath = join(parent, "repo");
  await mkdir(repoPath, { recursive: true });

  const evilRule = mkRule({ id: "e1", statement: "Escape rule", scope: ["../evil.ts"] });
  const provenance = mkProvenance([evilRule]);

  await emitDraft("# Conventions\n\nbody\n", provenance, { repoPath, target: "AGENTS.md", layout: "per-area" });

  // The unfixed code resolves ".." to `parent` (a real, existing directory —
  // it's repoPath's own parent) and writes the area stub there.
  await expect(stat(join(parent, "AGENTS.md"))).rejects.toThrow();
});

test("Fix (per-area escape): a scope segment of '.' does not clobber the root target's managed content", async () => {
  const repoPath = await tmpRepo();
  const dotRule = mkRule({ id: "d1", statement: "Dot rule", scope: ["./whatever.ts"] });
  const provenance = mkProvenance([dotRule]);

  await emitDraft("# Conventions\n\nRoot body text that must survive.\n", provenance, {
    repoPath,
    target: "AGENTS.md",
    layout: "per-area",
  });

  const root = await readFile(minedPath(repoPath), "utf8");
  expect(root).toContain("Root body text that must survive.");
  // The unfixed code resolves "." to repoPath itself, so its area-stub write
  // (this exact body) overwrites the root managed content just written above.
  expect(root).not.toContain("Conventions for .");
});

test("Fix (per-area escape): a normal path segment still produces its area stub (allowlist isn't overly strict)", async () => {
  const repoPath = await tmpRepo();
  await mkdir(join(repoPath, "src"), { recursive: true });
  const rule = mkRule({ id: "s1", statement: "Normal area rule", scope: ["src/foo.ts"] });
  const provenance = mkProvenance([rule]);

  await emitDraft("# Conventions\n\nbody\n", provenance, { repoPath, target: "AGENTS.md", layout: "per-area" });

  const stub = await readFile(areaPath(repoPath, "src"), "utf8");
  expect(stub).toContain("Normal area rule");
});

test("auto layout switches to per-area when the draft exceeds 400 lines", async () => {
  const repoPath = await tmpRepo();
  await mkdir(join(repoPath, "auth"), { recursive: true });
  const authRule = mkRule({ id: "a1", statement: "Hash passwords with bcrypt", scope: ["auth/login.ts"] });
  const provenance = mkProvenance([authRule]);
  const longDraft = `${"line\n".repeat(401)}`;

  await emitDraft(longDraft, provenance, { repoPath, target: "AGENTS.md", layout: "auto" });

  const authStub = await readFile(areaPath(repoPath, "auth"), "utf8");
  expect(authStub).toContain("Hash passwords with bcrypt");
});

// ---- v0.3 Task 1: byte-based auto layout ------------------------------------
//
// The ink acceptance run produced a 44KB single-file doc that dodged the
// line-count check entirely because its rules rendered as very long individual
// lines (~150 lines total). A byte-length trigger closes that gap.

test("auto layout switches to per-area when the draft is under 400 lines but exceeds the 24KB byte threshold", async () => {
  const repoPath = await tmpRepo();
  await mkdir(join(repoPath, "auth"), { recursive: true });
  const authRule = mkRule({ id: "a1", statement: "Hash passwords with bcrypt", scope: ["auth/login.ts"] });
  const provenance = mkProvenance([authRule]);
  // One giant line (simulating a long single-PR rule statement): well under 400
  // lines, well over 24,000 bytes.
  const longSingleLineDraft = `# Conventions\n\n${"x".repeat(30_000)}\n`;
  expect(longSingleLineDraft.split("\n").length).toBeLessThan(400);
  expect(Buffer.byteLength(longSingleLineDraft, "utf8")).toBeGreaterThan(24_000);

  await emitDraft(longSingleLineDraft, provenance, { repoPath, target: "AGENTS.md", layout: "auto" });

  const authStub = await readFile(areaPath(repoPath, "auth"), "utf8");
  expect(authStub).toContain("Hash passwords with bcrypt");
});

test("auto layout stays single when the draft is under BOTH the line and byte thresholds", async () => {
  const repoPath = await tmpRepo();
  await mkdir(join(repoPath, "auth"), { recursive: true });
  const authRule = mkRule({ id: "a1", statement: "Hash passwords with bcrypt", scope: ["auth/login.ts"] });
  const provenance = mkProvenance([authRule]);
  const shortDraft = "# Conventions\n\nJust a few short lines.\n";

  await emitDraft(shortDraft, provenance, { repoPath, target: "AGENTS.md", layout: "auto" });

  await expect(stat(areaPath(repoPath, "auth"))).rejects.toThrow();
});

// ---- pointer mode: adaptive mode resolution (spec §Mode resolution) ---------

test("rule 4 — unmarked root file adopts pointer mode: full doc to .prlore/, pointer appended to root, prose byte-identical", async () => {
  const repoPath = await tmpRepo();
  const original = "# Human doc\n\nHand-written prose that must survive untouched.\n";
  const rootPath = join(repoPath, "AGENTS.md");
  await writeFile(rootPath, original, "utf8");

  const result = await emitDraft("# Conventions\n\nMined body.\n", mkProvenance(), {
    repoPath,
    target: "AGENTS.md",
    layout: "single",
  });

  // Root: human prose above the appended block is byte-for-byte identical.
  const root = await readFile(rootPath, "utf8");
  const beginIdx = root.indexOf(BEGIN);
  expect(root.slice(0, beginIdx)).toBe(`${original}\n`); // original (ends with \n) + one blank-line separator
  expect(root).toContain(POINTER_HEADING);
  expect(root).toContain(POINTER_LINK);
  expect(root).not.toContain("Mined body."); // full doc never lands in the human file

  // Full mined doc lives under .prlore/, fresh-wrapped in markers.
  const mined = await readFile(join(repoPath, ".prlore", "AGENTS.md"), "utf8");
  expect(mined).toBe(`${BEGIN}\n# Conventions\n\nMined body.\n${END}\n`);

  expect(result.pathsWritten).toEqual(
    expect.arrayContaining([
      rootPath,
      join(repoPath, ".prlore", "AGENTS.md"),
      join(repoPath, ".prlore", "provenance.json"),
    ]),
  );
});

test("rule 4 — pointer link interpolates a non-default --target name", async () => {
  const repoPath = await tmpRepo();
  await writeFile(join(repoPath, "CLAUDE.md"), "# human\n", "utf8");

  await emitDraft("# Conventions\n\nbody\n", mkProvenance(), { repoPath, target: "CLAUDE.md", layout: "single" });

  const root = await readFile(join(repoPath, "CLAUDE.md"), "utf8");
  expect(root).toContain("[.prlore/CLAUDE.md](.prlore/CLAUDE.md)");
  const mined = await readFile(join(repoPath, ".prlore", "CLAUDE.md"), "utf8");
  expect(mined).toContain("body");
});

test("rule 1 — stickiness: re-run replaces the pointer block in place, never stomps the human file with the full draft", async () => {
  const repoPath = await tmpRepo();
  const original = "# My project\n\nHand-written stuff.\n";
  const rootPath = join(repoPath, "AGENTS.md");
  await writeFile(rootPath, original, "utf8");

  // First run adopts pointer mode.
  await emitDraft("# Conventions\n\nfirst draft body.\n", mkProvenance(), { repoPath, target: "AGENTS.md", layout: "single" });
  const rootAfterAdopt = await readFile(rootPath, "utf8");

  // Second run: .prlore/AGENTS.md now exists → rule 1 (sticky), NOT rule 3.
  await emitDraft("# Conventions\n\nsecond draft body.\n", mkProvenance(), { repoPath, target: "AGENTS.md", layout: "single" });

  const root = await readFile(rootPath, "utf8");
  // Root pointer block replaced in place; human prose above byte-identical; the
  // full draft never leaks into the root file.
  expect(root.slice(0, root.indexOf(BEGIN))).toBe(`${original}\n`);
  expect(root).toContain(POINTER_LINK);
  expect(root).not.toContain("second draft body.");
  // Exactly one managed block in the root (no silent conversion to direct mode).
  expect(root.match(new RegExp(BEGIN.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&"), "g"))?.length).toBe(1);
  expect(root).toBe(rootAfterAdopt); // pointer text is identical run-to-run

  // The .prlore doc is updated to the new draft.
  const mined = await readFile(join(repoPath, ".prlore", "AGENTS.md"), "utf8");
  expect(mined).toContain("second draft body.");
  expect(mined).not.toContain("first draft body.");
});

test("rule 1 — .prlore/AGENTS.md present but UNMARKED refuses (prlore owns that file); nothing written", async () => {
  const repoPath = await tmpRepo();
  const rootPath = join(repoPath, "AGENTS.md");
  await writeFile(rootPath, "# human\n", "utf8");
  await mkdir(join(repoPath, ".prlore"), { recursive: true });
  const prloreDoc = join(repoPath, ".prlore", "AGENTS.md");
  await writeFile(prloreDoc, "prlore-owned but somehow unmarked\n", "utf8");

  await expect(
    emitDraft("# Conventions\n\nbody\n", mkProvenance(), { repoPath, target: "AGENTS.md", layout: "single" }),
  ).rejects.toThrow(EmitRefusedError);

  // Nothing touched: the .prlore doc keeps its bytes, no pointer added to root,
  // no sidecar written.
  expect(await readFile(prloreDoc, "utf8")).toBe("prlore-owned but somehow unmarked\n");
  expect(await readFile(rootPath, "utf8")).toBe("# human\n");
  await expect(stat(join(repoPath, ".prlore", "provenance.json"))).rejects.toThrow();
});

test("lone BEGIN marker in root refuses (not adoption); file untouched", async () => {
  const repoPath = await tmpRepo();
  const original = `# doc\n\n${BEGIN}\ndangling begin, no end\n`;
  const path = join(repoPath, "AGENTS.md");
  await writeFile(path, original, "utf8");

  await expect(
    emitDraft("draft\n", mkProvenance(), { repoPath, target: "AGENTS.md", layout: "single" }),
  ).rejects.toThrow(EmitRefusedError);

  expect(await readFile(path, "utf8")).toBe(original);
  await expect(stat(join(repoPath, ".prlore", "AGENTS.md"))).rejects.toThrow();
});

test("lone END marker in root refuses (not adoption); file untouched", async () => {
  const repoPath = await tmpRepo();
  const original = `# doc\n\n${END}\ndangling end, no begin\n`;
  const path = join(repoPath, "AGENTS.md");
  await writeFile(path, original, "utf8");

  await expect(
    emitDraft("draft\n", mkProvenance(), { repoPath, target: "AGENTS.md", layout: "single" }),
  ).rejects.toThrow(EmitRefusedError);

  expect(await readFile(path, "utf8")).toBe(original);
  await expect(stat(join(repoPath, ".prlore", "AGENTS.md"))).rejects.toThrow();
});

test("pointer mode per-area: root doc + area files land under .prlore/, no <area>/AGENTS.md at repo root", async () => {
  const repoPath = await tmpRepo();
  const rootPath = join(repoPath, "AGENTS.md");
  await writeFile(rootPath, "# human\n\nprose.\n", "utf8"); // unmarked → pointer adoption
  await mkdir(join(repoPath, "auth"), { recursive: true });
  await mkdir(join(repoPath, "webapp"), { recursive: true });

  const authRule = mkRule({ id: "a1", statement: "Hash passwords with bcrypt", scope: ["auth/login.ts"] });
  const webappRule = mkRule({ id: "w1", statement: "Use functional components", scope: ["webapp"] });
  const provenance = mkProvenance([authRule, webappRule]);

  const result = await emitDraft("# Conventions\n\nFull body.\n", provenance, {
    repoPath,
    target: "AGENTS.md",
    layout: "per-area",
  });

  // Root only gets the pointer block.
  const root = await readFile(rootPath, "utf8");
  expect(root).toContain(POINTER_LINK);
  expect(root).not.toContain("Full body.");

  // Full mined doc under .prlore/ with area links relative to .prlore/.
  const mined = await readFile(join(repoPath, ".prlore", "AGENTS.md"), "utf8");
  expect(mined).toContain("Full body.");
  expect(mined).toContain("[auth](areas/auth.md)");
  expect(mined).toContain("[webapp](areas/webapp.md)");

  // Area files under .prlore/areas/, backlink to ../AGENTS.md (== .prlore/AGENTS.md).
  const authStub = await readFile(join(repoPath, ".prlore", "areas", "auth.md"), "utf8");
  expect(authStub).toContain("# Conventions for auth");
  expect(authStub).toContain("Hash passwords with bcrypt");
  expect(authStub).toContain("(../AGENTS.md)");
  expect(authStub).not.toContain("Use functional components");

  // No stubs written at repo root.
  await expect(stat(join(repoPath, "auth", "AGENTS.md"))).rejects.toThrow();
  await expect(stat(join(repoPath, "webapp", "AGENTS.md"))).rejects.toThrow();

  expect(result.pathsWritten).toEqual(
    expect.arrayContaining([
      rootPath,
      join(repoPath, ".prlore", "AGENTS.md"),
      join(repoPath, ".prlore", "areas", "auth.md"),
      join(repoPath, ".prlore", "areas", "webapp.md"),
      join(repoPath, ".prlore", "provenance.json"),
    ]),
  );
});

test("pointer mode all-or-nothing: one refusing area target leaves every file (including root + sidecar) untouched", async () => {
  const repoPath = await tmpRepo();
  const rootPath = join(repoPath, "AGENTS.md");
  const original = "# human\n\nprose.\n";
  await writeFile(rootPath, original, "utf8"); // unmarked → pointer adoption
  await mkdir(join(repoPath, "auth"), { recursive: true });
  // Pre-seed the area file prlore would write with a damaged managed block so
  // computing its content refuses.
  const areaFile = join(repoPath, ".prlore", "areas", "auth.md");
  await mkdir(join(repoPath, ".prlore", "areas"), { recursive: true });
  await writeFile(areaFile, "corrupt: no markers here\n", "utf8");

  const authRule = mkRule({ id: "a1", statement: "Hash passwords with bcrypt", scope: ["auth/login.ts"] });
  const provenance = mkProvenance([authRule]);

  await expect(
    emitDraft("# Conventions\n\nFull body.\n", provenance, { repoPath, target: "AGENTS.md", layout: "per-area" }),
  ).rejects.toThrow(EmitRefusedError);

  // Nothing written: root untouched, no pointer added, no .prlore/AGENTS.md,
  // area file unchanged, no sidecar.
  expect(await readFile(rootPath, "utf8")).toBe(original);
  expect(await readFile(areaFile, "utf8")).toBe("corrupt: no markers here\n");
  await expect(stat(join(repoPath, ".prlore", "AGENTS.md"))).rejects.toThrow();
  await expect(stat(join(repoPath, ".prlore", "provenance.json"))).rejects.toThrow();
});

// ---- target confinement --------------------------------------------------

test("emitDraft refuses a target that resolves outside the repo and writes nothing", async () => {
  const parent = await tmpRepo();
  const repo = join(parent, "repo");
  await mkdir(repo);
  await writeFile(join(parent, "victimrc"), "export FOO=1\n");
  for (const target of ["../outside.md", "../victimrc", ".prlore/../../x.md"]) {
    await expect(
      emitDraft("# Conventions\n", mkProvenance(), { repoPath: repo, target, layout: "single" }),
      target,
    ).rejects.toThrow(/outside the repository/);
  }
  await expect(stat(join(parent, "outside.md"))).rejects.toThrow();
  expect(await readFile(join(parent, "victimrc"), "utf8")).toBe("export FOO=1\n");
  await expect(stat(join(repo, ".prlore"))).rejects.toThrow();
});

test("emitDraft refuses to follow a symlinked .prlore dir or root target out of the repo", async () => {
  const parent = await tmpRepo();
  const outside = join(parent, "outside");
  await mkdir(outside);

  const repoA = join(parent, "a");
  await mkdir(repoA);
  await symlink(outside, join(repoA, ".prlore"));
  await expect(
    emitDraft("# Conventions\n", mkProvenance(), { repoPath: repoA, target: "AGENTS.md", layout: "single" }),
  ).rejects.toThrow(/symlink or resolves outside/);

  const repoB = join(parent, "b");
  await mkdir(repoB);
  await writeFile(join(outside, "victimrc"), "export FOO=1\n");
  await symlink(join(outside, "victimrc"), join(repoB, "AGENTS.md"));
  await expect(
    emitDraft("# Conventions\n", mkProvenance(), { repoPath: repoB, target: "AGENTS.md", layout: "single" }),
  ).rejects.toThrow(/symlink or resolves outside/);

  expect(await readdir(outside)).toEqual(["victimrc"]);
  expect(await readFile(join(outside, "victimrc"), "utf8")).toBe("export FOO=1\n");
  await expect(stat(join(repoB, ".prlore"))).rejects.toThrow();
});

test("per-area layout skips an area directory that is a symlink out of the repo", async () => {
  const parent = await tmpRepo();
  const outside = join(parent, "outside");
  await mkdir(outside);
  const repo = join(parent, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await symlink(outside, join(repo, "lib"));
  const rules = [mkRule({ id: "1", scope: ["src/a.ts"] }), mkRule({ id: "2", scope: ["lib/b.ts"] })];
  const result = await emitDraft("# Conventions\n", mkProvenance(rules), { repoPath: repo, target: "AGENTS.md", layout: "per-area" });
  // Area stubs live under .prlore/areas/, so a symlinked area dir is never written through.
  expect(result.pathsWritten).toContain(areaPath(repo, "src"));
  expect(result.pathsWritten.some((p) => p.startsWith(join(repo, "lib")))).toBe(false);
  expect(await readdir(outside)).toEqual([]);
});

// ---- output.file: a path the user picked, inside or outside the repo -------

const emitTo = (repoPath: string, file: string, draft = "mined doc\n") =>
  emitDraft(draft, mkProvenance(), { repoPath, target: "AGENTS.md", layout: "auto", file });

test("output.file outside the repo: gets the full doc, and no .prlore/AGENTS.md or pointer block is written", async () => {
  const repoPath = await tmpRepo();
  const file = join(await tmpRepo(), "new-dir", "conventions.md");
  const result = await emitTo(repoPath, file);

  expect(await readFile(file, "utf8")).toBe(`${BEGIN}\nmined doc\n${END}\n`);
  expect(result.pathsWritten).toEqual([
    file,
    join(repoPath, ".prlore", ".gitignore"),
    join(repoPath, ".prlore", "provenance.json"),
  ]);
  expect(await readdir(repoPath)).toEqual([".prlore"]);
  expect((await readdir(join(repoPath, ".prlore"))).sort()).toEqual([".gitignore", "provenance.json"]);
});

test("output.file merge: appended to existing text, then replaced in place; everything outside the markers byte-identical", async () => {
  const repoPath = await tmpRepo();
  const file = join(await tmpRepo(), "conventions.md");
  const above = "\uFEFF# Mine\r\n\r\nno trailing newline é";
  await writeFile(file, above);

  await emitTo(repoPath, file, "first\n");
  expect(await readFile(file, "utf8")).toBe(`${above}\n\n${BEGIN}\nfirst\n${END}\n`);

  const below = "\n\n## Added below\r\n";
  await writeFile(file, `${above}\n\n${BEGIN}\nfirst\n${END}${below}`);
  await emitTo(repoPath, file, "second\n");
  expect(await readFile(file, "utf8")).toBe(`${above}\n\n${BEGIN}\nsecond\n${END}${below}`);
});

test.each([
  ["missing end", `mine\n${BEGIN}\nold\nalso mine\n`, "prlore:begin marker has no prlore:end marker"],
  ["missing begin", `mine\nold\n${END}\nalso mine\n`, "prlore:end marker has no prlore:begin marker"],
  ["duplicate end", `mine\n${BEGIN}\nold\n${END}\nalso mine\n${END}\n`, "duplicate prlore:end marker"],
  ["invalid UTF-8", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), "not valid UTF-8"],
])("output.file with %s: preview and write both refuse with the reason, nothing is written", async (_name, original, reason) => {
  const repoPath = await tmpRepo();
  const file = join(await tmpRepo(), "conventions.md");
  await writeFile(file, original);

  const preview = await previewWrite(repoPath, "AGENTS.md", file);
  expect(preview).toMatchObject({ wouldRefuse: true, reason: expect.stringContaining(reason) });
  const err = await emitTo(repoPath, file).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(EmitRefusedError);
  expect((err as Error).message).toContain(file);
  expect((err as Error).message).toContain(reason);
  expect(await readFile(file)).toEqual(Buffer.from(original));
  expect(await readdir(repoPath)).toEqual([]);
});

test("output.file that is a directory refuses instead of crashing", async () => {
  await expect(emitTo(await tmpRepo(), await tmpRepo())).rejects.toThrow(/not a regular file/);
});

test("output.file symlink outside the repo is written through and stays a link", async () => {
  const dir = await tmpRepo();
  await writeFile(join(dir, "real.md"), "mine\n");
  await symlink(join(dir, "real.md"), join(dir, "link.md"));
  await emitTo(await tmpRepo(), join(dir, "link.md"));

  expect((await lstat(join(dir, "link.md"))).isSymbolicLink()).toBe(true);
  expect(await readFile(join(dir, "real.md"), "utf8")).toBe(`mine\n\n${BEGIN}\nmined doc\n${END}\n`);
});

test("output.file symlink inside the repo is refused, also when the repo is named through another path", async () => {
  const repoPath = await tmpRepo();
  const victim = join(await tmpRepo(), "victim.md");
  await writeFile(victim, "untouched\n");
  await symlink(victim, join(repoPath, "CONVENTIONS.md"));
  const alias = join(await tmpRepo(), "alias");
  await symlink(repoPath, alias);

  await expect(emitTo(repoPath, join(repoPath, "CONVENTIONS.md"))).rejects.toThrow(EmitRefusedError);
  await expect(emitTo(repoPath, join(alias, "CONVENTIONS.md"))).rejects.toThrow(EmitRefusedError);
  expect(await readFile(victim, "utf8")).toBe("untouched\n");
});

test("rewriting an existing file keeps its permission bits", async () => {
  const file = join(await tmpRepo(), "conventions.md");
  await writeFile(file, "private\n");
  await chmod(file, 0o600);
  await emitTo(await tmpRepo(), file);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});
