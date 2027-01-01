import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const text = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8");
type Step = { uses?: string; with?: Record<string, string> };
type Workflow = { jobs: Record<string, { uses?: string; steps?: Step[] }> };
const workflow = (name: string): Workflow => Bun.YAML.parse(text(`.github/workflows/${name}`)) as Workflow;
const stepsOf = (wf: Workflow): Step[] => Object.values(wf.jobs).flatMap((j) => j.steps ?? []);
const usesOf = (wf: Workflow): string[] =>
  [...Object.values(wf.jobs).map((j) => j.uses), ...stepsOf(wf).map((s) => s.uses)].filter((u): u is string => typeof u === "string");
const setupBun = (wf: Workflow): Step[] => stepsOf(wf).filter((s) => String(s.uses).startsWith("oven-sh/setup-bun"));
const pkg = JSON.parse(text("package.json"));
const lock = text("bun.lock");

describe("Bun pin", () => {
  test("AC-1.1 every setup-bun step in ci.yml pins 1.5.0", () => {
    const found = setupBun(workflow("ci.yml"));
    expect(found).toHaveLength(3);
    for (const s of found) expect(s.with!["bun-version"]).toBe("1.5.0");
  });
  test("AC-1.2 ci.yml has no stale Bun version", () => {
    const raw = text(".github/workflows/ci.yml");
    expect(raw).not.toContain("1.4.2");
    expect(raw.match(/bun-version: 1\.5\.0/g)).toHaveLength(3);
  });
  test("AC-3.1 Dockerfile builds from Bun 1.5.0 images", () => {
    const raw = text("Dockerfile");
    const froms = [...raw.matchAll(/^\s*FROM\s+(\S+)(?:\s+AS\s+(\S+))?\s*$/gim)].map((m) => [m[1], m[2]]);
    expect(raw.match(/^\s*FROM\b/gim)).toHaveLength(2);
    expect(froms).toEqual([["oven/bun:1.5.0", "build"], ["oven/bun:1.5.0-slim", undefined]]);
    expect(raw).not.toContain("1.4.2");
  });
});

describe("package pins", () => {
  const workspace = (): Record<string, Record<string, string>> => {
    const block = /"workspaces": \{\s*"": (\{[\s\S]*?\n {4}\}),/.exec(lock)?.[1] ?? "";
    return Bun.JSONC.parse(block.replace(/,(\s*[}\]])/g, "$1")) as Record<string, Record<string, string>>;
  };
  test("AC-4.1 @playwright/test is exactly 1.66.1 in package.json and bun.lock", () => {
    expect(pkg.devDependencies["@playwright/test"]).toBe("1.66.1");
    expect(workspace().devDependencies!["@playwright/test"]).toBe("1.66.1");
    const packages = (Bun.JSONC.parse(lock) as { packages: Record<string, [string, string, { dependencies: Record<string, string> }]> }).packages;
    expect(packages["@playwright/test"]![0]).toBe("@playwright/test@1.66.1");
    expect(packages["@playwright/test"]![2].dependencies.playwright).toBe("1.66.1");
    expect(packages["playwright"]![0]).toBe("playwright@1.66.1");
  });
  test("AC-6.1 every dependency is exact and matches the lockfile", () => {
    const ws = workspace();
    for (const kind of ["dependencies", "devDependencies"] as const) {
      for (const [name, version] of Object.entries<string>(pkg[kind])) {
        expect(version).toMatch(/^\d+\.\d+\.\d+$/);
        expect(ws[kind]![name]).toBe(version);
      }
    }
  });
});

describe("action majors", () => {
  const EXPECTED: Record<string, string> = {
    "actions/checkout": "v7",
    "oven-sh/setup-bun": "v2",
    "actions/upload-artifact": "v7",
    "docker/login-action": "v4",
    "docker/build-push-action": "v7",
    "Abaniumbay/quality-gate": "latest",
  };
  test("AC-7.1 every uses: is the expected major tag (the gate follows latest)", () => {
    const uses = ["ci.yml", "release.yml"].flatMap((f) => usesOf(workflow(f)));
    expect(uses.length).toBeGreaterThan(0);
    const allowed = Object.entries(EXPECTED).map(([n, v]) => `${n}@${v}`);
    for (const u of uses) expect(allowed).toContain(u);
  });

  test("AC-2.1 the gate line says following latest is intended", () => {
    for (const f of ["ci.yml", "release.yml"]) {
      const lines = text(`.github/workflows/${f}`).split("\n");
      const idx = lines.filter((l) => l.includes("Abaniumbay/quality-gate@latest"));
      expect(idx).toHaveLength(1);
      const at = lines.findIndex((l) => l.includes("Abaniumbay/quality-gate@latest"));
      const inline = lines[at]!.includes(" #") ? lines[at]!.slice(lines[at]!.indexOf(" #")) : "";
      let above = "";
      for (let i = at - 1; i >= 0 && lines[i]!.trim().startsWith("#"); i--) above = lines[i]! + "\n" + above;
      const comment = inline + above;
      expect(comment).toMatch(/latest|newest/i);
      expect(comment).toMatch(/tag/i);
      expect(comment).toContain("@v2.0.1");
    }
  });
});
