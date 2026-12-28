import { describe, expect, test } from "bun:test";
import { checkCoverage } from "./coverage";

const P = "coverage/lcov.info";

const addDiff = (file: string, lines: string[], start = 1): string =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${start - 1},0 +${start},${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    "",
  ].join("\n");

const code = (n: number): string[] => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`);

const lcov = (file: string, da: Array<[number, number]>, lfLh?: [number, number]): string =>
  [
    "TN:",
    `SF:${file}`,
    ...da.map(([l, h]) => `DA:${l},${h}`),
    `LF:${lfLh ? lfLh[0] : da.length}`,
    `LH:${lfLh ? lfLh[1] : da.filter(([, h]) => h > 0).length}`,
    "end_of_record",
    "",
  ].join("\n");

const run = (diff: string, l: string, threshold = 80, baseTotal?: number) =>
  checkCoverage({ diff, lcov: l, lcovPath: P, threshold, baseTotal });

const hitMiss = (hit: number, miss: number): Array<[number, number]> => [
  ...Array.from({ length: hit }, (_, i): [number, number] => [i + 1, 1]),
  ...Array.from({ length: miss }, (_, i): [number, number] => [hit + i + 1, 0]),
];

const totals = (lh: number, lf: number) => lcov("src/t.ts", [], [lf, lh]);

describe("changed-line coverage", () => {
  test("AC-1.1 below threshold fails with measurement and uncovered lines", () => {
    const e = run(addDiff("src/a.ts", code(5)), lcov("src/a.ts", hitMiss(3, 2)));
    expect(e.title).toBe("coverage");
    expect(e.status).toBe("fail");
    expect(e.summary).toContain("60");
    expect(e.summary).toContain("80");
    expect(e.summary).toContain("3 / 5");
    expect(e.violations.map((v) => [v.file, v.line])).toEqual([["src/a.ts", 4], ["src/a.ts", 5]]);
  });

  test("AC-1.2 76.67 fails against 77", () => {
    const e = run(addDiff("src/b.ts", code(30)), lcov("src/b.ts", hitMiss(23, 7)), 77);
    expect(e.status).toBe("fail");
  });

  test("AC-1.3 deleted and context lines are ignored, hunks map to head lines", () => {
    const diff = [
      "diff --git a/src/c.ts b/src/c.ts",
      "--- a/src/c.ts",
      "+++ b/src/c.ts",
      "@@ -10,3 +10,2 @@",
      "-old1();",
      "-old2();",
      "+const a = 1;",
      " keep();",
      "@@ -40,1 +39,2 @@",
      " keep2();",
      "+const b = 2;",
      "",
    ].join("\n");
    const e = run(diff, lcov("src/c.ts", [[10, 1], [11, 0], [12, 0], [40, 1]]));
    expect(e.status).toBe("pass");
    expect(e.summary).toContain("2 / 2");
    expect(e.violations).toEqual([]);
  });

  test("AC-2.1 equal to threshold passes", () => {
    const e = run(addDiff("src/a.ts", code(5)), lcov("src/a.ts", hitMiss(4, 1)));
    expect(e.status).toBe("pass");
    expect(e.summary).toContain("80%");
    expect(e.violations).toEqual([]);
  });

  test("AC-2.2 87.5 equals 87.5", () => {
    const e = run(addDiff("src/a.ts", code(8)), lcov("src/a.ts", hitMiss(7, 1)), 87.5);
    expect(e.status).toBe("pass");
  });
});

describe("files absent from LCOV", () => {
  const other = lcov("src/other.ts", [[1, 1]]);

  test("AC-3.1 counts as uncovered", () => {
    const e = run(addDiff("src/never-loaded.ts", ["export const x = 1;", "export const y = 2;"]), other);
    expect(e.status).toBe("fail");
    expect(e.violations.map((v) => [v.file, v.line])).toEqual([["src/never-loaded.ts", 1], ["src/never-loaded.ts", 2]]);
  });

  test("AC-3.2 absent line is in the denominator", () => {
    const diff = addDiff("src/covered.ts", code(4)) + addDiff("src/never-loaded.ts", ["export const x = 1;"]);
    const l = lcov("src/covered.ts", hitMiss(4, 0));
    expect(run(diff, l, 80).status).toBe("pass");
    expect(run(diff, l, 81).status).toBe("fail");
  });

  test("AC-3.3 blank and comment lines are not executable", () => {
    const e = run(addDiff("src/never-loaded.ts", ["", "// comment", " * doc", "export const x = 1;"]), other);
    expect(e.status).toBe("fail");
    expect(e.summary).toContain("0 / 1");
    expect(e.violations.map((v) => v.line)).toEqual([4]);
  });
});

describe("non-executable and deleted lines", () => {
  test("AC-4.1 line without DA record is excluded", () => {
    const e = run(addDiff("src/a.ts", code(5)), lcov("src/a.ts", hitMiss(4, 0)), 100);
    expect(e.status).toBe("pass");
    expect(e.summary).toContain("4 / 4");
    expect(e.violations).toEqual([]);
  });

  test("AC-4.2 deleted lines never count", () => {
    const diff = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -5,2 +4,0 @@", "-x();", "-y();", ""].join("\n");
    const e = run(diff, lcov("src/a.ts", [[4, 0], [5, 0]]));
    expect(e.status).toBe("pass");
    expect(e.violations).toEqual([]);
  });

  test("AC-4.3 deleted file contributes nothing", () => {
    const del = [
      "diff --git a/src/old.ts b/src/old.ts",
      "deleted file mode 100644",
      "--- a/src/old.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-a();",
      "-b();",
      "",
    ].join("\n");
    const e = run(del + addDiff("src/a.ts", code(1)), lcov("src/a.ts", [[1, 1]]));
    expect(e.status).toBe("pass");
    expect(e.summary).toContain("1 / 1");
  });
});

describe("no changed executable lines", () => {
  test("AC-5.1 empty diff passes", () => {
    const e = run("", lcov("src/a.ts", [[1, 0]]));
    expect(e.status).toBe("pass");
    expect(e.violations).toEqual([]);
    expect(e.summary).not.toMatch(/NaN|Infinity/);
    expect(e.summary).toContain("No changed executable lines");
  });

  test("AC-5.2 only non-executable changes pass at 100", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3,1 +3,2 @@",
      "-gone();",
      "+",
      "+// note",
      "",
    ].join("\n");
    const e = run(diff, lcov("src/a.ts", [[1, 1]]), 100);
    expect(e.status).toBe("pass");
    expect(e.violations).toEqual([]);
    expect(e.summary).not.toMatch(/NaN|Infinity/);
  });
});

describe("total coverage", () => {
  test("AC-6.1 below base fails and points at the LCOV file", () => {
    const l = lcov("src/a.ts", [], [50, 39]) + lcov("src/b.ts", [], [50, 39]);
    const e = run("", l, 80, 80);
    expect(e.status).toBe("fail");
    expect(e.summary).toContain("78");
    expect(e.summary).toContain("80");
    expect(e.violations).toHaveLength(1);
    expect(e.violations[0]?.file).toBe(P);
    expect("line" in (e.violations[0] ?? {})).toBe(false);
  });

  test("AC-6.2 comparison is unrounded", () => {
    expect(run("", totals(7999, 10000), 80, 80).status).toBe("fail");
  });

  test("AC-6.3 uses summed population and tolerates empty files", () => {
    const l = lcov("a.ts", [], [2, 2]) + lcov("b.ts", [], [98, 78]) + lcov("c.ts", [], [0, 0]);
    const e = run("", l, 80, 80);
    expect(e.status).toBe("pass");
    expect(e.summary).toContain("Total line coverage 80%");
    expect(e.summary).not.toMatch(/NaN|Infinity/);
    // Below the 80% minimum a total may not drop under the base.
    const low = lcov("a.ts", [], [2, 2]) + lcov("b.ts", [], [98, 77]);
    expect(run("", low, 80, 80.5).status).toBe("fail");
  });

  test("AC-7.1 equal total passes", () => {
    const e = run("", totals(80, 100), 80, 80);
    expect(e.status).toBe("pass");
    expect(e.violations).toEqual([]);
    expect(e.summary).toContain("80%");
  });

  test("AC-7.2 fractional equality and higher both pass", () => {
    expect(run("", totals(1999, 2500), 80, (1999 / 2500) * 100).status).toBe("pass");
    expect(run("", totals(2000, 2500), 80, (1999 / 2500) * 100).status).toBe("pass");
  });

  test("AC-7.3 changed and total are independent", () => {
    const l = lcov("src/a.ts", hitMiss(3, 2), [100, 80]);
    const e = run(addDiff("src/a.ts", code(5)), l, 80, 80);
    expect(e.status).toBe("fail");
    expect(e.violations.every((v) => v.file === "src/a.ts")).toBe(true);
    expect(e.summary).toContain("60%");
    expect(e.summary).toContain("80%");
  });
});

describe("missing base total", () => {
  const sentence = "only changed-line coverage was checked";

  test("AC-8.1 says only changed-line coverage was checked", () => {
    const e = run(addDiff("src/a.ts", code(2)), lcov("src/a.ts", hitMiss(2, 0)));
    expect(e.status).toBe("pass");
    expect(e.summary).toContain(sentence);
    expect(e.violations).toEqual([]);
  });

  test("AC-8.2 statement present on failure, absent with a base", () => {
    const failing = run(addDiff("src/a.ts", code(5)), lcov("src/a.ts", hitMiss(3, 2)));
    expect(failing.status).toBe("fail");
    expect(failing.summary).toContain(sentence);
    expect(failing.summary).toContain("60");
    const withBase = run(addDiff("src/a.ts", code(2)), lcov("src/a.ts", hitMiss(2, 0), [10, 10]), 80, 80);
    expect(withBase.summary).not.toContain(sentence);
  });

  test("AC-8.3 low total never fails without a base", () => {
    const e = run(addDiff("src/a.ts", code(2)), lcov("src/a.ts", hitMiss(2, 0), [100, 10]));
    expect(e.status).toBe("pass");
    expect(e.violations).toEqual([]);
  });
});

describe("non-code files", () => {
  test("lines added to files Bun never instruments are ignored", () => {
    const diff = addDiff("docs/x.md", ["# Title", "text"]) + addDiff("db/001.sql", ["create table t (id int);"]);
    const e = run(diff, lcov("src/other.ts", [[1, 1]]), 100);
    expect(e.status).toBe("pass");
    expect(e.violations).toEqual([]);
  });
});
