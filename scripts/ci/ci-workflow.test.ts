import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dir, "..", "..");
const read = (f: string) => readFileSync(path.join(root, f), "utf8");
const wf: any = Bun.YAML.parse(read(".github/workflows/ci.yml"));
const pkg = JSON.parse(read("package.json"));
const steps: any[] = wf.jobs.check.steps;
const runOf = (s: any): string => s.run ?? "";

/** The `bun test` invocations a command line causes, expanding package.json scripts. */
function bunTests(cmd: string): string[] {
  const out: string[] = [];
  for (const line of cmd.split(/\n|&&|;/).map((l) => l.trim())) {
    const run = line.match(/^bun run (\S+)(.*)$/);
    if (run && pkg.scripts[run[1]!]) out.push(...bunTests(pkg.scripts[run[1]!] + run[2]));
    else if (/^bun test\b/.test(line)) out.push(line);
  }
  return out;
}
const testSteps = steps.filter((s) => bunTests(runOf(s)).length > 0);
const GATE = "Abaniumbay/quality-gate@latest";
const gateSteps = steps.filter((s) => String(s.uses).startsWith("Abaniumbay/quality-gate"));
const gateIdx = steps.indexOf(gateSteps[0]);
const testIdx = steps.indexOf(testSteps[0]);

// The e2e and image jobs as they are on main; this item must not change them.
const UNCHANGED_JOBS = {"e2e": {"runs-on": "ubuntu-latest", "timeout-minutes": 20, "steps": [{"uses": "actions/checkout@v7"}, {"uses": "oven-sh/setup-bun@v2", "with": {"bun-version": "1.5.0"}}, {"run": "bun install --frozen-lockfile"}, {"run": "bunx playwright install --with-deps chromium"}, {"run": "bun run e2e"}, {"uses": "actions/upload-artifact@v7", "if": "failure()", "with": {"name": "e2e-traces-and-screenshots", "path": "test-results/\nplaywright-report/\n", "if-no-files-found": "ignore"}}]}, "image": {"runs-on": "ubuntu-latest", "timeout-minutes": 15, "steps": [{"uses": "actions/checkout@v7"}, {"uses": "docker/build-push-action@v7", "with": {"context": ".", "push": false}}]}};

/** The full CI: every run except a push to a Conveyor branch, which gets the quick checks until run-ci is added. */
const FULL_CI = "github.event_name != 'pull_request' || github.event.label.name == 'run-ci' || (github.event.action != 'labeled' && !startsWith(github.head_ref, 'conveyor/'))";

describe("CI check job: test and build", () => {
  test("AC-1.1 runs the whole suite once, writing LCOV", () => {
    expect(testSteps).toHaveLength(1);
    const calls = bunTests(runOf(testSteps[0]));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("--coverage");
    expect(calls[0]).toContain("--coverage-reporter=lcov");
    for (const dir of ["./server", "./client", "./features", "./tests", "./scripts"]) expect(calls[0]).toContain(dir);
  });

  test("AC-1.2 keeps typecheck and build", () => {
    expect(steps.some((s) => /bun run typecheck|tsc --noEmit/.test(runOf(s)))).toBe(true);
    expect(steps.some((s) => runOf(s).trim() === "bun run build")).toBe(true);
  });

  test("AC-1.3 keeps the workflow, trigger and jobs", () => {
    expect(wf.name).toBe("CI");
    expect(wf.on).toEqual({ pull_request: { types: ["opened", "synchronize", "reopened", "labeled"] } });
    expect(Object.keys(wf.jobs)).toEqual(["check", "e2e", "image", "quick", "gate"]);
    expect(wf.jobs.gate.needs).toEqual(["check", "e2e", "image"]);
    for (const name of wf.jobs.gate.needs) expect(wf.jobs[name].if).toBe(FULL_CI);
    expect(wf.jobs.check["runs-on"]).toBe("ubuntu-latest");
    expect(steps.find((s) => s.uses?.startsWith("oven-sh/setup-bun"))?.with["bun-version"]).toBe("1.5.0");
    const { if: e2eWhen, ...e2e } = wf.jobs.e2e;
    const { if: imageWhen, ...image } = wf.jobs.image;
    expect({ e2e, image }).toEqual(UNCHANGED_JOBS);
  });
});

describe("CI check job: shared quality gate", () => {
  test("AC-1.1 runs the latest-release action once, after the tests, never skipped", () => {
    expect(gateSteps).toHaveLength(1);
    expect(gateSteps[0].uses).toBe(GATE);
    expect(gateIdx).toBeGreaterThan(testIdx);
    expect(gateSteps[0].if).toBeUndefined();
    expect(gateSteps[0]["continue-on-error"]).toBeUndefined();
  });

  test("AC-1.2 the old quality wiring is gone", () => {
    for (const s of steps) {
      const text = JSON.stringify(s);
      expect(text).not.toMatch(new RegExp(["bun run " + "quality", "quality/" + "main", "base" + "line", "BASE_" + "TOTAL", "--base-" + "total", "pip " + "install", "liz" + "ard"].join("|"), "i"));
      expect(s.id).toBeUndefined();
    }
  });

  test("AC-2.1 the checkout keeps the full history", () => {
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout"));
    expect(checkout.with["fetch-depth"]).toBe(0);
  });

  test("AC-3.1 the job may read Actions data and nothing is writable", () => {
    const perms = { ...wf.permissions, ...wf.jobs.check.permissions };
    expect(perms.actions).toBe("read");
    expect(perms.contents).toBe("read");
    const allPerms = [wf.permissions, ...Object.values<any>(wf.jobs).map((j) => j.permissions)].filter(Boolean);
    for (const p of allPerms) {
      if (typeof p === "string") expect(p).not.toMatch(/write/);
      else for (const v of Object.values(p)) expect(v).not.toMatch(/write/);
    }
  });

  test("AC-4.1 the action itself uploads quality-report, so no step renames, disables or duplicates it", () => {
    // The action uploads quality-report.json as the artifact quality-report; its inputs report-artifact (default quality-report) must stay unset.
    expect(gateSteps[0].with?.["report-artifact"]).toBeUndefined();
    const uploads = Object.values<any>(wf.jobs).flatMap((j) => j.steps).filter((s) => s.uses?.startsWith("actions/upload-artifact"));
    expect(uploads.filter((s) => s.with.name === "quality-report")).toHaveLength(0);
  });

  test("AC-33.1 no step installs Python requirements or lizard", () => {
    const runText = Object.values<any>(wf.jobs).flatMap((j) => j.steps).map(runOf).join("\n");
    expect(runText).not.toMatch(/pip install|requirements\.txt|lizard/i);
  });

  test("every action is pinned", () => {
    const all = Object.values<any>(wf.jobs).flatMap((j) => j.steps);
    for (const s of all) {
      if (!s.uses) continue;
      if (String(s.uses).startsWith("Abaniumbay/quality-gate")) expect(s.uses).toBe(GATE);
      else expect(s.uses).toMatch(/@(v\d+(\.\d+\.\d+)?|[0-9a-f]{40})$/);
    }
    for (const v of Object.values<string>({ ...pkg.dependencies, ...pkg.devDependencies })) expect(v).toMatch(/^\d/);
  });
});
