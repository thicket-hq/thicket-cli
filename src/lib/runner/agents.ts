// The coding agents the connector can start by itself, each run as one
// non-interactive turn: a prompt on stdin, the reply on stdout, and a session
// that a later turn can pick up again.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError } from "../output.js";

export const CODING_AGENTS = ["claude", "codex", "pi"] as const;
export type CodingAgent = (typeof CODING_AGENTS)[number];
export const PERMISSION_MODES = ["full", "guarded"] as const;
export type Permissions = (typeof PERMISSION_MODES)[number];

export const isCodingAgent = (value: unknown): value is CodingAgent => (CODING_AGENTS as readonly unknown[]).includes(value);

export type Turn = {
  agent: CodingAgent;
  prompt: string;
  /** The folder the agent works in. */
  cwd: string;
  permissions: Permissions;
  model?: string;
  effort?: string;
  /** A session an earlier turn returned, to continue it. */
  sessionId?: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Milliseconds before the turn is stopped; none when omitted. */
  timeoutMs?: number;
  /** Told the child's process id once it has one. */
  onStart?: (pid: number | undefined) => void;
};

export type TurnResult = { ok: boolean; text: string; sessionId?: string; exitCode: number | null; error?: string };

/** One turn of a coding agent. Tests replace it; the default starts the real program. */
export type RunTurn = (turn: Turn) => Promise<TurnResult>;

type Plan = { bin: string; args: string[]; sessionId?: string; lastMessageFile?: string; scratch?: string };

/** Whether an agent can run under its own guardrails. One with none is refused. */
export function guardrails(agent: CodingAgent): boolean {
  return agent !== "pi";
}

/** The command line for a turn. Pure, so the flags are testable without starting anything. */
export function planTurn(turn: Pick<Turn, "agent" | "cwd" | "permissions" | "model" | "effort" | "sessionId">, scratchDir?: string): Plan {
  const { agent, permissions, model, effort, sessionId } = turn;
  if (permissions === "guarded" && !guardrails(agent))
    throw new CliError("usage", `${agent} has no guardrails of its own, so it can't run with --permissions guarded`, "Choose claude or codex, or run with --permissions full");
  if (agent === "claude") {
    return {
      bin: "claude",
      args: [
        "-p", "--output-format", "json",
        "--permission-mode", permissions === "full" ? "bypassPermissions" : "auto",
        ...(model ? ["--model", model] : []),
        ...(effort ? ["--effort", effort] : []),
        ...(sessionId ? ["--resume", sessionId] : []),
      ],
    };
  }
  if (agent === "codex") {
    const lastMessageFile = scratchDir ? join(scratchDir, "last-message.txt") : undefined;
    const common = [
      "--json", "--skip-git-repo-check",
      ...(model ? ["-m", model] : []),
      ...(effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
      ...(lastMessageFile ? ["-o", lastMessageFile] : []),
    ];
    // A guarded turn always starts fresh: the automatic review is chosen when a session starts.
    if (permissions === "full" && sessionId)
      return { bin: "codex", args: ["exec", "resume", sessionId, ...common, "--dangerously-bypass-approvals-and-sandbox", "-"], lastMessageFile };
    return {
      bin: "codex",
      args: ["exec", ...common, "-C", turn.cwd, permissions === "full" ? "--dangerously-bypass-approvals-and-sandbox" : "--approve-for-me", "-"],
      lastMessageFile,
    };
  }
  // pi names its own session: the id is ours, made on the first turn and passed again later.
  const id = sessionId ?? randomUUID();
  return {
    bin: "pi",
    args: ["-p", "--session-id", id, ...(model ? ["--model", model] : []), ...(effort ? ["--thinking", effort] : [])],
    sessionId: id,
  };
}

/** The reply and the session from what a finished turn printed. */
export function readTurn(agent: CodingAgent, stdout: string, plan: Pick<Plan, "sessionId" | "lastMessageFile">): { text: string; sessionId?: string; failed?: boolean } {
  if (agent === "claude") {
    try {
      const doc = JSON.parse(stdout.trim().split("\n").pop() ?? "") as { result?: unknown; session_id?: unknown; is_error?: unknown };
      return {
        text: typeof doc.result === "string" ? doc.result : "",
        sessionId: typeof doc.session_id === "string" ? doc.session_id : undefined,
        failed: doc.is_error === true,
      };
    } catch { return { text: stdout.trim(), failed: true }; }
  }
  if (agent === "codex") {
    let sessionId: string | undefined;
    let text = "";
    for (const line of stdout.split("\n")) {
      if (!line.startsWith("{")) continue;
      let event: Record<string, unknown>;
      try { event = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      for (const key of ["thread_id", "session_id"]) if (!sessionId && typeof event[key] === "string") sessionId = event[key] as string;
      const item = event.item as { type?: unknown; text?: unknown } | undefined;
      if (item && item.type === "agent_message" && typeof item.text === "string") text = item.text;
    }
    if (plan.lastMessageFile) {
      try { text = readFileSync(plan.lastMessageFile, "utf8").trim() || text; } catch { /* the events carried it, or nothing did */ }
    }
    return { text, sessionId };
  }
  return { text: stdout.trim(), sessionId: plan.sessionId };
}

/** Starts the coding agent, feeds it the prompt, and waits for its reply. */
export const runTurn: RunTurn = (turn) => new Promise((resolve) => {
  let plan: Plan;
  let scratch: string | undefined;
  try {
    if (turn.agent === "codex") scratch = mkdtempSync(join(tmpdir(), "thicket-turn-"));
    plan = planTurn(turn, scratch);
  } catch (err) {
    resolve({ ok: false, text: "", exitCode: null, error: (err as Error).message });
    return;
  }
  const child = spawn(plan.bin, plan.args, { cwd: turn.cwd, env: turn.env, stdio: ["pipe", "pipe", "pipe"] });
  turn.onStart?.(child.pid);
  let stdout = "";
  let stderr = "";
  let stopped: string | undefined;
  const stop = (why: string) => { stopped ??= why; child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 5000).unref(); };
  const onAbort = () => stop("stopped");
  turn.signal?.addEventListener("abort", onAbort, { once: true });
  if (turn.signal?.aborted) onAbort();
  const timer = turn.timeoutMs ? setTimeout(() => stop(`no reply within ${Math.round(turn.timeoutMs! / 60000)} minutes`), turn.timeoutMs) : undefined;
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
  const finish = (exitCode: number | null, failure?: string) => {
    if (timer) clearTimeout(timer);
    turn.signal?.removeEventListener("abort", onAbort);
    const read = readTurn(turn.agent, stdout, plan);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    const error = stopped ?? failure ?? (exitCode !== 0 ? (stderr.trim().split("\n").pop() || `${plan.bin} exited with ${exitCode}`) : read.failed ? (read.text || `${plan.bin} reported a failure`) : undefined);
    resolve({ ok: !error, text: read.text, sessionId: read.sessionId ?? turn.sessionId, exitCode, ...(error ? { error } : {}) });
  };
  child.on("error", (err: NodeJS.ErrnoException) => finish(null, err.code === "ENOENT" ? `${plan.bin} is not installed, or not on PATH` : err.message));
  child.on("close", (code) => finish(code));
  child.stdin.on("error", () => { /* the child closed first; its exit says why */ });
  child.stdin.end(turn.prompt);
});

/** Whether a coding agent's program answers on this computer. */
export function installed(agent: CodingAgent, env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(agent, ["--version"], { env, stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}
