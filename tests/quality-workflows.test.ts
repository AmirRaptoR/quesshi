import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  "continue-on-error"?: unknown;
}

const ROOT = path.join(import.meta.dir, "..");
const steps = (workflow: string, job: string): Step[] => {
  const parsed = Bun.YAML.parse(readFileSync(path.join(ROOT, ".github/workflows", workflow), "utf8")) as { jobs: Record<string, { steps: Step[] }> };
  return parsed.jobs[job]!.steps;
};
const index = (all: Step[], match: (step: Step) => boolean) => all.findIndex(match);
const isTestRun = (step: Step) => /\bbun (run )?(test|check)\b/.test(step.run ?? "");
const isQuality = (step: Step) => step.name === "Quality";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs a Quality step's script with a fake `bun` and returns the arguments it passed to `bun run quality`. */
function qualityArguments(step: Step, expressions: Record<string, string>, withBaseline: boolean): string[] {
  const dir = mkdtempSync(path.join(tmpdir(), "quesshi-workflow-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, "bun"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$RECORD"\n');
  chmodSync(path.join(dir, "bun"), 0o755);
  if (withBaseline) {
    mkdirSync(path.join(dir, "coverage-baseline"));
    writeFileSync(path.join(dir, "coverage-baseline", "coverage-baseline.json"), "{}");
  }
  const script = Object.entries(expressions).reduce((text, [expression, value]) => text.replaceAll(`\${{ ${expression} }}`, value), step.run!);
  const record = path.join(dir, "record");
  const result = Bun.spawnSync(["bash", "-e", "-c", script], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RECORD: record }, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return readFileSync(record, "utf8").trim().split("\n");
}

for (const { workflow, job, base, label } of [
  { workflow: "ci.yml", job: "check", base: "github.event.pull_request.base.sha", label: "pull-request check job" },
  { workflow: "release.yml", job: "release", base: "github.event.before", label: "Release job" },
]) {
  describe(`the ${label}`, () => {
    const all = steps(workflow, job);
    const quality = all.find(isQuality)!;
    const expressions = { [base]: "BASE_SHA" };

    test("runs the Bun suite once, producing LCOV", () => {
      const runs = all.filter(isTestRun);

      expect(runs.map((step) => step.run)).toEqual(["bun run test --coverage --coverage-reporter=lcov"]);
    });

    test("runs the quality command after the tests, with that LCOV", () => {
      expect({ after: index(all, isQuality) > index(all, isTestRun), lcov: qualityArguments(quality, expressions, false).join(" ") }).toEqual({ after: true, lcov: expect.stringContaining("--lcov coverage/lcov.info") });
    });

    test(`passes ${base} as the Git base`, () => {
      const args = qualityArguments(quality, expressions, false);

      expect(args.slice(args.indexOf("--base"), args.indexOf("--base") + 2)).toEqual(["--base", "BASE_SHA"]);
    });

    test("fetches the baseline from the latest successful Release run on main and passes it when there is one", () => {
      const fetch = all.find((step) => step.run?.includes("scripts/quality/fetch-baseline.ts"))!;

      expect({ fetch: fetch.run, args: qualityArguments(quality, expressions, true).join(" ") }).toEqual({ fetch: expect.stringContaining("--workflow Release --branch main --out coverage-baseline"), args: expect.stringContaining("--baseline coverage-baseline/coverage-baseline.json") });
    });

    test("runs the quality command without a baseline when there is none", () => {
      expect(qualityArguments(quality, expressions, false)).not.toContain("--baseline");
    });

    test("always uploads quality-report.json as quality-report", () => {
      const upload = all.find((step) => step.uses?.startsWith("actions/upload-artifact") && step.with?.name === "quality-report");

      expect(upload).toMatchObject({ if: "always()", with: { path: "quality-report.json" } });
    });

    test("fails the job when the quality command fails", () => {
      expect(quality["continue-on-error"]).toBeUndefined();
    });
  });
}

describe("the Release job on main", () => {
  const all = steps("release.yml", "release");

  test("runs the quality gate before it publishes the release image", () => {
    expect(index(all, isQuality)).toBeLessThan(index(all, (step) => step.uses?.startsWith("docker/build-push-action") ?? false));
  });

  test("publishes the current totals the quality command wrote as coverage-baseline", () => {
    const written = qualityArguments(all.find(isQuality)!, { "github.event.before": "BASE_SHA" }, false);
    const upload = all.find((step) => step.with?.name === "coverage-baseline");

    expect({ written: written[written.indexOf("--baseline-out") + 1], uploaded: upload?.with?.path, after: index(all, (step) => step === upload) > index(all, isQuality) }).toEqual({ written: "quality-baseline/coverage-baseline.json", uploaded: "quality-baseline/coverage-baseline.json", after: true });
  });
});
