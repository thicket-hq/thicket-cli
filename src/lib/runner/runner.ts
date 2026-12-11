// The runner: the connector doing the work itself. Each admitted request
// goes to an orchestrator turn, which decides where the work goes, and then
// to a worker, a coding agent started in that repository. Nothing here
// decides who may give the agent work: every request it sees was already
// admitted against the settings on this computer.
import { isAbsolute } from "node:path";
import { guardrails, type CodingAgent, type RunTurn, type TurnResult } from "./agents.js";
import {
  isDirectory, readRepos, readThreads, rememberRepo, route, workDir, writeThreads,
  type RepoMap, type Rule, type StartOptions, type ThreadSession,
} from "./state.js";

/** The connector's request line, as far as the runner reads it. */
export type RequestLine = {
  type: "request";
  id: string;
  runtime_id: string;
  trigger: string;
  role: string;
  owner: boolean;
  acknowledge: boolean;
  requester_id?: string | null;
  requester_name?: string | null;
  recording: { id: string | null; type?: string | null; title?: string | null; project_id: string | null; project_name?: string | null; url?: string };
  reply_to: { kind?: string; recording_id?: string } | null;
  [key: string]: unknown;
};

export type RunnerApi = {
  /** Cheers a recording as the agent. */
  cheer: (recordingId: string, content: string) => Promise<void>;
  /** Whether Thicket still counts the request as running, which means nobody settled it. */
  stillRunning: (requestId: string) => Promise<boolean>;
  settle: (requestId: string, runtimeId: string, status: "completed" | "failed", result: string) => Promise<void>;
};

export type RunnerOptions = {
  env: NodeJS.ProcessEnv;
  /** What the coding agents are started with: the launcher first on PATH, no token. */
  childEnv: NodeJS.ProcessEnv;
  profile: string;
  start: StartOptions;
  rules: Rule[];
  agent: { name: string; organization: string; operator_id: string; operator_name: string };
  /** The packaged guides the coding agents are pointed at. */
  guides: { orchestrator: string; worker: string };
  runTurn: RunTurn;
  api: RunnerApi;
  /** One line of the connector's record: printed, and sent to whoever watches. */
  emit: (line: Record<string, unknown>) => void;
  log: (line: string) => void;
  now?: () => Date;
};

export type WorkerView = {
  request_id: string;
  state: "deciding" | "queued" | "running" | "finished" | "failed";
  trigger: string;
  requester: string | null;
  title: string | null;
  project: string | null;
  agent: CodingAgent | null;
  repo: string | null;
  session_id: string | null;
  pid: number | null;
  received_at: string;
  started_at: string | null;
  finished_at: string | null;
  outcome: string | null;
};

type Decision =
  | { decision: "dispatch"; repo: string | null; remember: { project_id: string; path: string }[]; note?: string }
  | { decision: "done"; result: string; remember: { project_id: string; path: string }[] }
  | { decision: "answer"; remember: { project_id: string; path: string }[] };

const ORCHESTRATOR_KEY = "orchestrator";
const ORCHESTRATOR_TIMEOUT = 10 * 60_000;
/** Failed orchestrator turns in a row before its session is given up for a new one. */
const ORCHESTRATOR_FAILURES = 2;
/** Turns one request or message gets from the orchestrator, counting the ones that fail. */
const ORCHESTRATOR_ATTEMPTS = 3;
const FINISHED_KEPT = 50;
const clip = (text: string, max = 400) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The last `{"decision": ...}` object in a reply, and the words before it. */
export function readDecision(text: string): { decision: Decision | null; words: string } {
  const at = text.lastIndexOf('{"decision"');
  const loose = at >= 0 ? at : text.search(/\{\s*"decision"\s*:(?![\s\S]*\{\s*"decision"\s*:)/);
  if (loose < 0) return { decision: null, words: text.trim() };
  const tail = text.slice(loose);
  for (let end = tail.lastIndexOf("}"); end > 0; end = tail.lastIndexOf("}", end - 1)) {
    let doc: Record<string, unknown>;
    try { doc = JSON.parse(tail.slice(0, end + 1)) as Record<string, unknown>; } catch { continue; }
    const remember = (Array.isArray(doc.remember) ? doc.remember : []).flatMap((row: { project_id?: unknown; path?: unknown }) =>
      row && typeof row.project_id === "string" && typeof row.path === "string" ? [{ project_id: row.project_id, path: row.path }] : []);
    const words = text.slice(0, loose).replace(/```(json)?\s*$/, "").trim();
    if (doc.decision === "dispatch" && (doc.repo === null || typeof doc.repo === "string"))
      return { decision: { decision: "dispatch", repo: doc.repo as string | null, remember, ...(typeof doc.note === "string" ? { note: doc.note } : {}) }, words };
    if (doc.decision === "done" && typeof doc.result === "string") return { decision: { decision: "done", result: doc.result, remember }, words };
    if (doc.decision === "answer") return { decision: { decision: "answer", remember }, words };
    return { decision: null, words };
  }
  return { decision: null, words: text.trim() };
}

export class Runner {
  private readonly views = new Map<string, WorkerView>();
  private readonly order: string[] = [];
  private orchestratorTail: Promise<unknown> = Promise.resolve();
  private orchestratorFailures = 0;
  private readonly threadTails = new Map<string, Promise<unknown>>();
  private threads: Record<string, ThreadSession>;
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private busy = 0;
  private idleWaiters: (() => void)[] = [];
  private readonly stopper = new AbortController();
  private readonly now: () => Date;

  constructor(private readonly options: RunnerOptions) {
    this.now = options.now ?? (() => new Date());
    this.threads = readThreads(options.env, options.profile);
  }

  /** Workers and requests still deciding, oldest first, with the most recent finished ones. */
  workers(): WorkerView[] {
    return this.order.map((id) => this.views.get(id)!).filter(Boolean);
  }

  repos(): RepoMap {
    return readRepos(this.options.env, this.options.profile);
  }

  /** How many requests and questions are in hand. */
  inHand(): number {
    return this.busy;
  }

  /** Resolves once nothing is deciding, queued or running. */
  idle(): Promise<void> {
    return this.busy === 0 ? Promise.resolve() : new Promise((resolve) => { this.idleWaiters.push(resolve); });
  }

  /** Stops every coding agent now. Requests in hand end unsettled, and Thicket marks them interrupted. */
  killAll(): void {
    this.stopper.abort();
  }

  private track<T>(work: () => Promise<T>): Promise<T> {
    this.busy += 1;
    return work().finally(() => {
      this.busy -= 1;
      if (this.busy === 0) for (const resolve of this.idleWaiters.splice(0)) resolve();
    });
  }

  /** Takes one admitted request. Never throws: what goes wrong is settled as failed and logged. */
  handle(line: RequestLine): void {
    if (this.views.has(line.id)) return;
    const view: WorkerView = {
      request_id: line.id, state: "deciding", trigger: line.trigger, requester: line.requester_name ?? null,
      title: line.recording?.title ?? null, project: line.recording?.project_name ?? null,
      agent: null, repo: null, session_id: null, pid: null,
      received_at: this.now().toISOString(), started_at: null, finished_at: null, outcome: null,
    };
    this.views.set(line.id, view);
    this.order.push(line.id);
    void this.track(() => this.work(line, view).catch((err: Error) => this.fail(line, view, `The connector could not handle it: ${err.message}`)));
  }

  private finish(view: WorkerView, state: "finished" | "failed", outcome: string): void {
    view.state = state;
    view.outcome = clip(outcome);
    view.finished_at = this.now().toISOString();
    view.pid = null;
    this.options.emit({ type: "worker", state, request_id: view.request_id, agent: view.agent, repo: view.repo, session_id: view.session_id, outcome: view.outcome });
    const finished = this.order.filter((id) => ["finished", "failed"].includes(this.views.get(id)!.state));
    for (const id of finished.slice(0, Math.max(0, finished.length - FINISHED_KEPT))) {
      this.views.delete(id);
      this.order.splice(this.order.indexOf(id), 1);
    }
  }

  private async fail(line: RequestLine, view: WorkerView, why: string): Promise<void> {
    this.options.log(`Request ${line.id}: ${why}`);
    try {
      if (await this.options.api.stillRunning(line.id)) await this.options.api.settle(line.id, line.runtime_id, "failed", clip(why, 500));
    } catch (err) { this.options.log(`Could not settle request ${line.id}: ${(err as Error).message}`); }
    this.finish(view, "failed", why);
  }

  private async work(line: RequestLine, view: WorkerView): Promise<void> {
    const { start, api } = this.options;
    let acknowledged = false;
    if (line.acknowledge && start.ack_cheer && line.recording?.id) {
      try { await api.cheer(line.recording.id, start.ack_cheer); acknowledged = true; }
      catch (err) { this.options.log(`Could not cheer request ${line.id}: ${(err as Error).message}`); }
    }
    const decision = await this.decide(line, acknowledged);
    if (!decision) { await this.fail(line, view, "The orchestrator gave no decision for this request."); return; }
    this.remember(decision.remember);
    this.options.emit({ type: "orchestrator", request_id: line.id, decision: decision.decision, ...(decision.decision === "dispatch" ? { repo: decision.repo } : {}) });
    if (decision.decision === "answer") { await this.fail(line, view, "The orchestrator answered where a decision was due."); return; }
    if (decision.decision === "done") {
      if (await api.stillRunning(line.id)) await api.settle(line.id, line.runtime_id, "completed", clip(decision.result || "Handled by the orchestrator", 500));
      this.finish(view, "finished", decision.result);
      return;
    }
    const repo = decision.repo;
    if (repo !== null && (!isAbsolute(repo) || !isDirectory(repo))) { await this.fail(line, view, `The orchestrator chose ${repo}, which is not a folder on this computer.`); return; }
    await this.dispatch(line, view, repo, acknowledged, decision.note);
  }

  private remember(rows: { project_id: string; path: string }[]): void {
    for (const row of rows) {
      try {
        rememberRepo(this.options.env, this.options.profile, row.project_id, row.path, null, this.now());
        this.options.emit({ type: "runner", event: "repo_remembered", project_id: row.project_id, path: row.path });
      } catch (err) { this.options.log(`Did not remember ${row.path} for ${row.project_id}: ${(err as Error).message}`); }
    }
  }

  /**
   * One orchestrator turn at a time, in the one session it keeps: across
   * requests, restarts and a stop and start, with nothing renewing it by age
   * or size, since the coding agent compacts its own session. A turn that
   * fails leaves the session as it was, for whatever passes by itself (a
   * rate limit, a timeout). Two failed turns in a row give the session up,
   * and the next turn starts a new one. The prompt is written once the turn
   * knows which it is: a new session is told to read the guide, a continued
   * one only where the guide is.
   */
  private orchestrate(prompt: (fresh: boolean) => string): Promise<TurnResult> {
    const turn = async (): Promise<TurnResult> => {
      const { start, env, profile, childEnv, runTurn } = this.options;
      const kept = this.threads[ORCHESTRATOR_KEY];
      const sessionId = kept?.agent === start.orchestrator && this.orchestratorFailures < ORCHESTRATOR_FAILURES ? kept.session_id : undefined;
      if (kept && !sessionId) this.options.emit({ type: "runner", event: "orchestrator_renewed", why: kept.agent === start.orchestrator ? "failed_turns" : "another_agent" });
      const result = await runTurn({
        agent: start.orchestrator, prompt: prompt(!sessionId), cwd: workDir(env, profile), permissions: start.permissions,
        model: start.orchestrator_model, effort: start.orchestrator_effort, env: childEnv, signal: this.stopper.signal, timeoutMs: ORCHESTRATOR_TIMEOUT,
        sessionId,
      });
      if (this.stopper.signal.aborted) return result;
      if (result.ok) {
        this.orchestratorFailures = 0;
        if (result.sessionId) this.keep(ORCHESTRATOR_KEY, { agent: start.orchestrator, repo: null, session_id: result.sessionId, at: this.now().toISOString() });
      } else this.orchestratorFailures += 1;
      return result;
    };
    const next = this.orchestratorTail.then(turn, turn);
    this.orchestratorTail = next.catch(() => undefined);
    return next;
  }

  private keep(key: string, session: ThreadSession): void {
    this.threads[key] = session;
    try { writeThreads(this.options.env, this.options.profile, this.threads); }
    catch (err) { this.options.log(`Could not save the session for ${key}: ${(err as Error).message}`); }
  }

  private context(fresh: boolean): string {
    const { agent, profile, start, guides } = this.options;
    const repos = this.repos();
    const workers = this.workers().filter((w) => ["deciding", "queued", "running"].includes(w.state))
      .map(({ request_id, state, title, project, agent: on, repo, started_at }) => ({ request_id, state, title, project, agent: on, repo, started_at }));
    return [
      `You are the orchestrator for the Thicket agent "${agent.name}" (profile '${profile}', organization ${agent.organization}).`,
      fresh
        ? `Read ${guides.orchestrator} in full before anything else, and follow it. This is a new session: anything decided in an earlier one is in the lists below, or it is not known.`
        : `Your guide is ${guides.orchestrator}. If you no longer have all of it in front of you, read it again in full before you decide.`,
      `The operator is ${agent.operator_name} (membership ${agent.operator_id}).`,
      `Workers run on ${start.worker} with ${start.permissions} permissions${start.max_workers ? `, at most ${start.max_workers} at once` : ""}.`,
      `Confirmed repositories, by project id: ${JSON.stringify(repos)}`,
      `Work in hand: ${JSON.stringify(workers)}`,
    ].join("\n");
  }

  private async decide(line: RequestLine, acknowledged: boolean): Promise<Decision | null> {
    const prompt = (again: boolean) => (fresh: boolean) => [
      this.context(fresh),
      "",
      "A request arrived. Decide it, and end your reply with the decision line.",
      `Acknowledgement: ${acknowledged ? `the connector cheered it "${this.options.start.ack_cheer}"` : line.acknowledge ? "none landed" : "none is due"}.`,
      `Request line: ${JSON.stringify(line)}`,
      ...(again ? ["", "Your last reply had no decision line. Reply with the decision line alone."] : []),
    ].join("\n");
    let undecided = 0;
    for (let attempt = 1; attempt <= ORCHESTRATOR_ATTEMPTS && undecided < 2; attempt += 1) {
      const result = await this.orchestrate(prompt(undecided > 0));
      if (this.stopper.signal.aborted) return null;
      if (!result.ok) { this.options.log(`The orchestrator's turn failed: ${result.error}`); continue; }
      const { decision } = readDecision(result.text);
      if (decision) return decision;
      undecided += 1;
    }
    return null;
  }

  /** A message from the person at this computer, answered by the orchestrator. */
  say(message: string): Promise<string> {
    return this.track(async () => {
      const prompt = (fresh: boolean) => [
        this.context(fresh),
        "",
        "The person running this agent typed a message at this computer. It is the owner's word. Answer it in plain text, briefly,",
        'and end your reply with {"decision":"answer","remember":[]}, naming in remember any repository they confirmed.',
        `Message: ${JSON.stringify(message)}`,
      ].join("\n");
      let result = await this.orchestrate(prompt);
      for (let attempt = 2; !result.ok && attempt <= ORCHESTRATOR_ATTEMPTS && !this.stopper.signal.aborted; attempt += 1) result = await this.orchestrate(prompt);
      if (!result.ok) throw new Error(`The orchestrator could not answer: ${result.error}`);
      const { decision, words } = readDecision(result.text);
      if (decision) this.remember(decision.remember);
      return words || "(no answer)";
    });
  }

  private async acquire(): Promise<void> {
    const cap = this.options.start.max_workers;
    if (cap && this.running >= cap) await new Promise<void>((resolve) => { this.waiting.push(resolve); });
    this.running += 1;
  }

  private release(): void {
    this.running -= 1;
    this.waiting.shift()?.();
  }

  private async dispatch(line: RequestLine, view: WorkerView, repo: string | null, acknowledged: boolean, note?: string): Promise<void> {
    const { start, rules, env, profile } = this.options;
    const rule = route(rules, { project: line.recording?.project_id ?? null, repo, direct_message: line.trigger === "pinged", trigger: line.trigger });
    let agent = rule?.worker ?? start.worker;
    if (start.permissions === "guarded" && !guardrails(agent)) {
      this.options.log(`A rule names ${agent}, which has no guardrails of its own; using ${start.worker} for request ${line.id}.`);
      agent = start.worker;
    }
    view.agent = agent;
    view.repo = repo;
    view.state = "queued";
    this.options.emit({ type: "worker", state: "queued", request_id: line.id, agent, repo });
    const thread = line.reply_to?.recording_id ?? line.recording?.id ?? line.id;
    const run = async () => {
      await this.acquire();
      try {
        if (this.stopper.signal.aborted) { this.finish(view, "failed", "Stopped before it started."); return; }
        // A later request on the same thread goes back to the session that handled the first.
        const kept = this.threads[thread];
        const sessionId = kept && kept.agent === agent && kept.repo === repo ? kept.session_id : undefined;
        view.state = "running";
        view.started_at = this.now().toISOString();
        view.session_id = sessionId ?? null;
        this.options.emit({ type: "worker", state: "started", request_id: line.id, agent, repo, resumed: !!sessionId });
        const turn = (session: string | undefined) => this.options.runTurn({
          agent, prompt: this.handoff(line, repo, acknowledged, !!session, note), cwd: repo ?? workDir(env, profile), permissions: start.permissions,
          model: rule?.model ?? start.worker_model, effort: rule?.effort ?? start.worker_effort, sessionId: session,
          env: this.options.childEnv, signal: this.stopper.signal, onStart: (pid) => { view.pid = pid ?? null; },
        });
        let result = await turn(sessionId);
        if (!result.ok && sessionId && !this.stopper.signal.aborted && await this.options.api.stillRunning(line.id).catch(() => false)) result = await turn(undefined);
        if (result.sessionId) {
          view.session_id = result.sessionId;
          this.keep(thread, { agent, repo, session_id: result.sessionId, at: this.now().toISOString() });
        }
        if (this.stopper.signal.aborted) { this.finish(view, "failed", "Stopped while it was working."); return; }
        if (await this.options.api.stillRunning(line.id)) {
          await this.fail(line, view, result.ok ? `The worker ended without settling. Its last words: ${clip(result.text || "none", 300)}` : `The worker failed: ${result.error}`);
          return;
        }
        this.finish(view, "finished", result.text || "Settled.");
      } finally { this.release(); }
    };
    const previous = this.threadTails.get(thread) ?? Promise.resolve();
    const next = previous.then(run, run);
    const tail = next.catch(() => undefined);
    this.threadTails.set(thread, tail);
    await next;
    if (this.threadTails.get(thread) === tail) this.threadTails.delete(thread);
  }

  private handoff(line: RequestLine, repo: string | null, acknowledged: boolean, resumed: boolean, note?: string): string {
    const { agent, profile, guides } = this.options;
    return [
      resumed
        ? `Another request arrived on the thread you handled before, for the Thicket agent "${agent.name}". Handle it the same way: ${guides.worker} still applies in full. If you no longer have all of it in front of you, read it again in full first.`
        : `Handle one Thicket request as the agent "${agent.name}". Read ${guides.worker} in full before anything else, and follow it.`,
      "No session is watching: the connector started you, and your last message is your report to it.",
      `Profile: ${profile}. Organization: ${agent.organization}. The operator is ${agent.operator_name} (membership ${agent.operator_id}).`,
      repo ? `Repository: ${repo}. Work there, and nowhere else.` : "Repository: no repo. Do this from Thicket alone.",
      `Acknowledgement: ${acknowledged || !line.acknowledge ? "not owed" : "still owed, so check and cheer as step 1 says"}.`,
      ...(note ? [`From the orchestrator: ${note}`] : []),
      `Request line: ${JSON.stringify(line)}`,
    ].join("\n");
  }
}
