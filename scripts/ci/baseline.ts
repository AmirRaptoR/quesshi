// Prints the total-line coverage percent of the latest successful Release run on main, or nothing when there is none.
// Used by the pull-request CI check job. Retrieval errors and corrupt baselines exit nonzero.
// Env: GITHUB_API_URL (default https://api.github.com), GITHUB_REPOSITORY, GITHUB_TOKEN.
import { inflateRawSync } from "node:zlib";

type Env = Record<string, string | undefined>;

const ARTIFACT = "coverage-baseline";

class BaselineError extends Error {}

async function get(token: string | undefined, stage: string, url: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }, redirect: "follow" });
  } catch (e) {
    throw new BaselineError(`${stage}: request failed: ${(e as Error).message}`);
  }
  if (!res.ok) throw new BaselineError(`${stage}: HTTP ${res.status}`);
  return res;
}

/** Returns the first file of a zip archive (stored or deflated), read via the central directory. */
function firstZipEntry(zip: Buffer): string {
  const bad = (why: string) => new BaselineError(`download: not a valid zip archive (${why})`);
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 65535; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw bad("no end of central directory");
  const cd = zip.readUInt32LE(eocd + 16);
  if (zip.readUInt16LE(eocd + 10) < 1 || cd + 46 > zip.length || zip.readUInt32LE(cd) !== 0x02014b50) throw bad("no entries");
  const method = zip.readUInt16LE(cd + 10);
  const size = zip.readUInt32LE(cd + 20);
  const local = zip.readUInt32LE(cd + 42);
  if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw bad("bad local header");
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  const data = zip.subarray(start, start + size);
  if (data.length !== size) throw bad("truncated entry");
  try {
    if (method === 0) return data.toString("utf8");
    if (method === 8) return inflateRawSync(data).toString("utf8");
  } catch {
    throw bad("corrupt entry");
  }
  throw bad(`compression method ${method}`);
}

function percent(text: string): number {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new BaselineError("baseline: coverage-baseline is not valid JSON");
  }
  const { coveredLines, executableLines } = (json ?? {}) as Record<string, unknown>;
  const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
  if (!isCount(coveredLines) || !isCount(executableLines) || executableLines === 0 || coveredLines > executableLines) {
    throw new BaselineError("baseline: coverage-baseline needs integer coveredLines <= executableLines and executableLines > 0");
  }
  return (coveredLines / executableLines) * 100;
}

async function baseline(env: Env): Promise<string> {
  const api = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GITHUB_TOKEN ?? env.GH_TOKEN;
  if (!repo) throw new BaselineError("GITHUB_REPOSITORY is not set");
  const base = `${api}/repos/${repo}/actions`;
  const runs = (await (await get(token, "runs list", `${base}/workflows/release.yml/runs?branch=main&status=success&per_page=1`)).json()) as { workflow_runs?: { id: number }[] };
  const latest = runs.workflow_runs?.[0];
  if (!latest) return "";
  const list = (await (await get(token, "artifacts list", `${base}/runs/${latest.id}/artifacts`)).json()) as { artifacts?: { name: string; archive_download_url: string }[] };
  const artifact = list.artifacts?.find((a) => a.name === ARTIFACT);
  if (!artifact) return "";
  const zip = Buffer.from(await (await get(token, "download", artifact.archive_download_url)).arrayBuffer());
  return String(percent(firstZipEntry(zip)));
}

/** Runs the helper for an environment and returns what the process should print and exit with. */
export async function runBaseline(env: Env): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const out = await baseline(env);
    return { code: 0, stdout: out ? `${out}\n` : "", stderr: "" };
  } catch (e) {
    return { code: 1, stdout: "", stderr: `baseline error: ${(e as Error).message}\n` };
  }
}

if (import.meta.main) {
  const r = await runBaseline(process.env);
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exit(r.code);
}
