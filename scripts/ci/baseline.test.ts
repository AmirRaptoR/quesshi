import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { deflateRawSync, crc32 } from "node:zlib";
import { runBaseline } from "./baseline";

const HELPER = path.join(import.meta.dir, "baseline.ts");
const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

function zip(name: string, text: string): Uint8Array<ArrayBuffer> {
  const data = deflateRawSync(Buffer.from(text));
  const raw = Buffer.from(text);
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(raw), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(n.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(crc32(raw), 16);
  cd.writeUInt32LE(data.length, 20);
  cd.writeUInt32LE(raw.length, 24);
  cd.writeUInt16LE(n.length, 28);
  const cdOffset = local.length + n.length + data.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length + n.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([local, n, data, cd, n, eocd]);
}

interface Fake {
  runs?: unknown;
  runsStatus?: number;
  artifacts?: Record<number, unknown>;
  artifactsStatus?: number;
  download?: Uint8Array<ArrayBuffer> | string;
  downloadStatus?: number;
}

async function runHelper(fake: Fake) {
  const log: { path: string; auth: string | null }[] = [];
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    fetch(req): Response {
      const url = new URL(req.url);
      log.push({ path: url.pathname + url.search, auth: req.headers.get("authorization") });
      const base: string = `http://127.0.0.1:${server.port}`;
      if (url.pathname.endsWith("/workflows/release.yml/runs")) {
        return fake.runsStatus ? new Response("x", { status: fake.runsStatus }) : Response.json(fake.runs);
      }
      const m = url.pathname.match(/\/runs\/(\d+)\/artifacts$/);
      if (m) {
        if (fake.artifactsStatus) return new Response("x", { status: fake.artifactsStatus });
        const body = fake.artifacts?.[Number(m[1])] as { artifacts: any[] } | undefined;
        return Response.json(body ? { ...body, artifacts: body.artifacts.map((a) => ({ ...a, archive_download_url: `${base}/download` })) } : { total_count: 0, artifacts: [] });
      }
      if (url.pathname === "/download") return fake.downloadStatus ? new Response("x", { status: fake.downloadStatus }) : new Response(fake.download as BodyInit);
      return new Response("?", { status: 404 });
    },
  });
  servers.push(server);
  const env = { GITHUB_API_URL: `http://127.0.0.1:${server.port}`, GITHUB_REPOSITORY: "AmirRaptoR/quesshi", GITHUB_TOKEN: "test-token" };
  const { code, stdout, stderr } = await runBaseline(env);
  return { code, stdout, stderr, log };
}

const oneRun = { workflow_runs: [{ id: 200 }] };
const withBaseline = (json: string): Fake => ({ runs: oneRun, artifacts: { 200: { artifacts: [{ name: "coverage-baseline" }] } }, download: zip("baseline.json", json) });

describe("baseline helper", () => {
  test("AC-4.6 the command line exits nonzero with nothing on stdout, so a $(...) capture fails the step", async () => {
    const p = Bun.spawn(["bun", HELPER], {
      env: { PATH: process.env.PATH!, GITHUB_API_URL: "http://localhost:1", GITHUB_REPOSITORY: "AmirRaptoR/quesshi", GITHUB_TOKEN: "t" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("baseline error: runs list: request failed");
  });

  test("AC-4.1 prints the percent of the latest successful Release run's baseline", async () => {
    const r = await runHelper({
      runs: { workflow_runs: [{ id: 200 }, { id: 100 }] },
      artifacts: { 200: { artifacts: [{ name: "coverage-baseline" }] }, 100: { artifacts: [{ name: "coverage-baseline" }] } },
      download: zip("baseline.json", '{"coveredLines":1234,"executableLines":1600}'),
    });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("77.125");
    expect(r.stderr).toBe("");
    expect(r.log.every((l) => l.auth === "Bearer test-token")).toBe(true);
    const runsCall = r.log[0]!.path;
    expect(runsCall).toContain("/actions/workflows/release.yml/runs");
    expect(runsCall).toContain("branch=main");
    expect(runsCall).toContain("status=success");
    expect(r.log.some((l) => l.path.includes("/runs/200/artifacts"))).toBe(true);
    expect(r.log.some((l) => l.path.includes("/runs/100/"))).toBe(false);
  });

  test("AC-4.4 does not fall back to an older run", async () => {
    const r = await runHelper({
      runs: { workflow_runs: [{ id: 200 }, { id: 100 }] },
      artifacts: { 100: { artifacts: [{ name: "coverage-baseline" }] } },
      download: zip("baseline.json", '{"coveredLines":1,"executableLines":2}'),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.log.some((l) => l.path.includes("/runs/100/"))).toBe(false);
  });

  test.each([
    ['{"coveredLines":5}'],
    ['{"coveredLines":"x","executableLines":10}'],
    ["not json"],
    ['{"coveredLines":3,"executableLines":0}'],
    ['{"coveredLines":12,"executableLines":10}'],
  ])("AC-4.5 rejects corrupt baseline %s", async (json) => {
    const r = await runHelper(withBaseline(json));
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("baseline");
  });

  test.each<[string, Fake, string]>([
    ["runs 500", { runsStatus: 500 }, "runs list: HTTP 500"],
    ["runs 403", { runsStatus: 403 }, "runs list: HTTP 403"],
    ["artifacts 500", { runs: oneRun, artifactsStatus: 500 }, "artifacts list: HTTP 500"],
    ["download 500", { ...withBaseline("{}"), downloadStatus: 500 }, "download: HTTP 500"],
    ["not a zip", { ...withBaseline("{}"), download: "plain text, not a zip at all" }, "download: not a valid zip"],
  ])("AC-4.6 surfaces retrieval error: %s", async (_name, fake, message) => {
    const r = await runHelper(fake);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(message);
  });

  test.each<[string, Fake]>([
    ["no successful run", { runs: { workflow_runs: [] } }],
    ["no artifacts", { runs: oneRun, artifacts: { 200: { total_count: 0, artifacts: [] } } }],
    ["only another artifact", { runs: oneRun, artifacts: { 200: { artifacts: [{ name: "other" }] } } }],
  ])("AC-5.1 reports no baseline: %s", async (_name, fake) => {
    const r = await runHelper(fake);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(r.log.some((l) => l.path === "/download")).toBe(false);
  });
});
