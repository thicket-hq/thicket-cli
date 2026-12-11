// The connector doing the work itself: `thicket connect --orchestrator`,
// `--run`, and the commands that reach one that is running (workers list,
// say, restart, stop, console).
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import pc from "picocolors";
import { CliContext } from "../lib/context.js";
import { CliError, table, type CommandResult } from "../lib/output.js";
import type { CommandSpec } from "../lib/registry.js";
import { CODING_AGENTS, PERMISSION_MODES, guardrails, installed, isCodingAgent, runTurn, type Permissions, type RunTurn } from "../lib/runner/agents.js";
import { ask, serve, watch } from "../lib/runner/control.js";
import { Runner, type RequestLine, type WorkerView } from "../lib/runner/runner.js";
import { DEFAULT_ACK, ensureLauncher, ensureRunDir, readRules, readStart, rulesPath, socketPath, writeStart, type StartOptions } from "../lib/runner/state.js";
import { diag } from "../lib/watch-io.js";
import { listenAgent, ownAgent, requireSettings } from "./connect.js";
import { packageRoot } from "./meta.js";

const AGENTS = CODING_AGENTS.join(", ");

/** How this start runs: the flags, over what the profile's last start kept. */
export function startOptions(options: Record<string, unknown>, kept: StartOptions | null, profile: string): StartOptions {
  const text = (key: string) => (options[key] === undefined ? undefined : String(options[key]).trim());
  const agent = (key: string, flag: string) => {
    const value = text(key);
    if (value !== undefined && !isCodingAgent(value)) throw new CliError("usage", `${flag} is one of ${AGENTS}, not "${value}"`);
    return value as StartOptions["orchestrator"] | undefined;
  };
  const orchestrator = agent("orchestrator", "--orchestrator") ?? kept?.orchestrator;
  if (!orchestrator)
    throw new CliError("usage", "This profile has never been started this way, so there is nothing to run again", `Name the coding agent once: thicket connect --profile ${profile} --orchestrator <${CODING_AGENTS.join("|")}>`);
  // Naming a new orchestrator without a worker moves the workers with it.
  const worker = agent("worker", "--worker") ?? (options.orchestrator !== undefined ? orchestrator : kept?.worker ?? orchestrator);
  let max_workers = kept?.max_workers ?? null;
  if (options.maxWorkers !== undefined) {
    const n = Number(options.maxWorkers);
    if (!Number.isInteger(n) || n < 0) throw new CliError("usage", "--max-workers is a whole number, 0 for no limit");
    max_workers = n === 0 ? null : n;
  }
  const permissions = (text("permissions") ?? kept?.permissions ?? "full") as Permissions;
  if (!(PERMISSION_MODES as readonly string[]).includes(permissions)) throw new CliError("usage", `--permissions is full or guarded, not "${permissions}"`);
  for (const name of new Set([orchestrator, worker]))
    if (permissions === "guarded" && !guardrails(name))
      throw new CliError("usage", `${name} has no guardrails of its own, so it can't run with --permissions guarded`, "Choose claude or codex, or run with --permissions full");
  let ack_cheer = kept ? kept.ack_cheer : DEFAULT_ACK;
  if (options.ackCheer === false) ack_cheer = null;
  else if (typeof options.ackCheer === "string") {
    ack_cheer = options.ackCheer.trim();
    if (!ack_cheer || [...ack_cheer].length > 16) throw new CliError("usage", "--ack-cheer is 1 to 16 characters of text or emoji");
  }
  const keep = (key: string, was: string | undefined) => { const value = text(key); return value === undefined ? was : value || undefined; };
  return {
    orchestrator, worker,
    orchestrator_model: keep("orchestratorModel", options.orchestrator !== undefined ? undefined : kept?.orchestrator_model),
    orchestrator_effort: keep("orchestratorEffort", options.orchestrator !== undefined ? undefined : kept?.orchestrator_effort),
    worker_model: keep("workerModel", worker === kept?.worker ? kept?.worker_model : undefined),
    worker_effort: keep("workerEffort", worker === kept?.worker ? kept?.worker_effort : undefined),
    max_workers, permissions, ack_cheer,
  };
}

type Inbox = { items?: { id: string }[] };
type Seams = { runTurn?: RunTurn; isInstalled?: (agent: StartOptions["orchestrator"], env: NodeJS.ProcessEnv) => Promise<boolean>; signals?: boolean; write?: (line: string) => Promise<void> | void; onReady?: (control: { stop: (now?: boolean) => void }) => void; pause?: (signal: AbortSignal) => Promise<void> };

/** Runs the connector with its own orchestrator and workers until it is stopped. */
export async function runConnector(ctx: CliContext, options: Record<string, unknown>, seams: Seams = {}): Promise<CommandResult> {
  if (process.platform === "win32") throw new CliError("usage", "The connector can't do the work itself on Windows yet", "Run it under a Claude Code session with /thicket-connect");
  const name = ctx.settings.profile;
  const me = await ownAgent(ctx);
  const settings = requireSettings(ctx, me);
  const start = startOptions(options, readStart(ctx.env, name), name);
  const rules = readRules(ctx.env, name);
  const isInstalled = seams.isInstalled ?? installed;
  const named = new Set([start.orchestrator, start.worker, ...rules.flatMap((rule) => (rule.worker ? [rule.worker] : []))]);
  for (const agent of named)
    if (!(await isInstalled(agent, process.env)))
      throw new CliError("usage", `${agent} is not installed on this computer, or not on PATH`, `Install it and sign in, or choose another of ${AGENTS}`);
  ensureRunDir(ctx.env, name);
  const launcher = ensureLauncher(ctx.env, name);
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...ctx.env, PATH: `${launcher}:${process.env.PATH ?? ""}` };
  delete childEnv.THICKET_TOKEN;
  const org = await ctx.org();
  const log = diag("connect");
  const write = seams.write ?? (async (line: string) => { if (!process.stdout.write(line)) await once(process.stdout, "drain"); });
  let publish: (event: unknown) => void = () => undefined;
  const emit = (line: Record<string, unknown>) => { void write(`${JSON.stringify(line)}\n`); publish(line); };
  const skill = join(packageRoot(), "skills", "thicket-connect");
  const runner = new Runner({
    env: ctx.env, childEnv, profile: name, start, rules,
    agent: { name: settings.agent_name, organization: me.slug, operator_id: settings.operator_id, operator_name: settings.operator_name },
    guides: { orchestrator: join(skill, "orchestrator.md"), worker: join(skill, "subagent.md") },
    runTurn: seams.runTurn ?? runTurn, emit, log,
    api: {
      cheer: async (id, content) => { await org.request("POST", `/recordings/${id}/cheers`, { body: { content } }); },
      stillRunning: async (id) => ((await org.request<Inbox>("GET", "/my/agent/inbox", { query: { status: "running" } })).items ?? []).some((item) => item.id === id),
      settle: async (id, runtimeId, status, result) => { await org.request("POST", `/my/agent/inbox/${id}`, { body: { runtime_id: runtimeId, status, result } }); },
    },
  });

  let accepting = true;
  let restart = false;
  let ended = false;
  let lastPoll: string | null = null;
  let abort = new AbortController();
  const startedAt = new Date().toISOString();
  /** Stops taking requests; once the work in hand has settled, ends the run (or starts it again). */
  const drain = (again: boolean) => {
    restart = again;
    if (!accepting) return;
    accepting = false;
    emit({ type: "runner", event: again ? "restarting" : "stopping", in_hand: runner.inHand() });
    void runner.idle().then(() => abort.abort());
  };
  const stopNow = () => { restart = false; accepting = false; runner.killAll(); abort.abort(); };
  const status = () => ({
    profile: name, agent: settings.agent_name, organization: me.slug, state: ended ? "stopped" : accepting ? "running" : restart ? "restarting" : "stopping",
    started_at: startedAt, last_poll_at: lastPoll, start, rules: rules.length, rules_path: rulesPath(ctx.env, name),
    serve: settings.serve, trust: settings.trust, repos: runner.repos(), workers: runner.workers(),
  });
  const control = await serve(socketPath(ctx.env, name), async (request) => {
    switch (request.op) {
      case "status": case "watch": return status();
      case "workers": return runner.workers();
      case "say":
        if (typeof request.message !== "string" || !request.message.trim()) throw new Error("Say what?");
        return { answer: await runner.say(request.message) };
      case "stop": if (request.now === true) stopNow(); else drain(false); return { stopping: true, now: request.now === true, in_hand: runner.inHand() };
      case "restart": drain(true); return { restarting: true, in_hand: runner.inHand() };
      default: throw new Error("The connector does not know that request");
    }
  });
  publish = control.publish;
  // Kept once this start holds the profile, so the next one is --run.
  writeStart(ctx.env, name, start);
  // The first signal lets work in hand finish; the second stops it now.
  const onSignal = () => { if (accepting) drain(false); else stopNow(); };
  if (seams.signals !== false) { process.on("SIGINT", onSignal); process.on("SIGTERM", onSignal); }
  seams.onReady?.({ stop: (now) => (now ? stopNow() : drain(false)) });
  try {
    do {
      restart = false;
      accepting = true;
      abort = new AbortController();
      await listenAgent(ctx, abort.signal, async (line) => {
        await write(`${JSON.stringify(line)}\n`);
        publish(line);
        if (line.type === "connected")
          emit({ type: "runner", event: "running", orchestrator: start.orchestrator, worker: start.worker, permissions: start.permissions, max_workers: start.max_workers, ack_cheer: start.ack_cheer, rules: rules.length });
        if (line.type === "request") runner.handle(line as RequestLine);
      }, seams.pause, undefined, { accepting: () => accepting, onPoll: () => { lastPoll = new Date().toISOString(); } });
    } while (restart);
  } finally {
    ended = true;
    runner.killAll();
    if (seams.signals !== false) { process.removeListener("SIGINT", onSignal); process.removeListener("SIGTERM", onSignal); }
    emit({ type: "runner", event: "stopped" });
    await control.close();
  }
  return { data: {}, silent: true };
}

// --- Reaching one that is running ---------------------------------------------

type Status = {
  profile: string; agent: string; organization: string; state: string; started_at: string; last_poll_at: string | null;
  start: StartOptions; rules: number; serve: { id: string; name: string }[]; trust: string;
  repos: Record<string, { name: string | null; path: string }>; workers: WorkerView[];
};

function named(ctx: CliContext): string {
  const name = ctx.settings.profile;
  if (name === "default") throw new CliError("usage", "Name the agent's profile", "Pass --profile <agent-name>");
  return name;
}

const when = (iso: string | null) => (iso ? iso.slice(11, 19) : "");

function workerRows(workers: WorkerView[]): string[] {
  if (!workers.length) return ["No work in hand."];
  return table(["STATE", "TRIGGER", "FROM", "ABOUT", "AGENT", "REPO", "STARTED", "REQUEST"],
    workers.map((w) => [w.state, w.trigger, w.requester ?? "", (w.title ?? "").slice(0, 36), w.agent ?? "", w.repo ?? (w.agent ? "no repo" : ""), when(w.started_at), w.request_id]));
}

function statusLines(s: Status): string[] {
  const active = s.workers.filter((w) => ["deciding", "queued", "running"].includes(w.state)).length;
  return [
    `${pc.bold(s.agent)} ${pc.dim(`${s.organization}, profile ${s.profile}`)}  ${s.state === "running" ? pc.green(s.state) : pc.yellow(s.state)}`,
    `  Orchestrator: ${s.start.orchestrator}${s.start.orchestrator_model ? ` (${s.start.orchestrator_model})` : ""}   Workers: ${s.start.worker}${s.start.worker_model ? ` (${s.start.worker_model})` : ""}, ${s.start.max_workers ? `at most ${s.start.max_workers} at once` : "no limit"}`,
    `  Permissions:  ${s.start.permissions}   Cheer: ${s.start.ack_cheer ?? "none"}   Rules: ${s.rules}`,
    `  Projects:     ${s.serve.map((p) => p.name).join(", ") || "none"}`,
    `  Repositories: ${Object.entries(s.repos).map(([id, r]) => `${r.name ?? id} -> ${r.path}`).join("; ") || "none confirmed yet"}`,
    `  Health:       started ${s.started_at.slice(0, 19)}Z, last heard from Thicket ${s.last_poll_at ? `${s.last_poll_at.slice(11, 19)}Z` : "not yet"}, ${active} in hand`,
  ];
}

function eventLine(event: Record<string, unknown>): string | null {
  const at = pc.dim(new Date().toISOString().slice(11, 19));
  const text = (key: string) => (event[key] === undefined || event[key] === null ? "" : String(event[key]));
  if (event.type === "request") {
    const recording = (event.recording ?? {}) as { title?: string | null; project_name?: string | null };
    return `${at} ${pc.cyan("request")}  ${text("trigger")} from ${text("requester_name") || "someone"}: ${recording.title ?? ""}${recording.project_name ? pc.dim(` (${recording.project_name})`) : ""}`;
  }
  if (event.type === "dismissed") return `${at} ${pc.dim(`turned away (${text("reason")})`)}`;
  if (event.type === "orchestrator") return `${at} ${pc.magenta("decided")}  ${text("decision")}${event.repo !== undefined ? ` in ${text("repo") || "no repo"}` : ""}`;
  if (event.type === "worker") {
    const color = event.state === "failed" ? pc.red : event.state === "finished" ? pc.green : pc.yellow;
    return `${at} ${color(text("state").padEnd(8))} ${text("agent")}${text("repo") ? ` in ${text("repo")}` : ""}${text("outcome") ? pc.dim(`  ${text("outcome").split("\n")[0].slice(0, 100)}`) : ""}`;
  }
  if (event.type === "runner") return `${at} ${pc.bold(text("event"))}${event.project_id ? ` ${text("project_id")} -> ${text("path")}` : ""}`;
  if (event.type === "connected") return `${at} ${pc.green("connected")}`;
  return null;
}

async function consoleView(ctx: CliContext): Promise<CommandResult> {
  const name = named(ctx);
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new CliError("usage", "The console needs a terminal", `Run it in a terminal of your own. From a script, use thicket connect workers list --profile ${name} --json`);
  const path = socketPath(ctx.env, name);
  const print = (line: string) => { process.stdout.write(`\r\x1b[K${line}\n`); reader.prompt(true); };
  const reader = createInterface({ input: process.stdin, output: process.stdout, prompt: pc.dim("> ") });
  const refresh = async () => {
    const now = await ask<Status>(path, name, { op: "status" });
    for (const line of [...statusLines(now), "", ...workerRows(now.workers)]) print(line);
  };
  let link: Awaited<ReturnType<typeof watch>>;
  try {
    link = await watch(path, name, (event) => { const line = eventLine(event as Record<string, unknown>); if (line) print(line); });
  } catch (err) { reader.close(); throw err; }
  for (const line of [...statusLines(link.first as Status), "", ...workerRows((link.first as Status).workers), "",
    pc.dim("Type a message for the orchestrator and press Enter. /r shows the settings and health again, /q leaves. The connector keeps running.")]) process.stdout.write(`${line}\n`);
  reader.prompt();
  reader.on("line", (typed) => {
    const message = typed.trim();
    if (!message) { reader.prompt(); return; }
    if (message === "/q") { reader.close(); return; }
    if (message === "/r") { void refresh().catch((err: Error) => print(pc.red(err.message))); return; }
    void ask<{ answer: string }>(path, name, { op: "say", message })
      .then(({ answer }) => { for (const line of answer.split("\n")) print(line); })
      .catch((err: Error) => print(pc.red(err.message)));
    reader.prompt();
  });
  await Promise.race([once(reader, "close"), link.closed.then(() => { process.stdout.write(`\r\x1b[K${pc.yellow("The connector stopped.")}\n`); })]);
  link.close();
  reader.close();
  return { data: {}, silent: true };
}

const category = "Agent connections";
const needsRunner = "Needs a connector started with --orchestrator or --run for this profile on this computer";
export const runnerCommands: CommandSpec[] = [
  { path: ["connect", "workers", "list"], category, summary: "Show the work a running connector has in hand, and what it finished lately",
    notes: [needsRunner, "Each row is a request: deciding (with the orchestrator), queued, running, finished or failed, with the coding agent and repository it went to"],
    handler: async (ctx) => {
      const name = named(ctx);
      const workers = await ask<WorkerView[]>(socketPath(ctx.env, name), name, { op: "workers" }, 15_000);
      const active = workers.filter((w) => ["deciding", "queued", "running"].includes(w.state)).length;
      return { data: workers, summary: `${active} in hand, ${workers.length - active} finished lately`, human: workerRows(workers),
        breadcrumbs: [{ action: "ask", cmd: `thicket connect say --profile ${name} '<message>'`, description: "Ask the orchestrator about the work" }] };
    } },
  { path: ["connect", "say"], category, summary: "Send the orchestrator of a running connector a message, and print its answer",
    args: [{ name: "message", required: true, variadic: true, description: "What to ask or tell it, such as where a project's work goes" }],
    notes: [needsRunner, "It is the word of the person at this computer, so it can confirm a project's repository. The answer can take a minute"],
    handler: async (ctx, words) => {
      const name = named(ctx);
      const message = words.join(" ").trim();
      if (!message) throw new CliError("usage", "Say what?", `e.g. thicket connect say --profile ${name} 'What is running?'`);
      const { answer } = await ask<{ answer: string }>(socketPath(ctx.env, name), name, { op: "say", message });
      return { data: { answer }, summary: answer.split("\n")[0], human: answer.split("\n") };
    } },
  { path: ["connect", "restart"], category, summary: "Restart a running connector, so it reads its settings again",
    notes: [needsRunner, "Work in hand finishes first. It takes no new request until it has started again"],
    handler: async (ctx) => {
      const name = named(ctx);
      const data = await ask<{ in_hand: number }>(socketPath(ctx.env, name), name, { op: "restart" }, 15_000);
      return { data, summary: data.in_hand ? `Restarting once ${data.in_hand} in hand ${data.in_hand === 1 ? "has" : "have"} finished.` : "Restarting." };
    } },
  { path: ["connect", "stop"], category, summary: "Stop a running connector",
    flags: [{ flag: "--now", description: "Stop the coding agents at once. Work in hand is marked interrupted and never retried" }],
    notes: [needsRunner, "Without --now it takes no new request and stops once the work in hand has finished. Nothing queues while it is stopped"],
    handler: async (ctx, _args, options) => {
      const name = named(ctx);
      const data = await ask<{ in_hand: number }>(socketPath(ctx.env, name), name, { op: "stop", now: options.now === true }, 15_000);
      return { data, summary: options.now === true ? "Stopped." : data.in_hand ? `Stopping once ${data.in_hand} in hand ${data.in_hand === 1 ? "has" : "have"} finished.` : "Stopping." };
    } },
  { path: ["connect", "console"], category, summary: "Watch a running connector in a terminal, and talk to its orchestrator",
    notes: [needsRunner, "Shows the settings, the health and the work as it changes. A typed line goes to the orchestrator; /r refreshes, /q leaves. Leaving does not stop the connector"],
    handler: consoleView },
];
