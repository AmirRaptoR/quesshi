import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dir, "..", "..");
const exists = (f: string) => existsSync(path.join(root, f));
const text = (f: string) => readFileSync(path.join(root, f), "utf8");

// Needles are built from pieces so this file does not match itself.
const NEEDLES = [
  "scripts/" + "quality",
  "bun run " + "quality",
  "limits" + ".json",
  "scripts/ci/" + "baseline.ts",
  "coverage-" + "baseline",
  "quality-gate@" + "v1.1.0",
];

describe("the in-repo quality tooling is gone", () => {
  test("AC-27.1 the scripts quality folder does not exist", () => {
    expect(exists("scripts/" + "quality")).toBe(false);
  });

  test("AC-28.1 the old CI helpers are gone and the workflow tests stay", () => {
    for (const f of ["baseline.ts", "baseline.test.ts", "quality-args.test.ts"]) expect(exists(`scripts/ci/${f}`)).toBe(false);
    expect(exists("scripts/ci/ci-workflow.test.ts")).toBe(true);
    expect(exists("scripts/ci/toolchain-pins.test.ts")).toBe(true);
  });

  test("AC-29.1 the old release baseline scripts are gone", () => {
    for (const f of ["ts", "test.ts"].map((e) => "coverage-" + "baseline." + e)) expect(exists(`scripts/release/${f}`)).toBe(false);
    expect(exists("scripts/release/release-workflow.test.ts")).toBe(true);
  });

  test("AC-32.1 package.json has no quality script and keeps what the architecture script needs", () => {
    const pkg = JSON.parse(text("package.json"));
    expect(pkg.scripts.quality).toBeUndefined();
    for (const k of ["test", "typecheck", "check", "e2e", "build"]) expect(pkg.scripts[k]).toBeString();
    expect(pkg.devDependencies["dependency-cruiser"]).toBeString();
    expect(pkg.devDependencies["@swc/core"]).toBeString();
  });

  test("AC-34.1 no tracked file references the old tooling", () => {
    const files = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root }).stdout.toString().split("\0").filter(Boolean);
    const hits: string[] = [];
    for (const f of files) {
      if (f === "bun.lock" || !exists(f)) continue;
      const buf = readFileSync(path.join(root, f));
      if (buf.includes(0)) continue;
      const body = buf.toString("utf8");
      for (const n of NEEDLES) if (body.includes(n)) hits.push(`${f}: ${n}`);
    }
    expect(hits).toEqual([]);
  });

  test("AC-35.1 AGENTS.md points to the config and the shared action", () => {
    const agents = text("AGENTS.md");
    expect(agents).toContain("quality/config.toml");
    expect(agents).toContain("Abaniumbay/quality-gate");
    for (const c of ["complexity", "coverage", "architecture", "suppressions"]) expect(agents).toContain(c);
  });
});
