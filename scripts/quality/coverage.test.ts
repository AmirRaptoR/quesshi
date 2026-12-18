import { describe, expect, test } from "bun:test";
import { estimatedExecutableLines, evaluateCoverage, parseLcov } from "./coverage";
import type { FileChange } from "./diff";

const lcov = parseLcov(["SF:server/a.ts", "DA:1,3", "DA:2,0", "DA:3,1", "DA:4,0", "DA:5,2", "LF:5", "LH:3", "end_of_record"].join("\n"));
const changed = (path: string, lines: number[]): FileChange => ({ path, basePath: path, added: lines.map((line) => ({ line, text: "" })) });
const run = (changes: FileChange[], options: { minimum?: number; baseline?: { coveredLines: number; executableLines: number } | null; read?: (file: string) => string } = {}) =>
  evaluateCoverage({ changes, lcov, lcovFile: "coverage/lcov.info", minimumChangedPercent: options.minimum ?? 80, baseline: options.baseline ?? null, readHead: options.read ?? (() => "") });

describe("changed-line coverage", () => {
  test("below the limit fails", () => {
    const check = run([changed("server/a.ts", [1, 2, 3])]);

    expect(check.status).toBe("fail");
  });

  test("equal to the limit passes", () => {
    const check = run([changed("server/a.ts", [1, 2, 3, 4])], { minimum: 50 });

    expect(check.status).toBe("pass");
  });

  test("a changed executable line in a file the tests never loaded counts as uncovered", () => {
    const check = run([changed("server/a.ts", [1]), changed("server/unloaded.ts", [1])], { minimum: 50, read: () => "export const loaded = start();\n" });

    expect(check.summary).toStartWith("Changed lines 50.0% covered (1 of 2, limit 50%)");
  });

  test("a changed non-executable line is not counted", () => {
    const check = run([changed("server/a.ts", [1, 6])], { minimum: 100 });

    expect(check.summary).toStartWith("Changed lines 100.0% covered (1 of 1, limit 100%)");
  });

  test("a change with no executable lines passes", () => {
    const check = run([changed("server/a.ts", [6, 7]), changed("docs/design.md", [1])], { minimum: 100 });

    expect(check.status).toBe("pass");
  });
});

describe("total coverage", () => {
  test("below the base total fails", () => {
    const check = run([], { baseline: { coveredLines: 61, executableLines: 100 } });

    expect(check.violations).toEqual([{ file: "coverage/lcov.info", message: "Total line coverage 60.00% (3 of 5) is below the base branch's 61.00% (61 of 100)" }]);
  });

  test("equal to the base total passes", () => {
    const check = run([], { baseline: { coveredLines: 6, executableLines: 10 } });

    expect(check.status).toBe("pass");
  });

  test("without a base total the summary says only changed lines were checked", () => {
    const check = run([changed("server/a.ts", [1])]);

    expect(check.summary).toContain("no base total is available, so only changed-line coverage was checked");
  });
});

describe("estimatedExecutableLines", () => {
  test("skips what Bun never counts: blank lines, comments, type-only code and closing braces", () => {
    const source = [
      'import type { Clock } from "./clock";',
      'import { live } from "./live";',
      "/**",
      " * A comment.",
      " */",
      "export interface View {",
      "  phase: string;",
      "}",
      "export type Id = string | number;",
      "",
      "export function start(clock: Clock) {",
      "  // why",
      "  return live(clock);",
      "}",
    ].join("\n");

    expect([...estimatedExecutableLines(source)]).toEqual([2, 11, 13]);
  });
});
