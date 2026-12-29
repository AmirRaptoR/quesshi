import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dir, "..", "..");
const raw = readFileSync(path.join(root, "quality/config.toml"), "utf8");
const config = Bun.TOML.parse(raw) as any;
const limits = config.limits;
const suites: any[] = config.coverage;

/** Whether a glob of the gate's dialect (`*` one folder, `**` any depth, `{a,b}`, no `/` = a name anywhere) matches a path. */
function matches(glob: string, file: string): boolean {
  const body = glob.includes("/") ? glob : `**/${glob}`;
  let re = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (body.startsWith("**/", i)) { re += "(?:.*/)?"; i += 2; }
    else if (c === "*") re += "[^/]*";
    else if (c === "{") re += "(?:";
    else if (c === "}") re += ")";
    else if (c === ",") re += "|";
    else re += c.replace(/[.+?^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`).test(file);
}
const inScope = (include: string[] | undefined, exclude: string[] | undefined, file: string) =>
  (!include || include.some((g) => matches(g, file))) && !(exclude ?? []).some((g) => matches(g, file));

describe("quality/config.toml", () => {
  test("AC-10.1 cyclomatic complexity is 15", () => expect(limits["cyclomatic-complexity"]).toBe(15));
  test("AC-11.1 function length is 80 lines", () => expect(limits["function-lines"]).toBe(80));
  test("AC-12.1 parameter count is 6", () => expect(limits.parameters).toBe(6));
  test("AC-13.1 changed-line coverage is 80", () => expect(limits["changed-line-coverage"]).toBe(80));

  test("AC-14.1 one coverage suite reads Bun's lcov file", () => {
    expect(suites).toHaveLength(1);
    expect(suites[0].format).toBe("lcov");
    expect(suites[0].report).toBe("coverage/lcov.info");
  });

  test("AC-15.1 the coverage scope leaves out nothing today's check counts", () => {
    const files = ["scripts/ci/ci-workflow.test.ts", "scripts/e2e.ts", "tests/support/app.ts", "e2e/phone.spec.ts", "server/core/rooms.ts", "server/core/rooms.test.ts", "client/app.tsx", "features/trivia/scoring.ts"];
    for (const f of files) expect(inScope(suites[0].include, suites[0].exclude, f)).toBe(true);
    expect(suites[0].exclude ?? []).toEqual([]);
    expect(readFileSync(path.join(root, "bunfig.toml"), "utf8")).toMatch(/^coverageSkipTestFiles = false$/m);
  });

  test("AC-16.1 the complexity scope covers every .ts and .tsx under server, client and features", () => {
    const files = ["server/core/rooms.ts", "server/app.tsx", "client/app.tsx", "client/features.ts", "features/trivia/kinds/choice.ts", "features/polls/client/index.tsx", "server/core/rooms.test.ts", "features/a/b/c/d.ts"];
    for (const f of files) expect(inScope(config.complexity?.include, config.complexity?.exclude, f)).toBe(true);
  });

  test("AC-17.1 total coverage may not fall below 80 and may not drop from the base", () => {
    expect(limits["total-coverage"]).toBeGreaterThanOrEqual(80);
    expect(limits["total-coverage-drop"]).toBe(0);
  });

  test("AC-18.1 no exclusion or allowance", () => {
    expect(config.complexity?.exclude ?? []).toEqual([]);
    for (const s of suites) expect(s.exclude ?? []).toEqual([]);
    expect(suites[0].unreported ?? "uncovered").toBe("uncovered");
    expect(config.suppressions?.allow ?? []).toEqual([]);
    expect(raw).not.toMatch(/^\s*(exclude|allow|ignore)\b/m);
    expect(raw).not.toContain("[[suppressions.allow]]");
  });

  test("AC-19.1 the architecture check runs this repository's script with format lines", () => {
    expect(config.architecture).toHaveLength(1);
    expect(config.architecture[0].command).toEqual(["bun", "scripts/architecture.ts"]);
    expect(config.architecture[0].format).toBe("lines");
    expect(existsSync(path.join(root, "scripts/architecture.ts"))).toBe(true);
  });
});
