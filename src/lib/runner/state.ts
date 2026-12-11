// What a profile's runner keeps on this computer, beside its connect
// settings: how it was last started, the repository each project's work goes
// in, the session that handled each thread, and the person's routing rules.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { connectDir, isUuid } from "../agent-trust.js";
import { CliError } from "../output.js";
import { CODING_AGENTS, PERMISSION_MODES, isCodingAgent, type CodingAgent, type Permissions } from "./agents.js";

/** The runner's own folder: <config dir>/connect/<profile>.run */
export function runDir(env: NodeJS.ProcessEnv, profile: string): string {
  return join(connectDir(env), `${profile}.run`);
}
export const socketPath = (env: NodeJS.ProcessEnv, profile: string) => join(runDir(env, profile), "control.sock");
/** Where turns with no repository run. */
export const workDir = (env: NodeJS.ProcessEnv, profile: string) => join(runDir(env, profile), "work");
/** The person's routing rules: <config dir>/connect/<profile>.runner.json */
export const rulesPath = (env: NodeJS.ProcessEnv, profile: string) => join(connectDir(env), `${profile}.runner.json`);

export function ensureRunDir(env: NodeJS.ProcessEnv, profile: string): string {
  const dir = runDir(env, profile);
  mkdirSync(connectDir(env), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(workDir(env, profile), { recursive: true, mode: 0o700 });
  return dir;
}

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function writeJson(path: string, value: unknown): void {
  const scratch = `${path}.${randomUUID()}.tmp`;
  writeFileSync(scratch, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(scratch, path);
}

// --- How it was last started -------------------------------------------------

export type StartOptions = {
  orchestrator: CodingAgent;
  worker: CodingAgent;
  orchestrator_model?: string;
  orchestrator_effort?: string;
  worker_model?: string;
  worker_effort?: string;
  /** How many workers run at once; null for no limit. */
  max_workers: number | null;
  permissions: Permissions;
  /** The cheer the connector gives a request that asks for something; null for none. */
  ack_cheer: string | null;
};

export const DEFAULT_ACK = "👀";

export function readStart(env: NodeJS.ProcessEnv, profile: string): StartOptions | null {
  const doc = readJson(join(runDir(env, profile), "start.json")) as Partial<StartOptions> | null;
  if (!doc || !isCodingAgent(doc.orchestrator) || !isCodingAgent(doc.worker)) return null;
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return {
    orchestrator: doc.orchestrator,
    worker: doc.worker,
    orchestrator_model: text(doc.orchestrator_model),
    orchestrator_effort: text(doc.orchestrator_effort),
    worker_model: text(doc.worker_model),
    worker_effort: text(doc.worker_effort),
    max_workers: typeof doc.max_workers === "number" && doc.max_workers > 0 ? Math.floor(doc.max_workers) : null,
    permissions: (PERMISSION_MODES as readonly unknown[]).includes(doc.permissions) ? doc.permissions as Permissions : "full",
    ack_cheer: doc.ack_cheer === null ? null : text(doc.ack_cheer) ?? DEFAULT_ACK,
  };
}

export function writeStart(env: NodeJS.ProcessEnv, profile: string, start: StartOptions): void {
  ensureRunDir(env, profile);
  writeJson(join(runDir(env, profile), "start.json"), start);
}

// --- Where each project's work goes ------------------------------------------

export type RepoMap = Record<string, { name: string | null; path: string; saved_at: string }>;

export function readRepos(env: NodeJS.ProcessEnv, profile: string): RepoMap {
  const doc = readJson(join(runDir(env, profile), "repos.json")) as RepoMap | null;
  const repos: RepoMap = {};
  for (const [id, row] of Object.entries(doc ?? {})) {
    if (isUuid(id) && row && typeof row.path === "string" && isAbsolute(row.path))
      repos[id.toLowerCase()] = { name: typeof row.name === "string" ? row.name : null, path: row.path, saved_at: String(row.saved_at ?? "") };
  }
  return repos;
}

export const isDirectory = (path: string): boolean => {
  try { return statSync(path).isDirectory(); } catch { return false; }
};

/** Records a project's repository; the folder has to exist. */
export function rememberRepo(env: NodeJS.ProcessEnv, profile: string, projectId: string, path: string, name: string | null, now = new Date()): RepoMap {
  if (!isUuid(projectId)) throw new CliError("usage", `"${projectId}" is not a project id`);
  if (!isAbsolute(path) || !isDirectory(path)) throw new CliError("usage", `${path} is not a folder on this computer`);
  ensureRunDir(env, profile);
  const repos = readRepos(env, profile);
  repos[projectId.toLowerCase()] = { name, path, saved_at: now.toISOString() };
  writeJson(join(runDir(env, profile), "repos.json"), repos);
  return repos;
}

// --- The session that handled each thread -------------------------------------

export type ThreadSession = { agent: CodingAgent; repo: string | null; session_id: string; at: string };
const THREADS_KEPT = 500;

export function readThreads(env: NodeJS.ProcessEnv, profile: string): Record<string, ThreadSession> {
  const doc = readJson(join(runDir(env, profile), "threads.json")) as Record<string, ThreadSession> | null;
  const threads: Record<string, ThreadSession> = {};
  for (const [key, row] of Object.entries(doc ?? {})) {
    if (row && isCodingAgent(row.agent) && typeof row.session_id === "string" && (row.repo === null || typeof row.repo === "string"))
      threads[key] = { agent: row.agent, repo: row.repo, session_id: row.session_id, at: String(row.at ?? "") };
  }
  return threads;
}

export function writeThreads(env: NodeJS.ProcessEnv, profile: string, threads: Record<string, ThreadSession>): void {
  ensureRunDir(env, profile);
  const kept = Object.entries(threads).sort((a, b) => b[1].at.localeCompare(a[1].at)).slice(0, THREADS_KEPT);
  writeJson(join(runDir(env, profile), "threads.json"), Object.fromEntries(kept));
}

// --- The person's routing rules ----------------------------------------------

export type Rule = {
  /** Every key named has to match; a rule with none matches everything. */
  match: { project?: string; repo?: string; direct_message?: boolean; trigger?: string };
  worker?: CodingAgent;
  model?: string;
  effort?: string;
};

/** Reads <profile>.runner.json. A file that is there and wrong refuses the start, naming the rule. */
export function readRules(env: NodeJS.ProcessEnv, profile: string): Rule[] {
  const path = rulesPath(env, profile);
  if (!existsSync(path)) return [];
  const doc = readJson(path) as { rules?: unknown } | null;
  const bad = (n: number, why: string) => new CliError("usage", `Rule ${n} in ${path} ${why}`, "Fix the file, or remove it. thicket connect --help shows the rules");
  if (!doc || !Array.isArray(doc.rules)) throw new CliError("usage", `${path} is not readable as routing rules`, 'It holds {"rules": [...]}. Fix it, or remove it');
  return doc.rules.map((raw, index) => {
    const n = index + 1;
    const rule = raw as { match?: Record<string, unknown>; worker?: unknown; model?: unknown; effort?: unknown };
    if (!rule || typeof rule !== "object") throw bad(n, "is not an object");
    const match = rule.match ?? {};
    const known = ["project", "repo", "direct_message", "trigger"];
    const unknown = Object.keys(match).find((key) => !known.includes(key));
    if (unknown) throw bad(n, `matches on "${unknown}"; it can match on ${known.join(", ")}`);
    if (match.project !== undefined && !isUuid(match.project)) throw bad(n, "names a project that is not a project id");
    if (match.repo !== undefined && (typeof match.repo !== "string" || !isAbsolute(match.repo))) throw bad(n, "names a repo that is not an absolute path");
    if (match.direct_message !== undefined && typeof match.direct_message !== "boolean") throw bad(n, "sets direct_message to something other than true or false");
    if (match.trigger !== undefined && typeof match.trigger !== "string") throw bad(n, "names a trigger that is not text");
    if (rule.worker !== undefined && !isCodingAgent(rule.worker)) throw bad(n, `names a worker that is not one of ${CODING_AGENTS.join(", ")}`);
    for (const key of ["model", "effort"] as const) if (rule[key] !== undefined && typeof rule[key] !== "string") throw bad(n, `sets ${key} to something other than text`);
    if (rule.worker === undefined && rule.model === undefined && rule.effort === undefined) throw bad(n, "chooses nothing: give it a worker, a model or an effort");
    return {
      match: {
        ...(match.project !== undefined ? { project: String(match.project).toLowerCase() } : {}),
        ...(match.repo !== undefined ? { repo: match.repo as string } : {}),
        ...(match.direct_message !== undefined ? { direct_message: match.direct_message as boolean } : {}),
        ...(match.trigger !== undefined ? { trigger: match.trigger as string } : {}),
      },
      ...(rule.worker !== undefined ? { worker: rule.worker as CodingAgent } : {}),
      ...(rule.model !== undefined ? { model: rule.model as string } : {}),
      ...(rule.effort !== undefined ? { effort: rule.effort as string } : {}),
    };
  });
}

export type RouteFacts = { project: string | null; repo: string | null; direct_message: boolean; trigger: string };

/** The first rule whose every key matches, or none. */
export function route(rules: Rule[], facts: RouteFacts): Rule | undefined {
  return rules.find(({ match }) =>
    (match.project === undefined || match.project === facts.project?.toLowerCase()) &&
    (match.repo === undefined || match.repo === facts.repo) &&
    (match.direct_message === undefined || match.direct_message === facts.direct_message) &&
    (match.trigger === undefined || match.trigger === facts.trigger));
}

// --- A `thicket` the coding agents can always run -----------------------------

/**
 * Writes a small launcher for this very CLI and returns its folder, to go
 * first on a coding agent's PATH. A worker changes into a repository, where a
 * version manager may resolve another Node, or none with this CLI installed.
 */
export function ensureLauncher(env: NodeJS.ProcessEnv, profile: string, node = process.execPath, entry = process.argv[1]): string {
  const dir = join(ensureRunDir(env, profile), "bin");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const path = join(dir, "thicket");
  writeFileSync(path, `#!/bin/sh\nexec ${quote(node)} ${quote(entry)} "$@"\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return dir;
}
