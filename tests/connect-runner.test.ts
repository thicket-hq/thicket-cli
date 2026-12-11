// The connector doing the work itself: each coding agent's command line, the
// orchestrator's decision, routing rules, what a start keeps, and a whole run
// against a fake Thicket with fake coding agents.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runConnector, startOptions } from "../src/commands/connect-runner.js";
import { AGENT_CAPS, writeConnectSettings, type ConnectSettings, type InboxItem } from "../src/lib/agent-trust.js";
import { CliContext } from "../src/lib/context.js";
import { planTurn, readTurn, type Turn, type TurnResult } from "../src/lib/runner/agents.js";
import { ask } from "../src/lib/runner/control.js";
import { Runner, readDecision, type RequestLine, type RunnerApi } from "../src/lib/runner/runner.js";
import {
  ensureLauncher, readRepos, readRules, readStart, readThreads, rememberRepo, route, rulesPath, socketPath, writeStart, type StartOptions,
} from "../src/lib/runner/state.js";
import { AGENT, JASON, P1, P2, agentThicket, cleanup, connectedAgent, environment, host, json, type Route } from "./agent-fixtures.js";

const scratch: string[] = [];
afterEach(() => { cleanup(); vi.restoreAllMocks(); for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "thicket-repo-")); scratch.push(dir); return dir; };

const CARD = "dddddddd-0000-4000-8000-0000000000ca";
const COMMENT = "dddddddd-0000-4000-8000-0000000000c0";
const RUNTIME = "ffffffff-0000-4000-8000-000000000001";

const start = (patch: Partial<StartOptions> = {}): StartOptions => ({ orchestrator: "claude", worker: "claude", max_workers: null, permissions: "full", ack_cheer: "👀", ...patch });

let seq = 0;
function line(patch: Partial<RequestLine> = {}): RequestLine {
  return {
    type: "request", id: `eeeeeeee-0000-4000-8000-${String(++seq).padStart(12, "0")}`, runtime_id: RUNTIME, trigger: "mentioned", role: "operator", owner: true,
    acknowledge: true, requester_id: JASON, requester_name: "Jason Hanschell",
    recording: { id: COMMENT, type: "comment", title: "Fix the date picker", project_id: P1, project_name: "Website" },
    reply_to: { kind: "comment", recording_id: CARD }, content: "<p>please look</p>", ...patch,
  };
}

describe("each coding agent's command line", () => {
  it("claude: one printed turn, permissions by mode, a session picked up again", () => {
    expect(planTurn({ agent: "claude", cwd: "/r", permissions: "full" })).toEqual({ bin: "claude", args: ["-p", "--output-format", "json", "--permission-mode", "bypassPermissions"] });
    expect(planTurn({ agent: "claude", cwd: "/r", permissions: "guarded", model: "m", effort: "low", sessionId: "s1" }).args)
      .toEqual(["-p", "--output-format", "json", "--permission-mode", "auto", "--model", "m", "--effort", "low", "--resume", "s1"]);
  });

  it("codex: full bypasses and resumes; guarded is reviewed automatically and always starts fresh", () => {
    expect(planTurn({ agent: "codex", cwd: "/r", permissions: "full" }, "/t").args)
      .toEqual(["exec", "--json", "--skip-git-repo-check", "-o", "/t/last-message.txt", "-C", "/r", "--dangerously-bypass-approvals-and-sandbox", "-"]);
    expect(planTurn({ agent: "codex", cwd: "/r", permissions: "full", sessionId: "s1", model: "m" }).args)
      .toEqual(["exec", "resume", "s1", "--json", "--skip-git-repo-check", "-m", "m", "--dangerously-bypass-approvals-and-sandbox", "-"]);
    const guarded = planTurn({ agent: "codex", cwd: "/r", permissions: "guarded", sessionId: "s1" }).args;
    expect(guarded).toContain("--approve-for-me");
    expect(guarded).not.toContain("resume");
    expect(guarded).not.toContain("--dangerously-bypass-approvals-and-sandbox");
  });

  it("pi: a session id of the connector's own, and never guarded", () => {
    const first = planTurn({ agent: "pi", cwd: "/r", permissions: "full" });
    expect(first.args.slice(0, 2)).toEqual(["-p", "--session-id"]);
    expect(first.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(planTurn({ agent: "pi", cwd: "/r", permissions: "full", sessionId: "kept", effort: "high" }).args).toEqual(["-p", "--session-id", "kept", "--thinking", "high"]);
    expect(() => planTurn({ agent: "pi", cwd: "/r", permissions: "guarded" })).toThrow("no guardrails");
  });

  it("reads the reply and the session each one prints", () => {
    expect(readTurn("claude", `${JSON.stringify({ result: "done", session_id: "abc", is_error: false })}\n`, {})).toEqual({ text: "done", sessionId: "abc", failed: false });
    expect(readTurn("claude", "not json", {}).failed).toBe(true);
    const events = [{ type: "thread.started", thread_id: "t1" }, { type: "item.completed", item: { type: "agent_message", text: "hello" } }].map((e) => JSON.stringify(e)).join("\n");
    expect(readTurn("codex", events, {})).toEqual({ text: "hello", sessionId: "t1" });
    expect(readTurn("pi", " hi \n", { sessionId: "p1" })).toEqual({ text: "hi", sessionId: "p1" });
  });
});

describe("the orchestrator's decision", () => {
  it("is the last decision object in the reply, with the words before it", () => {
    expect(readDecision('Sending it on.\n{"decision":"dispatch","repo":"/code/web","remember":[],"note":"small"}'))
      .toEqual({ decision: { decision: "dispatch", repo: "/code/web", remember: [], note: "small" }, words: "Sending it on." });
    expect(readDecision('```json\n{"decision": "dispatch", "repo": null}\n```').decision).toEqual({ decision: "dispatch", repo: null, remember: [] });
    expect(readDecision('{"decision":"done","result":"held","remember":[{"project_id":"p","path":"/x"},{"bad":1}]}').decision)
      .toEqual({ decision: "done", result: "held", remember: [{ project_id: "p", path: "/x" }] });
    expect(readDecision('It runs in ~/code.\n{"decision":"answer","remember":[]}')).toEqual({ decision: { decision: "answer", remember: [] }, words: "It runs in ~/code." });
  });

  it("is nothing when the reply has none, or one that is not a decision", () => {
    expect(readDecision("I looked into it.").decision).toBeNull();
    expect(readDecision('{"decision":"dispatch"}').decision).toBeNull();
    expect(readDecision('{"decision":"launch","repo":null}').decision).toBeNull();
  });
});

describe("what a start keeps", () => {
  it("needs the coding agent named once, then runs the same way again", () => {
    expect(() => startOptions({ run: true }, null, "helper")).toThrow("never been started this way");
    const first = startOptions({ orchestrator: "claude", maxWorkers: "2", workerModel: "m" }, null, "helper");
    expect(first).toMatchObject({ orchestrator: "claude", worker: "claude", max_workers: 2, permissions: "full", ack_cheer: "👀", worker_model: "m" });
    expect(startOptions({ run: true }, first, "helper")).toEqual(first);
    expect(startOptions({ run: true, maxWorkers: "0" }, first, "helper").max_workers).toBeNull();
    expect(startOptions({ run: true, ackCheer: false }, first, "helper").ack_cheer).toBeNull();
    expect(startOptions({ orchestrator: "codex" }, first, "helper")).toMatchObject({ orchestrator: "codex", worker: "codex", worker_model: undefined });
    expect(startOptions({ run: true, worker: "codex" }, first, "helper")).toMatchObject({ orchestrator: "claude", worker: "codex" });
  });

  it("refuses what it can't run", () => {
    expect(() => startOptions({ orchestrator: "cursor" }, null, "helper")).toThrow("one of claude, codex, pi");
    expect(() => startOptions({ orchestrator: "claude", maxWorkers: "-1" }, null, "helper")).toThrow("whole number");
    expect(() => startOptions({ orchestrator: "claude", permissions: "loose" }, null, "helper")).toThrow("full or guarded");
    expect(() => startOptions({ orchestrator: "claude", worker: "pi", permissions: "guarded" }, null, "helper")).toThrow("no guardrails");
    expect(() => startOptions({ orchestrator: "claude", ackCheer: "x".repeat(17) }, null, "helper")).toThrow("16 characters");
  });

  it("is written beside the profile's settings and read back", () => {
    const env = environment();
    expect(readStart(env, "helper")).toBeNull();
    writeStart(env, "helper", start({ worker: "codex", max_workers: 3, ack_cheer: null }));
    expect(readStart(env, "helper")).toMatchObject({ orchestrator: "claude", worker: "codex", max_workers: 3, ack_cheer: null });
  });
});

describe("routing rules and repositories", () => {
  it("the first rule whose every key fits chooses", () => {
    const env = environment();
    mkdirSync(join(env.THICKET_CONFIG_DIR!, "connect"), { recursive: true });
    writeFileSync(rulesPath(env, "helper"), JSON.stringify({ rules: [
      { match: { project: P1.toUpperCase(), trigger: "assigned" }, worker: "codex" },
      { match: { direct_message: true }, model: "small", effort: "low" },
      { match: { repo: "/code/web" }, worker: "pi" },
    ] }));
    const rules = readRules(env, "helper");
    expect(route(rules, { project: P1, repo: "/code/web", direct_message: false, trigger: "assigned" })?.worker).toBe("codex");
    expect(route(rules, { project: P1, repo: "/code/web", direct_message: false, trigger: "mentioned" })?.worker).toBe("pi");
    expect(route(rules, { project: null, repo: null, direct_message: true, trigger: "pinged" })).toMatchObject({ model: "small", effort: "low" });
    expect(route(rules, { project: P2, repo: null, direct_message: false, trigger: "mentioned" })).toBeUndefined();
  });

  it("a rules file that is wrong refuses, naming the rule; none at all is no rules", () => {
    const env = environment();
    expect(readRules(env, "helper")).toEqual([]);
    mkdirSync(join(env.THICKET_CONFIG_DIR!, "connect"), { recursive: true });
    const write = (doc: unknown) => writeFileSync(rulesPath(env, "helper"), JSON.stringify(doc));
    write({ rules: [{ match: { board: "x" }, worker: "codex" }] });
    expect(() => readRules(env, "helper")).toThrow('Rule 1 in');
    write({ rules: [{ match: {}, worker: "cursor" }] });
    expect(() => readRules(env, "helper")).toThrow("not one of claude, codex, pi");
    write({ rules: [{ match: { project: P1 } }] });
    expect(() => readRules(env, "helper")).toThrow("chooses nothing");
    write([]);
    expect(() => readRules(env, "helper")).toThrow("not readable as routing rules");
  });

  it("a repository is remembered only for a real project id and a folder that exists", () => {
    const env = environment();
    const repo = folder();
    expect(() => rememberRepo(env, "helper", "website", repo, null)).toThrow("not a project id");
    expect(() => rememberRepo(env, "helper", P1, join(repo, "missing"), null)).toThrow("not a folder");
    rememberRepo(env, "helper", P1, repo, "Website");
    expect(readRepos(env, "helper")[P1]).toMatchObject({ name: "Website", path: repo });
  });

  it("writes a launcher for this CLI that a coding agent can run from any folder", () => {
    const env = environment();
    const dir = ensureLauncher(env, "helper", "/usr/bin/node", "/opt/it's/index.js");
    expect(readFileSync(join(dir, "thicket"), "utf8")).toBe(`#!/bin/sh\nexec '/usr/bin/node' '/opt/it'\\''s/index.js' "$@"\n`);
  });
});

// --- The runner, with fake coding agents ---------------------------------------

function harness(options: { start?: Partial<StartOptions>; decide?: (turn: Turn, n: number) => string | TurnResult; work?: (turn: Turn, n: number) => Promise<TurnResult> | TurnResult; settles?: boolean; rules?: ReturnType<typeof readRules> } = {}) {
  const env = environment();
  const turns: Turn[] = [];
  const open = new Set<string>();
  const api = {
    cheer: vi.fn(async () => {}),
    stillRunning: vi.fn(async (id: string) => open.has(id)),
    settle: vi.fn(async (id: string) => { open.delete(id); }),
  } satisfies RunnerApi;
  const emitted: Record<string, unknown>[] = [];
  let decisions = 0;
  let works = 0;
  const runTurn = async (turn: Turn): Promise<TurnResult> => {
    turns.push(turn);
    if (turn.prompt.startsWith("You are the orchestrator")) {
      const reply = (options.decide ?? (() => '{"decision":"dispatch","repo":null,"remember":[]}'))(turn, ++decisions);
      return typeof reply === "string" ? { ok: true, text: reply, sessionId: "orch-1", exitCode: 0 } : reply;
    }
    const result = await (options.work ?? ((_turn: Turn, n: number) => ({ ok: true, text: "Replied.", sessionId: `work-${n}`, exitCode: 0 })))(turn, ++works);
    // A worker that does its job settles its own request.
    if (options.settles !== false) { const id = /"id":"([0-9a-f-]{36})"/.exec(turn.prompt)?.[1]; if (id) open.delete(id); }
    return result;
  };
  const runner = new Runner({
    env, childEnv: {}, profile: "helper", start: start(options.start), rules: options.rules ?? [],
    agent: { name: "Helper", organization: "acme", operator_id: JASON, operator_name: "Jason Hanschell" },
    guides: { orchestrator: "/pkg/orchestrator.md", worker: "/pkg/subagent.md" },
    runTurn, api, emit: (row) => { emitted.push(row); }, log: () => {},
  });
  const send = (row: RequestLine) => { open.add(row.id); runner.handle(row); return row; };
  const workerTurns = () => turns.filter((t) => !t.prompt.startsWith("You are the orchestrator"));
  return { env, runner, api, turns, workerTurns, emitted, send, open };
}

describe("the runner", () => {
  it("cheers, asks the orchestrator, and hands the request to a worker in the chosen repository", async () => {
    const repo = folder();
    const h = harness({ decide: () => `{"decision":"dispatch","repo":${JSON.stringify(repo)},"remember":[],"note":"touches the picker"}` });
    const row = h.send(line());
    await h.runner.idle();
    expect(h.api.cheer).toHaveBeenCalledWith(COMMENT, "👀");
    const [worker] = h.workerTurns();
    expect(worker).toMatchObject({ agent: "claude", cwd: repo, permissions: "full", sessionId: undefined });
    for (const words of ["/pkg/subagent.md", `Repository: ${repo}`, "Acknowledgement: not owed", "touches the picker", row.id, "Profile: helper"]) expect(worker.prompt).toContain(words);
    expect(h.turns[0].prompt).toContain("/pkg/orchestrator.md");
    expect(h.api.settle).not.toHaveBeenCalled();
    expect(h.runner.workers()).toEqual([expect.objectContaining({ request_id: row.id, state: "finished", agent: "claude", repo, session_id: "work-1" })]);
    expect(h.emitted.map((e) => `${e.type}:${e.state ?? e.decision}`)).toEqual(["orchestrator:dispatch", "worker:queued", "worker:started", "worker:finished"]);
  });

  it("gives no cheer where none is due or the start turned it off, and tells the worker when one is still owed", async () => {
    const quiet = harness();
    quiet.send(line({ acknowledge: false, trigger: "subscribed" }));
    await quiet.runner.idle();
    expect(quiet.api.cheer).not.toHaveBeenCalled();
    expect(quiet.workerTurns()[0].prompt).toContain("Acknowledgement: not owed");
    const off = harness({ start: { ack_cheer: null } });
    off.send(line());
    await off.runner.idle();
    expect(off.api.cheer).not.toHaveBeenCalled();
    expect(off.workerTurns()[0].prompt).toContain("still owed");
  });

  it("settles a request as failed when its worker ends without settling it", async () => {
    const h = harness({ settles: false, work: () => ({ ok: false, text: "", exitCode: 1, error: "claude exited with 1" }) });
    const row = h.send(line());
    await h.runner.idle();
    expect(h.api.settle).toHaveBeenCalledWith(row.id, RUNTIME, "failed", expect.stringContaining("claude exited with 1"));
    expect(h.runner.workers()[0].state).toBe("failed");
  });

  it("closes a request the orchestrator handled itself, and remembers a repository it was told", async () => {
    const repo = folder();
    const h = harness({ decide: () => `Asked where it goes.\n{"decision":"done","result":"Waiting for the operator","remember":[{"project_id":"${P1}","path":${JSON.stringify(repo)}}]}` });
    const row = h.send(line());
    await h.runner.idle();
    expect(h.api.settle).toHaveBeenCalledWith(row.id, RUNTIME, "completed", "Waiting for the operator");
    expect(h.workerTurns()).toEqual([]);
    expect(readRepos(h.env, "helper")[P1].path).toBe(repo);
  });

  it("fails a request whose decision is missing after a second ask, or names a folder that isn't there", async () => {
    const none = harness({ decide: () => "I am not sure." });
    const row = none.send(line());
    await none.runner.idle();
    expect(none.turns).toHaveLength(2);
    expect(none.turns[1].prompt).toContain("no decision line");
    expect(none.api.settle).toHaveBeenCalledWith(row.id, RUNTIME, "failed", expect.stringContaining("no decision"));
    const gone = harness({ decide: () => '{"decision":"dispatch","repo":"/nowhere/at/all","remember":[]}' });
    gone.send(line());
    await gone.runner.idle();
    expect(gone.workerTurns()).toEqual([]);
    expect(gone.api.settle).toHaveBeenCalledWith(expect.any(String), RUNTIME, "failed", expect.stringContaining("not a folder"));
  });

  it("sends a later request on the same thread back to the session that handled the first, and keeps it across runs", async () => {
    const h = harness();
    h.send(line());
    await h.runner.idle();
    h.send(line());
    h.send(line({ reply_to: { kind: "comment", recording_id: "dddddddd-0000-4000-8000-0000000000cb" } }));
    await h.runner.idle();
    const [first, second, other] = h.workerTurns();
    expect(first.sessionId).toBeUndefined();
    expect(second.sessionId).toBe("work-1");
    expect(second.prompt).toContain("Another request arrived on the thread");
    expect(other.sessionId).toBeUndefined();
    expect(readThreads(h.env, "helper")[CARD]).toMatchObject({ agent: "claude", repo: null, session_id: "work-2" });
    // The orchestrator keeps one session of its own.
    expect(h.turns.filter((t) => t.prompt.startsWith("You are the orchestrator")).map((t) => t.sessionId)).toEqual([undefined, "orch-1", "orch-1"]);
  });

  it("keeps the orchestrator's session through one failed turn, and starts a new one after two in a row", async () => {
    const failed: TurnResult = { ok: false, text: "", error: "rate limited", exitCode: 1 };
    // Turn 1 decides, 2 fails, 3 decides, 4 and 5 fail, 6 onward decide.
    const h = harness({ decide: (_turn, n) => ([2, 4, 5].includes(n) ? failed : '{"decision":"dispatch","repo":null,"remember":[]}') });
    const orchestrator = () => h.turns.filter((t) => t.prompt.startsWith("You are the orchestrator"));
    for (let n = 0; n < 3; n++) {
      h.send(line({ reply_to: { kind: "comment", recording_id: `dddddddd-0000-4000-8000-00000000020${n}` } }));
      await h.runner.idle();
    }
    expect(orchestrator().map((t) => t.sessionId)).toEqual([undefined, "orch-1", "orch-1", "orch-1", "orch-1", undefined]);
    // Every request was decided all the same.
    expect(h.workerTurns()).toHaveLength(3);
    expect(h.emitted.filter((e) => e.event === "orchestrator_renewed")).toEqual([{ type: "runner", event: "orchestrator_renewed", why: "failed_turns" }]);
    // A new session reads the guide; a continued one is told where it is, for after a compaction.
    expect(orchestrator()[0].prompt).toContain("Read /pkg/orchestrator.md in full before anything else");
    expect(orchestrator()[2].prompt).toContain("If you no longer have all of it in front of you, read it again in full");
    expect(orchestrator()[2].prompt).not.toContain("before anything else");
    expect(orchestrator()[5].prompt).toContain("This is a new session");
    expect(orchestrator()[5].prompt).toContain("Work in hand:");
    // The worker on a thread it handled before gets the same pointer.
    h.send(line({ reply_to: { kind: "comment", recording_id: "dddddddd-0000-4000-8000-000000000200" } }));
    await h.runner.idle();
    expect(h.workerTurns()[3].prompt).toContain("read it again in full first");
  });

  it("runs no more workers at once than the cap, and one at a time on a thread", async () => {
    let running = 0;
    let most = 0;
    const work = async () => { most = Math.max(most, ++running); await delay(15); running--; return { ok: true, text: "ok", sessionId: "s", exitCode: 0 }; };
    const capped = harness({ start: { max_workers: 2 }, work });
    for (let n = 0; n < 5; n++) capped.send(line({ reply_to: { kind: "comment", recording_id: `dddddddd-0000-4000-8000-00000000010${n}` } }));
    await capped.runner.idle();
    expect(most).toBe(2);
    most = 0;
    const thread = harness({ work });
    for (let n = 0; n < 3; n++) thread.send(line());
    await thread.runner.idle();
    expect(most).toBe(1);
    expect(thread.workerTurns()).toHaveLength(3);
  });

  it("routes by the person's rules, and never to an agent with no guardrails under guarded", async () => {
    const rules = [{ match: { project: P1 }, worker: "pi" as const, model: "tiny" }];
    const full = harness({ rules });
    full.send(line());
    await full.runner.idle();
    expect(full.workerTurns()[0]).toMatchObject({ agent: "pi", model: "tiny" });
    const guarded = harness({ rules, start: { permissions: "guarded" } });
    guarded.send(line());
    await guarded.runner.idle();
    expect(guarded.workerTurns()[0]).toMatchObject({ agent: "claude", permissions: "guarded" });
  });

  it("answers a typed message through the orchestrator, and records a repository it confirms", async () => {
    const repo = folder();
    const h = harness({ decide: (turn) => {
      expect(turn.prompt).toContain('Message: "Website goes in the web repo"');
      return `Noted: Website's work goes there.\n{"decision":"answer","remember":[{"project_id":"${P1}","path":${JSON.stringify(repo)}}]}`;
    } });
    expect(await h.runner.say("Website goes in the web repo")).toBe("Noted: Website's work goes there.");
    expect(readRepos(h.env, "helper")[P1].path).toBe(repo);
  });

  it("stops its coding agents at once when told to, leaving the request for Thicket to mark interrupted", async () => {
    const h = harness({ settles: false, work: (turn) => new Promise((resolve) => { turn.signal!.addEventListener("abort", () => resolve({ ok: false, text: "", exitCode: null, error: "stopped" })); }) });
    h.send(line());
    await vi.waitFor(() => expect(h.runner.workers()[0].state).toBe("running"));
    h.runner.killAll();
    await h.runner.idle();
    expect(h.api.settle).not.toHaveBeenCalled();
    expect(h.runner.workers()[0]).toMatchObject({ state: "failed", outcome: "Stopped while it was working." });
  });
});

// --- A whole run against a fake Thicket ---------------------------------------

function settings(patch: Partial<ConnectSettings> = {}): ConnectSettings {
  return {
    version: 1, profile: "helper", base_url: host, organization: "acme", agent_membership_id: AGENT, agent_name: "Helper",
    agent_type: "personal", operator_id: JASON, operator_name: "Jason Hanschell", operator_from: "owner", owner_id: JASON,
    trust: "operator", allow: [], allow_assignments_from_authorized: false, allow_agents: [],
    agent_caps: { ...AGENT_CAPS }, serve: [{ id: P1, name: "Website" }], watch_completions: [], saved_at: "2026-10-17T00:00:00.000Z", ...patch,
  };
}

function inboxItem(id: string): InboxItem {
  return {
    id, reason: "mentioned", status: "pending",
    requester: { membership_id: JASON, name: "Jason Hanschell", kind: "person", client: false }, requester_membership_id: JASON,
    source: { id: COMMENT, type: "comment", project_id: P1, parent_id: CARD, title: null, content: "<p>please look</p>", creator_membership_id: JASON, updated_at: "2026-10-17T10:00:00.000Z" },
    subject: { id: CARD, type: "card", title: "Fix the date picker" }, project: { id: P1, name: "Website" },
    reply_to: { kind: "comment", recording_id: CARD }, runtime_id: null, result: null, created_at: "2026-10-17T10:00:00.000Z",
  };
}

describe("thicket connect --orchestrator", () => {
  it("takes a request from the inbox to a settled reply, answers on its socket, and stops when the work is done", async () => {
    const env = environment(); await connectedAgent(env); writeConnectSettings(env, "helper", settings());
    const id = "eeeeeeee-0000-4000-8000-0000000000a1";
    const state: Record<string, string> = { [id]: "pending" };
    const cheers: string[] = [];
    const routes: Route[] = [(call) => {
      if (call.path === "/api/v1/acme/my/agent/inbox" && call.method === "GET") {
        const want = new URLSearchParams(call.search).get("status") ?? "pending";
        return json({ items: Object.entries(state).filter(([, s]) => s === want).map(([key]) => inboxItem(key)) });
      }
      const one = call.path.match(/\/my\/agent\/inbox\/([0-9a-f-]+)$/);
      if (one && call.method === "POST") { state[one[1]] = call.body.status === "claim" ? "running" : String(call.body.status); return json(inboxItem(one[1])); }
      if (call.path === `/api/v1/acme/recordings/${COMMENT}/cheers`) { cheers.push(String(call.body.content)); return json({ id: "c1", content: call.body.content }); }
      return undefined;
    }];
    const thicket = agentThicket({ routes });
    const ctx = new CliContext({ profile: "helper" }, env, thicket.transport);
    const out: Record<string, unknown>[] = [];
    let release!: () => void;
    const working = new Promise<void>((resolve) => { release = resolve; });
    const runTurn = async (turn: Turn): Promise<TurnResult> => {
      if (turn.prompt.startsWith("You are the orchestrator")) {
        return { ok: true, text: turn.prompt.includes("Message:") ? 'One request is running.\n{"decision":"answer","remember":[]}' : '{"decision":"dispatch","repo":null,"remember":[]}', sessionId: "o", exitCode: 0 };
      }
      expect(turn.env.PATH?.split(":")[0]).toBe(join(env.THICKET_CONFIG_DIR!, "connect", "helper.run", "bin"));
      expect(turn.env.THICKET_TOKEN).toBeUndefined();
      await working;
      state[id] = "completed"; // the worker settles its request
      return { ok: true, text: "Replied.", sessionId: "w", exitCode: 0 };
    };
    const run = runConnector(ctx, { orchestrator: "claude", maxWorkers: "4" }, {
      runTurn, isInstalled: async () => true, signals: false, write: (text) => { out.push(JSON.parse(text)); }, pause: () => delay(5),
    });
    const socket = socketPath(env, "helper");
    await vi.waitFor(async () => expect((await ask<{ state: string }[]>(socket, "helper", { op: "workers" }))[0]?.state).toBe("running"), { timeout: 4000 });
    expect(cheers).toEqual(["👀"]);
    expect(readStart(env, "helper")).toMatchObject({ orchestrator: "claude", worker: "claude", max_workers: 4 });
    expect((await ask<{ answer: string }>(socket, "helper", { op: "say", message: "What is running?" })).answer).toBe("One request is running.");
    await expect(runConnector(new CliContext({ profile: "helper" }, env, thicket.transport), { run: true }, { runTurn, isInstalled: async () => true, signals: false })).rejects.toThrow();
    expect(await ask(socket, "helper", { op: "stop" })).toMatchObject({ stopping: true, in_hand: 1 });
    release();
    await run;
    expect(state[id]).toBe("completed");
    expect(existsSync(socket)).toBe(false);
    const events = out.map((row) => `${row.type}${row.event ? `:${row.event}` : row.state ? `:${row.state}` : ""}`);
    expect(events).toEqual(expect.arrayContaining(["connected", "runner:running", "request", "worker:started", "runner:stopping", "worker:finished", "runner:stopped"]));
    expect(thicket.calls.filter((c) => c.path.endsWith("/my/agent/session")).at(-1)?.body.stop).toBe(true);
    await expect(ask(socket, "helper", { op: "workers" })).rejects.toThrow("No connector is doing the work itself");
  });

  it("refuses a coding agent that isn't installed, before it holds the session", async () => {
    const env = environment(); await connectedAgent(env); writeConnectSettings(env, "helper", settings());
    const thicket = agentThicket();
    await expect(runConnector(new CliContext({ profile: "helper" }, env, thicket.transport), { orchestrator: "codex" }, { isInstalled: async () => false, signals: false }))
      .rejects.toThrow("codex is not installed");
    expect(thicket.calls.some((c) => c.path.endsWith("/my/agent/session"))).toBe(false);
  });
});
