import { describe, expect, test } from "bun:test";
import { parseDiff } from "./diff";
import { evaluateSuppressions, readExclusions } from "./suppressions";

const diffAdding = (file: string, lines: string[], context: string[] = []) =>
  parseDiff([`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `@@ -1,${context.length} +1,${context.length + lines.length} @@`, ...context.map((line) => ` ${line}`), ...lines.map((line) => `+${line}`)].join("\n"));
const noExclusions = { base: [], head: [] };

describe("suppression directives", () => {
  test("an added lint suppression is a violation", () => {
    const check = evaluateSuppressions({ changes: diffAdding("server/a.ts", ["// eslint-disable-next-line no-console", "console.log(1);"]), exclusions: noExclusions });

    expect(check.violations).toEqual([{ file: "server/a.ts", line: 1, message: "Adds a lint suppression (eslint-disable)" }]);
  });

  test("an added type or compiler warning suppression is a violation", () => {
    const check = evaluateSuppressions({ changes: diffAdding("server/a.ts", ["// @ts-expect-error the type is wrong", "use(value);"]), exclusions: noExclusions });

    expect(check.violations).toEqual([{ file: "server/a.ts", line: 1, message: "Adds a type or compiler warning suppression (@ts-expect-error)" }]);
  });

  test("an added coverage suppression is a violation", () => {
    const check = evaluateSuppressions({ changes: diffAdding("server/a.ts", ["/* c8 ignore next */", "if (rare) recover();"]), exclusions: noExclusions });

    expect(check.violations).toEqual([{ file: "server/a.ts", line: 1, message: "Adds a coverage suppression (c8 ignore)" }]);
  });

  test("a directive on a context line is no violation", () => {
    const check = evaluateSuppressions({ changes: diffAdding("server/a.ts", ["use(value);"], ["// @ts-ignore kept from before"]), exclusions: noExclusions });

    expect(check).toMatchObject({ status: "pass", violations: [] });
  });

  test("removing a directive is no violation", () => {
    const changes = parseDiff(["diff --git a/server/a.ts b/server/a.ts", "--- a/server/a.ts", "+++ b/server/a.ts", "@@ -1,2 +1 @@", "-// @ts-ignore", " use(value);"].join("\n"));

    const check = evaluateSuppressions({ changes, exclusions: noExclusions });

    expect(check).toMatchObject({ status: "pass", violations: [] });
  });
});

describe("tool exclusions", () => {
  test("excluding more source from coverage than the base is a violation", () => {
    const base = readExclusions(() => null);
    const head = readExclusions((file) => (file === "bunfig.toml" ? '[test]\ncoveragePathIgnorePatterns = ["features/trivia/**"]\n' : null));

    const check = evaluateSuppressions({ changes: [], exclusions: { base, head } });

    expect(check.violations).toEqual([{ file: "bunfig.toml", line: 2, message: 'Excludes more source from coverage: coveragePathIgnorePatterns gains "features/trivia/**"' }]);
  });

  test("excluding more source from the type check than the base is a violation", () => {
    const tsconfig = (include: string[], exclude: string[]) => JSON.stringify({ compilerOptions: {}, include, exclude }, null, 2);
    const base = readExclusions((file) => (file === "tsconfig.json" ? tsconfig(["server", "client"], []) : null));
    const head = readExclusions((file) => (file === "tsconfig.json" ? tsconfig(["server"], ["server/legacy"]) : null));

    const check = evaluateSuppressions({ changes: [], exclusions: { base, head } });

    expect(check.violations.map((v) => v.message)).toEqual(['Excludes more source from the type check: include loses "client"', 'Excludes more source from the type check: exclude gains "server/legacy"']);
  });
});

describe("scanned files", () => {
  test("prose and the checker's own files are not scanned", () => {
    const changes = [...diffAdding("docs/design.md", ["Never add @ts-ignore."]), ...diffAdding("scripts/quality/suppressions.ts", ['const lint = "eslint-disable";'])];

    const check = evaluateSuppressions({ changes, exclusions: noExclusions });

    expect(check).toMatchObject({ status: "pass", violations: [] });
  });
});
