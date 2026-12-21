import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

const BEFORE = "3f1c0a9d2b7e4c5a8e6f1b0d9c8a7e6f5d4c3b2a";
const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const RENDER: Record<string, string> = { "github.event.before": BEFORE, "github.sha": SHA, "github.token": "tok" };
const render = (text: string): string => text.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, e) => RENDER[e] ?? `UNRENDERED(${e})`);

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** Runs a step's script in bash -e with a stub `bun` that records argv. Scripts under scripts/release run for real. */
function runStep(step: any, opts: { files?: Record<string, string>; bunExit?: number; realRelease?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "quesshi-release-"));
  roots.push(dir);
  const bin = path.join(dir, "bin");
  const ws = path.join(dir, "ws");
  mkdirSync(bin);
  mkdirSync(ws);
  const log = path.join(dir, "argv.log");
  writeFileSync(
    path.join(bin, "bun"),
    `#!/bin/bash
echo "$*" >> "${log}"
if [ "\${1:-}" = "run" ] && [ "\${2:-}" = "quality" ]; then exit ${opts.bunExit ?? 0}; fi
${opts.realRelease ? `case "\${1:-}" in scripts/release/*) exec "${process.execPath}" "${ROOT}/$1" "\${@:2}";; esac` : ""}
exit ${opts.bunExit ?? 0}
`,
  );
  chmodSync(path.join(bin, "bun"), 0o755);
  for (const [f, text] of Object.entries(opts.files ?? {})) {
    mkdirSync(path.dirname(path.join(ws, f)), { recursive: true });
    writeFileSync(path.join(ws, f), text);
  }
  const env: Record<string, string> = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "400" };
  for (const [k, v] of Object.entries(step.env ?? {})) env[k] = render(String(v));
  const script = path.join(dir, "step.sh");
  writeFileSync(script, render(step.run));
  const p = Bun.spawnSync(["bash", "-e", script], { cwd: ws, env });
  let argv: string[] = [];
  try {
    argv = readFileSync(log, "utf8").trim().split("\n");
  } catch {}
  return { code: p.exitCode, stderr: p.stderr.toString(), argv };
}

const testIdx = () => indexOf((s) => commands(s).some((c) => c.startsWith("bun test")));
const qualityIdx = () => indexOf((s) => runs(s, "bun run quality"));
const lookupIdx = () => indexOf((s) => runs(s, "coverage-baseline.ts fetch"));
const QUALITY_ARGV = (argv: string[]) => argv.find((a) => a.startsWith("run quality"))!.split(" ");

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

describe("AC-2 quality command", () => {
  test("AC-2.1 runs `bun run quality` after the tests with the LCOV they write", () => {
    expect(pkg.scripts.quality).toBe("bun scripts/quality/main.ts");
    expect(qualityIdx()).toBeGreaterThan(testIdx());
    const { code, argv } = runStep(steps[qualityIdx()]);
    expect(code).toBe(0);
    const q = QUALITY_ARGV(argv);
    expect(q[q.indexOf("--lcov") + 1]).toBe("coverage/lcov.info");
  });

  test("AC-2.1 the setup-bun step pins Bun 1.5.0", () => {
    const found = steps.filter((s) => String(s.uses).startsWith("oven-sh/setup-bun@"));
    expect(found).toHaveLength(1);
    expect(found[0].with["bun-version"]).toBe("1.5.0");
    expect(readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8")).not.toContain("1.4.2");
  });

  test("AC-2.2 the pinned python requirements are installed first; new actions are version-pinned", () => {
    const pip = indexOf((s) => s.run === "pip install -r scripts/quality/requirements.txt");
    expect(pip).toBeLessThan(qualityIdx());
    expect(readFileSync(path.join(ROOT, "scripts/quality/requirements.txt"), "utf8")).toMatch(/^lizard==\d+\.\d+\.\d+$/m);
    for (const s of steps) if (s.uses) expect(s.uses).toMatch(/@v\d+$/);
    for (const s of steps) if (typeof s.run === "string") expect(s.run).not.toMatch(/pip install(?! -r)|@latest/);
  });
});

describe("AC-3 git base", () => {
  test("AC-3.1 passes the pre-push revision as --base", () => {
    const { argv } = runStep(steps[qualityIdx()]);
    const q = QUALITY_ARGV(argv);
    expect(q[q.indexOf("--base") + 1]).toBe(BEFORE);
  });

  test("AC-3.2 the base is not a guess", () => {
    const q = QUALITY_ARGV(runStep(steps[qualityIdx()]).argv);
    expect(["origin/main", "HEAD~1", "HEAD^", "main", SHA]).not.toContain(q[q.indexOf("--base") + 1]);
  });
});

const BASELINE = JSON.stringify({ coveredLines: 2, executableLines: 3 });

describe("AC-4 previous baseline", () => {
  test("AC-4.7 lookup precedes quality with token, permissions and a base total only when a baseline exists", () => {
    const lookup = steps[lookupIdx()];
    expect(lookupIdx()).toBeLessThan(qualityIdx());
    expect(lookup.env.GH_TOKEN).toBe("${{ github.token }}");
    expect(lookup.run).toContain("--repo");
    expect(workflow.permissions).toEqual({ contents: "write", packages: "write", actions: "read" });
    const quality = steps[qualityIdx()];
    const outFile = /--out (\S+)/.exec(lookup.run)![1]!;
    const withBaseline = QUALITY_ARGV(runStep(quality, { files: { [outFile]: BASELINE }, realRelease: true }).argv);
    expect(withBaseline[withBaseline.indexOf("--base-total") + 1]).toBe("66.66666666666666");
    const without = QUALITY_ARGV(runStep(quality, { realRelease: true }).argv);
    expect(without).not.toContain("--base-total");
    expect(without).not.toContain("");
  });

  test("AC-4.8 a failing lookup fails the step and is not swallowed", () => {
    const lookup = steps[lookupIdx()];
    expect(runStep(lookup, { bunExit: 1 }).code).not.toBe(0);
    expect(lookup["continue-on-error"]).toBeUndefined();
    expect(lookup.run).not.toContain("|| true");
    expect(steps[qualityIdx()].run).not.toContain("|| true");
  });
});

describe("AC-5 report upload", () => {
  const upload = () => steps[indexOf(uploads("quality-report"))];
  test("AC-5.1 uploads quality-report.json with always()", () => {
    const i = indexOf(uploads("quality-report"));
    expect(i).toBeGreaterThan(qualityIdx());
    expect(upload().uses).toBe("actions/upload-artifact@v7");
    expect(upload().if).toBe("always()");
    expect(upload().with.path).toBe("quality-report.json");
    expect(steps.find(uploads("e2e-traces-and-screenshots")).if).toBe("failure()");
  });

  test("AC-5.2 a missing report adds no second failure and nothing is hidden", () => {
    expect(upload().with["if-no-files-found"]).not.toBe("error");
    expect(upload()["continue-on-error"]).toBeUndefined();
  });
});

describe("AC-6 gate before publishing", () => {
  test.each([1, 2])("AC-6.1 the quality step exits non-zero when the command exits %d", (code) => {
    const quality = steps[qualityIdx()];
    expect(runStep(quality, { bunExit: code }).code).not.toBe(0);
    expect(quality["continue-on-error"]).toBeUndefined();
  });

  test("AC-6.2 nothing is published or deployed before or regardless of the gate", () => {
    const gated = [
      indexOf((s) => String(s.uses).startsWith("docker/login-action")),
      indexOf((s) => String(s.uses).startsWith("docker/build-push-action")),
      indexOf((s) => s.name === "Tag the release"),
      indexOf((s) => s.name === "Deploy"),
    ];
    for (const i of gated) {
      expect(i).toBeGreaterThan(qualityIdx());
      expect(steps[i].if).toBeUndefined();
    }
    expect(workflow.jobs.release["continue-on-error"]).toBeUndefined();
    const always = steps.filter((s) => /always\(\)/.test(String(s.if)));
    expect(always.map((s) => s.with.name)).toEqual(["quality-report"]);
  });
});

describe("AC-7 baseline publication", () => {
  test("AC-7.4 publishes coverage-baseline from the test LCOV after a successful deploy", () => {
    const gen = indexOf((s) => runs(s, "coverage-baseline.ts write"));
    const up = indexOf(uploads("coverage-baseline"));
    const deploy = indexOf((s) => s.name === "Deploy");
    expect(gen).toBeGreaterThan(deploy);
    expect(up).toBeGreaterThan(gen);
    for (const i of [gen, up]) {
      expect(steps[i].if).toBeUndefined();
      expect(steps[i]["continue-on-error"]).toBeUndefined();
    }
    expect(steps[gen].run).toContain("--lcov coverage/lcov.info");
    const out = /--out (\S+)/.exec(steps[gen].run)![1];
    expect(steps[up].with.path).toBe(out);
    const { code, argv } = runStep(steps[gen]);
    expect(code).toBe(0);
    expect(argv[0]).toContain("coverage-baseline.ts write --lcov coverage/lcov.info");
  });
});
