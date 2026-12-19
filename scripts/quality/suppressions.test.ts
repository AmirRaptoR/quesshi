import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkSuppressions } from "./suppressions";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

/** A file's content, or null to delete it. */
type Tree = Record<string, string | null>;

function apply(cwd: string, tree: Tree): void {
  for (const [file, content] of Object.entries(tree)) {
    const target = path.join(cwd, file);
    if (content === null) {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

/** Makes a repository with a base commit and a head commit, and the diff between them. */
function repo(base: Tree, head: Tree): { cwd: string; base: string; diff: string } {
  const cwd = mkdtempSync(path.join(tmpdir(), "suppressions-"));
  dirs.push(cwd);
  git(cwd, "init", "-q");
  apply(cwd, { ".keep": "", ...base });
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "base");
  const baseSha = git(cwd, "rev-parse", "HEAD").trim();
  apply(cwd, head);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "head");
  return { cwd, base: baseSha, diff: git(cwd, "diff", baseSha, "HEAD") };
}

const run = (r: { cwd: string; base: string; diff: string }) => checkSuppressions({ base: r.base, diff: r.diff, cwd: r.cwd });

/** Adds lines to a file that has `const x = 1;` on the base. */
function adding(file: string, ...lines: string[]) {
  return repo({ [file]: "const x = 1;\n" }, { [file]: `${lines.join("\n")}\nconst x = 1;\n` });
}

/** A hand-written diff with correct hunk counts; each line carries its own `+`, `-` or space. */
function handDiff(file: string, lines: string[], header = ""): string {
  const oldCount = lines.filter((l) => l[0] !== "+").length;
  const newCount = lines.filter((l) => l[0] !== "-").length;
  return [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `@@ -1,${oldCount} +1,${newCount} @@${header}`, ...lines, ""].join("\n");
}
const empty = () => repo({ "a.ts": "x\n" }, {});
const withDiff = (diff: string) => ({ ...empty(), diff });

describe("lint directives", () => {
  test("AC-1.1 reports an added eslint-disable with file, line and message", async () => {
    const entry = await run(adding("server/a.ts", "// eslint-disable-next-line no-console"));
    expect(entry.id).toBe("suppressions");
    expect(entry.status).toBe("fail");
    expect(entry.title).not.toBe("");
    expect(entry.summary).not.toBe("");
    expect(entry.violations).toHaveLength(1);
    expect(entry.violations[0]!.file).toBe("server/a.ts");
    expect(entry.violations[0]!.line).toContain("eslint-disable-next-line no-console");
    expect(entry.violations[0]!.message).toContain("lint suppression");
  });

  test.each([
    ["a.ts", "/* eslint-disable */"],
    ["b.ts", "foo(); // eslint-disable-line"],
    ["d.ts", "/* eslint-disable-next-line */"],
    ["c.py", "import os  # noqa: E501"],
    ["e.py", "import os  # noqa"],
  ])("AC-1.2 recognises the lint form in %s", async (file, line) => {
    const entry = await checkSuppressions({ ...withDiff(handDiff(file, [" keep", `+${line}`])) });
    expect(entry.violations.map((v) => [v.file, v.line])).toEqual([[file, line]]);
    expect(entry.violations[0]!.message).toContain("lint suppression");
  });

  test("AC-1.3 a diff without directives passes and the entry is returned", async () => {
    const entry = await run(adding("a.ts", "const y = 2;", "// disabled users are skipped"));
    expect(entry.id).toBe("suppressions");
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
    expect(entry.summary).toContain("No suppressions");
  });

  test("AC-1.4 reports modified and new files, and ignores deleted files", async () => {
    const r = repo(
      { "server/a.ts": "const x = 1;\n", "old.ts": "const o = 1;\n" },
      { "server/a.ts": "// eslint-disable-next-line\nconst x = 1;\n", "client/b.tsx": "// eslint-disable-next-line\nconst b = 1;\n", "old.ts": null },
    );
    expect(r.diff).toContain("--- /dev/null");
    expect(r.diff).toContain("+++ /dev/null");
    const entry = await run(r);
    expect(entry.violations.map((v) => v.file).sort()).toEqual(["client/b.tsx", "server/a.ts"]);
  });
});

describe("type and compiler directives", () => {
  test("AC-2.1 reports an added @ts-ignore", async () => {
    const entry = await run(adding("client/app.ts", "// @ts-ignore"));
    expect(entry.status).toBe("fail");
    expect(entry.violations).toHaveLength(1);
    expect(entry.violations[0]!.file).toBe("client/app.ts");
    expect(entry.violations[0]!.line).toBe("// @ts-ignore");
    expect(entry.violations[0]!.message).toContain("type or compiler warning suppression");
  });

  test.each([
    ["a.ts", "// @ts-expect-error"],
    ["b.ts", "// @ts-nocheck"],
    ["c.py", "x = 1  # type: ignore"],
    ["d.cs", "#pragma warning disable CS0168"],
    ["e.c", "#pragma warning disable"],
    ["f.dart", "// ignore: unused_import"],
  ])("AC-2.2 recognises the directive in %s", async (file, line) => {
    const entry = await checkSuppressions(withDiff(handDiff(file, [`+${line}`])));
    expect(entry.violations.map((v) => [v.file, v.line])).toEqual([[file, line]]);
  });

  test("AC-2.2 a pragma restore and #pragma once are not directives", async () => {
    const entry = await checkSuppressions(withDiff(handDiff("a.cs", ["+#pragma warning restore CS0168", "+#pragma once"])));
    expect(entry.violations).toEqual([]);
    expect(entry.status).toBe("pass");
  });

  test("AC-2.3 finds a directive after code on the same line", async () => {
    const line = "const a: number = 'x' as any; // @ts-expect-error legacy";
    const entry = await run(adding("a.ts", line));
    expect(entry.violations.map((v) => v.line)).toEqual([line]);
  });
});

describe("coverage directives", () => {
  test("AC-3.1 reports an added istanbul ignore", async () => {
    const entry = await run(adding("server/core/x.ts", "/* istanbul ignore next */"));
    expect(entry.status).toBe("fail");
    expect(entry.violations).toHaveLength(1);
    expect(entry.violations[0]!.file).toBe("server/core/x.ts");
    expect(entry.violations[0]!.line).toBe("/* istanbul ignore next */");
    expect(entry.violations[0]!.message).toContain("coverage suppression");
  });

  test.each([
    ["a.ts", "/* istanbul ignore next */"],
    ["b.ts", "/* istanbul ignore if */"],
    ["c.ts", "/* istanbul ignore else */"],
    ["d.ts", "// c8 ignore next"],
    ["e.ts", "/* c8 ignore start */"],
    ["f.py", "def f():  # pragma: no cover"],
  ])("AC-3.2 recognises the coverage form in %s", async (file, line) => {
    const entry = await checkSuppressions(withDiff(handDiff(file, [`+${line}`])));
    expect(entry.violations.map((v) => [v.file, v.line])).toEqual([[file, line]]);
    expect(entry.violations[0]!.message).toContain("coverage suppression");
  });

  test("AC-3.3 reports each added line in diff order", async () => {
    const entry = await run(adding("a.ts", "// eslint-disable-next-line", "/* istanbul ignore next */"));
    expect(entry.violations.map((v) => [v.file, v.line])).toEqual([
      ["a.ts", "// eslint-disable-next-line"],
      ["a.ts", "/* istanbul ignore next */"],
    ]);
  });
});

describe("coverage exclusions in bunfig.toml", () => {
  const bunfig = (...patterns: string[]) => `[test]\ncoveragePathIgnorePatterns = [${patterns.map((p) => JSON.stringify(p)).join(", ")}]\n`;

  test("AC-4.1 reports a new coverage ignore pattern", async () => {
    const entry = await run(repo({ "bunfig.toml": bunfig("tests/**") }, { "bunfig.toml": bunfig("tests/**", "server/core/**") }));
    expect(entry.status).toBe("fail");
    expect(entry.violations).toHaveLength(1);
    expect(entry.violations[0]!.file).toBe("bunfig.toml");
    expect(entry.violations[0]!.line).toContain("server/core/**");
    expect(entry.violations[0]!.message).toContain("coverage exclusion");
  });

  test("AC-4.2 reports an exclusion when the base has no bunfig.toml", async () => {
    const entry = await run(repo({}, { "bunfig.toml": bunfig("server/**") }));
    expect(entry.violations).toHaveLength(1);
    expect(entry.violations[0]!.file).toBe("bunfig.toml");
    expect(entry.violations[0]!.line).toContain("server/**");
  });

  test("AC-4.3 reorder, reformat, narrowing and unrelated keys do not fire", async () => {
    const base = bunfig("a/**", "b/**");
    const reordered = `[test]\ncoveragePathIgnorePatterns = [\n  "b/**",\n  "a/**",\n]\n`;
    const cases: Tree[] = [{ "bunfig.toml": reordered }, { "bunfig.toml": bunfig("a/**") }, { "bunfig.toml": `${base}coverage = true\n` }];
    for (const head of cases) {
      const entry = await run(repo({ "bunfig.toml": base }, head));
      expect(entry.status).toBe("pass");
      expect(entry.violations).toEqual([]);
    }
  });

  test("AC-4.4 a broader replacement names only the new pattern", async () => {
    const entry = await run(repo({ "bunfig.toml": bunfig("server/core/a.ts") }, { "bunfig.toml": bunfig("server/core/**") }));
    expect(entry.violations.map((v) => v.line)).toEqual(["server/core/**"]);
  });

  test("AC-4.5 an unparsable config is reported and does not hide a directive", async () => {
    const entry = await run(repo({ "a.ts": "const x = 1;\n", "bunfig.toml": bunfig("tests/**") }, { "a.ts": "// @ts-ignore\nconst x = 1;\n", "bunfig.toml": "coveragePathIgnorePatterns = [\n" }));
    expect(entry.status).toBe("fail");
    expect(entry.violations.some((v) => v.file === "a.ts" && v.line === "// @ts-ignore")).toBe(true);
    expect(entry.violations.some((v) => v.file === "bunfig.toml" && v.message.includes("could not be parsed"))).toBe(true);
  });
});

describe("lint exclusions in configuration", () => {
  const flat = (...patterns: string[]) => `export default [{ ignores: [${patterns.map((p) => JSON.stringify(p)).join(", ")}] }];\n`;

  test("AC-5.1 reports a new ignore in the flat config", async () => {
    const entry = await run(repo({ "eslint.config.js": flat("dist/**") }, { "eslint.config.js": flat("dist/**", "client/**") }));
    expect(entry.status).toBe("fail");
    expect(entry.violations).toHaveLength(1);
    expect(entry.violations[0]!.file).toBe("eslint.config.js");
    expect(entry.violations[0]!.line).toBe("client/**");
    expect(entry.violations[0]!.message).toContain("lint exclusion");
  });

  test.each([
    ["globalIgnores", 'import { globalIgnores } from "eslint/config";\nexport default [globalIgnores(["client/**"])];\n', "client/**"],
    ["a glob containing a bracket", 'export default [{ ignores: ["src/[a]/**", "later/**"] }];\n', "later/**"],
  ])("AC-5.1 reports %s", async (_name, config, expected) => {
    const entry = await run(repo({}, { "eslint.config.js": config }));
    expect(entry.violations.map((v) => v.line)).toContain(expected);
  });

  test("AC-5.2a reports a new .eslintignore line", async () => {
    const entry = await run(repo({ ".eslintignore": "dist/\n" }, { ".eslintignore": "dist/\nserver/\n" }));
    expect(entry.violations.map((v) => [v.file, v.line])).toEqual([[".eslintignore", "server/"]]);
  });

  test("AC-5.2b a comment or blank line in .eslintignore is not reported", async () => {
    const entry = await run(repo({ ".eslintignore": "dist/\n" }, { ".eslintignore": "dist/\n\n# build output\n" }));
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });

  test("AC-5.3a dropping an ignore passes", async () => {
    const entry = await run(repo({ "eslint.config.js": flat("dist/**", "client/**") }, { "eslint.config.js": flat("dist/**") }));
    expect(entry.status).toBe("pass");
  });

  test("AC-5.3b a new config with ignores is reported", async () => {
    const entry = await run(repo({}, { "eslint.config.js": flat("server/**") }));
    expect(entry.violations.map((v) => [v.file, v.line])).toEqual([["eslint.config.js", "server/**"]]);
  });
});

describe("lines that are not additions", () => {
  test("AC-6.1 a directive on a context line is not reported", async () => {
    const r = repo({ "a.ts": "// eslint-disable-next-line\nconst y = 1;\n" }, { "a.ts": "// eslint-disable-next-line\nconst y = 1;\nconst z = 3;\n" });
    expect(r.diff).toContain(" // eslint-disable-next-line");
    const entry = await run(r);
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });

  test("AC-6.2 file headers and hunk headers are not read as content", async () => {
    const diff = [
      "diff --git a/scripts/eslint-disable-notes.md b/scripts/eslint-disable-notes.md",
      "--- a/scripts/eslint-disable-notes.md",
      "+++ b/scripts/eslint-disable-notes.md",
      "@@ -1,3 +1,4 @@ // @ts-ignore handler",
      " one",
      " two",
      "+three",
      " four",
      "",
    ].join("\n");
    const entry = await checkSuppressions(withDiff(diff));
    expect(entry.violations).toEqual([]);
    expect(entry.status).toBe("pass");
  });

  test("AC-6.3 a context directive is ignored beside a real added one", async () => {
    const entry = await checkSuppressions(withDiff(handDiff("a.ts", [" // @ts-ignore", "+// c8 ignore next"])));
    expect(entry.violations.map((v) => v.line)).toEqual(["// c8 ignore next"]);
  });
});

describe("removals", () => {
  test("AC-7.1 removed directives produce no violation", async () => {
    const entry = await run(repo({ "a.ts": "// @ts-ignore\n// eslint-disable-next-line\nconst x = 1;\n" }, { "a.ts": "const x = 1;\n" }));
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
    expect(entry.summary).toContain("No suppressions were added");
  });

  test("AC-7.2 replacing a directive reports only the added one", async () => {
    const entry = await checkSuppressions(withDiff(handDiff("a.ts", ["-// eslint-disable-next-line no-console", "+// eslint-disable-next-line no-alert"])));
    expect(entry.violations.map((v) => v.line)).toEqual(["// eslint-disable-next-line no-alert"]);
  });

  test("AC-7.3a deleting a file with directives passes", async () => {
    const entry = await run(repo({ "client/legacy.ts": "// @ts-ignore\nconst x = 1;\n" }, { "client/legacy.ts": null }));
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });

  test("AC-7.3b deleting the coverage exclusion passes", async () => {
    const entry = await run(repo({ "bunfig.toml": '[test]\ncoveragePathIgnorePatterns = ["tests/**"]\n' }, { "bunfig.toml": "[test]\n" }));
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  });

  test("AC-7.4 an empty diff passes", async () => {
    const entry = await checkSuppressions({ ...withDiff("") });
    expect(entry).toMatchObject({ id: "suppressions", status: "pass", violations: [] });
    expect(entry.title).not.toBe("");
    expect(entry.summary).not.toBe("");
  });
});
