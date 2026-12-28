import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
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
const isQuality = (s: any) => /bun run quality\b|bun scripts\/quality\/main\.ts/.test(runOf(s));
const qualityIdx = steps.findIndex(isQuality);
const testIdx = steps.indexOf(testSteps[0]);
const quality = steps[qualityIdx];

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

  test("AC-1.2 keeps typecheck, build and the lizard install", () => {
    expect(steps.some((s) => /bun run typecheck|tsc --noEmit/.test(runOf(s)))).toBe(true);
    expect(steps.some((s) => runOf(s).trim() === "bun run build")).toBe(true);
    const pip = steps.findIndex((s) => runOf(s).includes("pip install -r scripts/quality/requirements.txt"));
    expect(pip).toBeGreaterThanOrEqual(0);
    expect(pip).toBeLessThan(qualityIdx);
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

describe("CI check job: quality command", () => {
  test("AC-2.1 runs once after the tests and reads the LCOV they wrote", () => {
    expect(steps.filter(isQuality)).toHaveLength(1);
    expect(qualityIdx).toBeGreaterThan(testIdx);
    const testCall = bunTests(runOf(testSteps[0]))[0]!;
    const dir = testCall.match(/--coverage-dir[= ](\S+)/)?.[1] ?? "coverage";
    const lcov = runOf(quality).match(/--lcov[= ]"?([^\s")]+)/)?.[1] ?? "coverage/lcov.info";
    expect(lcov).toBe(`${dir}/lcov.info`);
  });

  test("AC-2.2 is installed before and never skipped", () => {
    const before = steps.slice(0, qualityIdx).map(runOf).join("\n");
    expect(before).toContain("pip install -r scripts/quality/requirements.txt");
    expect(before).toContain("bun install --frozen-lockfile");
    expect(quality.if).toBeUndefined();
  });

  test("AC-3.1 passes the pull request base sha as --base", () => {
    const text = runOf(quality);
    const direct = text.includes("--base ${{ github.event.pull_request.base.sha }}");
    const viaEnv = /--base "?\$\{?(\w+)\}?"?/.exec(text);
    expect(direct || (viaEnv && quality.env?.[viaEnv[1]!] === "${{ github.event.pull_request.base.sha }}")).toBeTruthy();
  });

  test("AC-3.2 fetches full history so the base sha exists", () => {
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout"));
    expect(checkout.with["fetch-depth"]).toBe(0);
  });

  test("AC-4.2 feeds the helper's value to --base-total", () => {
    const helperIdx = steps.findIndex((s) => runOf(s).includes("scripts/ci/baseline.ts"));
    expect(helperIdx).toBeGreaterThan(testIdx);
    expect(helperIdx).toBeLessThan(qualityIdx);
    const helper = steps[helperIdx];
    expect(runOf(helper)).toMatch(/\$\(bun scripts\/ci\/baseline\.ts\)/);
    expect(helper.id).toBeTruthy();
    const text = runOf(quality);
    expect(text).toContain("--base-total");
    const ref = Object.entries<string>(quality.env ?? {}).find(([, v]) => v === `\${{ steps.${helper.id}.outputs.total }}`);
    expect(ref).toBeTruthy();
  });

  test("AC-4.3 reads Actions data with read-only permissions and the token", () => {
    const perms = { ...wf.permissions, ...wf.jobs.check.permissions };
    expect(perms.actions).toBe("read");
    expect(perms.contents).toBe("read");
    const allPerms = [wf.permissions, ...Object.values<any>(wf.jobs).map((j) => j.permissions)].filter(Boolean);
    for (const p of allPerms) {
      if (typeof p === "string") expect(p).not.toMatch(/write/);
      else for (const v of Object.values(p)) expect(v).not.toMatch(/write/);
    }
    const helper = steps.find((s) => runOf(s).includes("scripts/ci/baseline.ts"));
    expect(helper.env.GITHUB_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
  });

  test("AC-5.2 adds --base-total only when the baseline is non-empty", () => {
    const text = runOf(quality);
    expect(text).toMatch(/if \[ -n "\$\w+" \]; then args\+=\(--base-total "\$\w+"\); fi/);
    expect(text).not.toMatch(/^\s*bun run quality.*--base-total/m);
  });
});

describe("CI check job: report upload and failure handling", () => {
  const uploads = steps.filter((s) => s.uses?.startsWith("actions/upload-artifact"));

  test("AC-6.1 uploads quality-report.json with if: always() after the quality step", () => {
    expect(uploads).toHaveLength(1);
    const up = uploads[0];
    expect(up.uses).toBe("actions/upload-artifact@v7");
    expect(up.with.name).toBe("quality-report");
    expect(up.with.path).toBe("quality-report.json");
    expect(up.if).toBe("always()");
    expect(steps.indexOf(up)).toBeGreaterThan(qualityIdx);
  });

  test("AC-6.2 the name is unique and the upload failure is not hidden", () => {
    const all = Object.values<any>(wf.jobs).flatMap((j) => j.steps).filter((s) => s.uses?.startsWith("actions/upload-artifact"));
    expect(all.filter((s) => s.with.name === "quality-report")).toHaveLength(1);
    expect(uploads[0]["continue-on-error"]).toBeUndefined();
  });

  test("AC-7.1 nothing swallows a failing helper or quality command", () => {
    expect(wf["continue-on-error"]).toBeUndefined();
    expect(wf.jobs.check["continue-on-error"]).toBeUndefined();
    for (const s of steps) {
      expect(s["continue-on-error"]).toBeUndefined();
      expect(runOf(s)).not.toMatch(/\|\|\s*(true|:)|set \+e|;\s*true\b/);
    }
    for (const s of steps.filter((x) => isQuality(x) || runOf(x).includes("baseline.ts"))) {
      expect(runOf(s)).toContain("set -euo pipefail");
    }
  });

  test("AC-7.3 every action and tool is pinned", () => {
    const all = Object.values<any>(wf.jobs).flatMap((j) => j.steps);
    for (const s of all) if (s.uses) expect(s.uses).toMatch(/@(v\d+|[0-9a-f]{40})$/);
    expect(read("scripts/quality/requirements.txt").split("\n").filter((l) => l && !l.startsWith("#"))).toSatisfy((ls: string[]) => ls.every((l) => l.includes("==")));
    for (const v of Object.values<string>({ ...pkg.dependencies, ...pkg.devDependencies })) expect(v).toMatch(/^\d/);
  });
});

describe("the quality command with the workflow's arguments", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const git = (cwd: string, ...a: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  function repo(): { dir: string; base: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "quesshi-ci-"));
    dirs.push(dir);
    git(dir, "init", "-q", "-b", "main");
    mkdirSync(path.join(dir, "server/core"), { recursive: true });
    writeFileSync(path.join(dir, "server/core/a.ts"), "export const a = 0;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
    const base = git(dir, "rev-parse", "HEAD");
    writeFileSync(path.join(dir, "server/core/a.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "head");
    return { dir, base };
  }
  const run = (dir: string, args: string[]) => Bun.spawnSync(["bun", path.join(root, "scripts/quality/main.ts"), ...args], { cwd: dir });
  const lcovFor = (hit: number) => `TN:\nSF:server/core/a.ts\nDA:1,${hit}\nDA:2,${hit}\nDA:3,${hit}\nLF:3\nLH:${hit ? 3 : 0}\nend_of_record\n`;

  test("AC-3.2 resolves a full 40-character base sha and writes the report", () => {
    const { dir, base } = repo();
    mkdirSync(path.join(dir, "coverage"));
    writeFileSync(path.join(dir, "coverage/lcov.info"), lcovFor(1));
    expect(base).toHaveLength(40);
    const p = run(dir, ["--base", base, "--lcov", "coverage/lcov.info"]);
    expect(p.exitCode).not.toBe(2); // 2 means the base could not be resolved
    expect(JSON.parse(readFileSync(path.join(dir, "quality-report.json"), "utf8")).version).toBe(1);
  });

  test("AC-7.2 exits 1 and still writes the report when changed lines are uncovered", () => {
    const { dir, base } = repo();
    mkdirSync(path.join(dir, "coverage"));
    writeFileSync(path.join(dir, "coverage/lcov.info"), lcovFor(0));
    const p = run(dir, ["--base", base, "--lcov", "coverage/lcov.info", "--base-total", "90"]);
    expect(p.exitCode).toBe(1);
    expect(existsSync(path.join(dir, "quality-report.json"))).toBe(true);
  });
});
