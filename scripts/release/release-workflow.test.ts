import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const workflow = Bun.YAML.parse(readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8")) as any;
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const steps: any[] = workflow.jobs.release.steps;
const indexOf = (pred: (s: any) => boolean): number => {
  const i = steps.findIndex(pred);
  expect(i).toBeGreaterThanOrEqual(0);
  return i;
};
const runs = (s: any, needle: string): boolean => typeof s.run === "string" && s.run.includes(needle);
const uploads = (name: string) => (s: any) => String(s.uses).startsWith("actions/upload-artifact@") && s.with?.name === name;
const GATE = "Abaniumbay/quality-gate@latest";

/** Every command a step runs, with `bun run <script>` expanded through package.json. */
function commands(step: any): string[] {
  const out: string[] = [];
  const expand = (line: string): void => {
    for (const part of line.split(/&&|\n/).map((p) => p.trim()).filter(Boolean)) {
      const m = /^bun run (\S+)/.exec(part);
      if (m && pkg.scripts[m[1]!]) expand(pkg.scripts[m[1]!]);
      else out.push(part);
    }
  };
  if (typeof step.run === "string") expand(step.run);
  return out;
}

const testIdx = () => indexOf((s) => commands(s).some((c) => c.startsWith("bun test")));
const gateIdx = () => indexOf((s) => s.uses === GATE);
const imageSteps = () => [
  indexOf((s) => String(s.uses).startsWith("docker/login-action")),
  indexOf((s) => String(s.uses).startsWith("docker/build-push-action")),
  indexOf((s) => s.name === "Tag the release"),
  indexOf((s) => s.name === "Deploy"),
];

describe("AC-1 one coverage test run", () => {
  test("AC-1.1 the job runs the whole suite once, with lcov coverage", () => {
    const invocations = steps.flatMap(commands).filter((c) => c.startsWith("bun test"));
    expect(invocations).toHaveLength(1);
    const own = invocations[0]!;
    for (const target of pkg.scripts.test.replace("bun test ", "").split(" ")) expect(own).toContain(target);
    expect(own).toContain("--coverage");
    expect(own).toContain("--coverage-reporter=lcov");
    expect(own).not.toContain("--coverage-dir");
  });

  test("AC-1.2 trigger, typecheck and release steps are kept in order", () => {
    expect(workflow.on).toEqual({ push: { branches: ["main"] } });
    expect(workflow.concurrency).toEqual({ group: "quesshi-release", "cancel-in-progress": false });
    expect(workflow.jobs.release.environment).toBe("production");
    expect(steps[0].with["fetch-depth"]).toBe(0);
    expect(workflow.permissions).toEqual({ contents: "write", packages: "write", actions: "read" });
    const order = [
      indexOf((s) => commands(s).some((c) => c === "tsc --noEmit")),
      indexOf((s) => runs(s, "playwright install")),
      indexOf((s) => runs(s, "bun run e2e")),
      indexOf((s) => s.if === "failure()" && s.with?.name === "e2e-traces-and-screenshots"),
      indexOf((s) => s.name === "Version from the date"),
      indexOf((s) => String(s.uses).startsWith("docker/login-action")),
      indexOf((s) => String(s.uses).startsWith("docker/build-push-action")),
      indexOf((s) => s.name === "Tag the release"),
      indexOf((s) => s.name === "Deploy"),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("AC-5 shared quality gate", () => {
  test("AC-5.1 follows the latest release, runs once, after the tests and before any image, tag or deploy step", () => {
    expect(steps.filter((s) => String(s.uses).startsWith("Abaniumbay/quality-gate"))).toHaveLength(1);
    expect(gateIdx()).toBeGreaterThan(testIdx());
    for (const i of imageSteps()) expect(gateIdx()).toBeLessThan(i);
  });

  test("AC-5.2 Bun is pinned and the old quality plumbing is gone", () => {
    const found = steps.filter((s) => String(s.uses).startsWith("oven-sh/setup-bun@"));
    expect(found).toHaveLength(1);
    expect(found[0].with["bun-version"]).toBe("1.5.0");
    const text = JSON.stringify(steps);
    expect(text).not.toMatch(new RegExp(["bun run " + "quality", "pip " + "install", "requirements\\.txt", "liz" + "ard"].join("|"), "i"));
    expect(workflow.permissions.actions).toBe("read");
  });

  test("AC-5.3 the gate compares against the commit before the push, not the new main", () => {
    expect(steps[gateIdx()].with.base).toBe("${{ github.event.before }}");
  });

  test("AC-6.1 a failing gate stops the release", () => {
    const gate = steps[gateIdx()];
    expect(gate["continue-on-error"]).toBeUndefined();
    expect(gate.if).toBeUndefined();
    expect(workflow.jobs.release["continue-on-error"]).toBeUndefined();
    const gated = [...imageSteps(), indexOf((s) => s.name === "Version from the date")];
    for (const i of gated) {
      expect(i).toBeGreaterThan(gateIdx());
      expect(String(steps[i].if)).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
      expect(steps[i]["continue-on-error"]).toBeUndefined();
    }
    const after = steps.slice(gateIdx() + 1).filter((s) => /always\(\)|failure\(\)/.test(String(s.if)));
    for (const s of after) expect(String(s.uses)).toStartWith("actions/upload-artifact@");
  });
});

describe("AC-30 the old baseline is gone", () => {
  test("AC-30.1 no step looks up a previous baseline", () => {
    expect(JSON.stringify(steps)).not.toMatch(new RegExp("Find the previous|coverage-" + "baseline"));
  });

  test("AC-31.1 no step writes or uploads the old baseline", () => {
    expect(steps.some(uploads("coverage-" + "baseline"))).toBe(false);
    expect(steps.some((s) => s.name === "Write the coverage baseline")).toBe(false);
    expect(steps.some(uploads("quality-report"))).toBe(false);
  });
});
