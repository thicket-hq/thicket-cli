// The flags and notes of `thicket connect` that start the connector doing the
// work itself. Kept apart from the runner so the command can name them
// without loading it.
import type { FlagSpec } from "../registry.js";
import { CODING_AGENTS } from "./agents.js";
import { DEFAULT_ACK } from "./state.js";

const AGENTS = CODING_AGENTS.join(", ");

export const RUNNER_FLAGS: FlagSpec[] = [
  { flag: "--orchestrator <agent>", description: `Do the work with no session open: the coding agent that decides where each request goes (${AGENTS})` },
  { flag: "--worker <agent>", description: "The coding agent that does the work (default: the orchestrator's)" },
  { flag: "--orchestrator-model <model>", description: "The orchestrator's model, as that coding agent names it" },
  { flag: "--orchestrator-effort <level>", description: "The orchestrator's effort, as that coding agent names it" },
  { flag: "--worker-model <model>", description: "The workers' model" },
  { flag: "--worker-effort <level>", description: "The workers' effort" },
  { flag: "--max-workers <n>", description: "How many workers run at once; 0 takes the limit off (default: no limit)" },
  { flag: "--permissions <mode>", description: "full (default: any command and any file, without asking) or guarded (each coding agent under its own guardrails)" },
  { flag: "--ack-cheer <content>", description: `The cheer the connector gives a request before the work starts, 16 characters at most (default ${DEFAULT_ACK})` },
  { flag: "--no-ack-cheer", description: "Give no cheer from the connector" },
  { flag: "--run", description: "Do the work with no session open, started the way this profile was last started" },
];

export const RUNNER_NOTES = [
  "With --orchestrator, or --run, the connector does the work itself: each request goes to the orchestrator, which chooses the repository, and then to a worker. It runs in the foreground until stopped, and does not come back after a restart of the computer",
  "What a start names is kept for the profile, so the next start is thicket connect --profile <agent> --run. A profile runs this way or under a session's monitor, never both",
  "Coding agents run as you, unattended. --permissions full lets them run any command and change any file without asking; guarded keeps each under its own guardrails, and refuses one that has none (pi)",
  `Routing rules go in <config dir>/connect/<profile>.runner.json: {"rules": [{"match": {"project": "<id>", "repo": "<path>", "direct_message": true, "trigger": "assigned"}, "worker": "codex", "model": "...", "effort": "..."}]}. The first rule whose every match key fits a request chooses its worker`,
];

const RUNNER_OPTIONS = ["orchestrator", "worker", "orchestratorModel", "orchestratorEffort", "workerModel", "workerEffort", "maxWorkers", "permissions", "ackCheer"];

export function runnerRequested(options: Record<string, unknown>): boolean {
  return options.run === true || RUNNER_OPTIONS.some((key) => options[key] !== undefined);
}

