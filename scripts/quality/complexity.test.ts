import { describe, expect, test } from "bun:test";
import { evaluateComplexity, lizardAvailable, measure, type FunctionMetrics } from "./complexity";
import type { FileChange } from "./diff";

const limits = { cyclomaticComplexity: 15, linesOfCode: 80, parameters: 6 };

function fn(name: string, start: number, end: number, metrics: Partial<Pick<FunctionMetrics, "cyclomaticComplexity" | "linesOfCode" | "parameters">> = {}): FunctionMetrics {
  return { name, key: `${name} ( )#0`, start, end, cyclomaticComplexity: 1, linesOfCode: 5, parameters: 0, ...metrics };
}

const changed = (path: string, lines: number[], basePath: string | null = path): FileChange => ({ path, basePath, added: lines.map((line) => ({ line, text: "" })) });

describe("evaluateComplexity", () => {
  test("an added function above a limit is a violation for that metric", () => {
    const check = evaluateComplexity({
      changes: [changed("server/a.ts", [10])],
      head: new Map([["server/a.ts", [fn("handle", 5, 40, { cyclomaticComplexity: 17 })]]]),
      base: new Map([["server/a.ts", []]]),
      limits,
    });

    expect(check.violations).toEqual([{ file: "server/a.ts", line: 5, message: "handle(): cyclomatic complexity 17, limit 15" }]);
  });

  test("a modified function crossing a limit is a violation that names its base value", () => {
    const check = evaluateComplexity({
      changes: [changed("server/a.ts", [10])],
      head: new Map([["server/a.ts", [fn("handle", 5, 120, { linesOfCode: 95 })]]]),
      base: new Map([["server/a.ts", [fn("handle", 5, 90, { linesOfCode: 70 })]]]),
      limits,
    });

    expect(check.violations).toEqual([{ file: "server/a.ts", line: 5, message: "handle(): lines of code 95, limit 80 (70 on the base branch)" }]);
  });

  test("a modified function already over a limit that grows is a violation", () => {
    const check = evaluateComplexity({
      changes: [changed("server/a.ts", [10])],
      head: new Map([["server/a.ts", [fn("handle", 5, 40, { parameters: 8 })]]]),
      base: new Map([["server/a.ts", [fn("handle", 5, 40, { parameters: 7 })]]]),
      limits,
    });

    expect(check.violations).toEqual([{ file: "server/a.ts", line: 5, message: "handle(): parameters 8, limit 6 (7 on the base branch)" }]);
  });

  test("a modified function already over a limit that stays the same is no violation", () => {
    const check = evaluateComplexity({
      changes: [changed("server/a.ts", [10])],
      head: new Map([["server/a.ts", [fn("handle", 5, 40, { cyclomaticComplexity: 20 })]]]),
      base: new Map([["server/a.ts", [fn("handle", 5, 40, { cyclomaticComplexity: 20 })]]]),
      limits,
    });

    expect(check).toMatchObject({ status: "pass", violations: [] });
  });

  test("a modified function over a limit that shrinks is no violation", () => {
    const check = evaluateComplexity({
      changes: [changed("server/a.ts", [10])],
      head: new Map([["server/a.ts", [fn("handle", 5, 40, { cyclomaticComplexity: 18 })]]]),
      base: new Map([["server/a.ts", [fn("handle", 5, 40, { cyclomaticComplexity: 20 })]]]),
      limits,
    });

    expect(check).toMatchObject({ status: "pass", violations: [] });
  });

  test("an unchanged function over a limit in a modified file is no violation", () => {
    const check = evaluateComplexity({
      changes: [changed("server/a.ts", [60])],
      head: new Map([["server/a.ts", [fn("tangled", 5, 40, { cyclomaticComplexity: 30 }), fn("small", 55, 65)]]]),
      base: new Map([["server/a.ts", [fn("tangled", 5, 40, { cyclomaticComplexity: 30 }), fn("small", 55, 64)]]]),
      limits,
    });

    expect(check).toMatchObject({ status: "pass", violations: [] });
  });
});

const branches = Array.from({ length: 16 }, (_, i) => `  if (props.value === ${i}) return <b>${i}</b>;`).join("\n");

describe.skipIf(!lizardAvailable() && !process.env.CI)("measure with Lizard", () => {
  test("a changed function in real TSX over a limit is a violation", async () => {
    const path = "features/demo/client/view.tsx";
    const source = `export function View(props: { value: number }) {\n${branches}\n  return <i>none</i>;\n}\n`;

    const head = await measure([{ path, content: source }]);
    const check = evaluateComplexity({ changes: [changed(path, [2], null)], head, base: new Map(), limits });

    expect(check.violations).toEqual([{ file: path, line: 1, message: "View(): cyclomatic complexity 17, limit 15" }]);
  });
});
