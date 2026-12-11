// How other commands reach a running runner: a private socket in the
// profile's run folder. A client sends one JSON line and reads JSON lines
// back; `watch` keeps the line open and streams what happens.
import { existsSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { CliError } from "../output.js";

export type ControlRequest = { op: "status" | "workers" | "restart" | "watch" } | { op: "stop"; now?: boolean } | { op: "say"; message: string };
export type ControlReply = { ok: true; data: unknown } | { ok: false; error: string };
export type Handler = (request: Record<string, unknown>) => Promise<unknown> | unknown;

const NOT_RUNNING = (profile: string) => new CliError("usage", `No connector is doing the work itself for profile "${profile}" on this computer`,
  `Start one with: thicket connect --profile ${profile} --run`);

function lines(socket: Socket, onLine: (line: string) => void): void {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let at: number;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line.trim()) onLine(line);
    }
  });
}

/** Whether a runner answers on this socket. A file left by one that died does not. */
export function alive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!existsSync(path)) { resolve(false); return; }
    const socket = createConnection(path);
    const done = (answer: boolean) => { socket.destroy(); resolve(answer); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(2000, () => done(false));
  });
}

/** Listens on the profile's socket. Refuses when another runner already answers there. */
export async function serve(path: string, handler: Handler): Promise<{ close: () => Promise<void>; publish: (event: unknown) => void }> {
  if (await alive(path)) throw new CliError("usage", "A connector is already doing the work itself for this profile on this computer", "Stop it first with thicket connect stop, or talk to it with thicket connect say");
  rmSync(path, { force: true });
  const sockets = new Set<Socket>();
  const watchers = new Set<Socket>();
  const write = (socket: Socket, value: unknown) => { if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`); };
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => { sockets.delete(socket); watchers.delete(socket); });
    socket.on("error", () => { /* a client that left; close handles it */ });
    let asked = false;
    lines(socket, (line) => {
      if (asked) return;
      asked = true;
      let request: Record<string, unknown>;
      try { request = JSON.parse(line) as Record<string, unknown>; } catch { write(socket, { ok: false, error: "That was not a request" }); socket.end(); return; }
      Promise.resolve()
        .then(() => handler(request))
        .then((data) => {
          write(socket, { ok: true, data });
          if (request.op === "watch") watchers.add(socket); else socket.end();
        })
        .catch((err: Error) => { write(socket, { ok: false, error: err.message }); socket.end(); });
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
  return {
    publish: (event) => { for (const socket of watchers) write(socket, { event }); },
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => { rmSync(path, { force: true }); resolve(); });
    }),
  };
}

/** One request to a running runner, and its one answer. */
export function ask<T = unknown>(path: string, profile: string, request: ControlRequest, timeoutMs = 0): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!existsSync(path)) { reject(NOT_RUNNING(profile)); return; }
    const socket = createConnection(path);
    let settled = false;
    const finish = (fn: () => void) => { if (!settled) { settled = true; socket.destroy(); fn(); } };
    if (timeoutMs) socket.setTimeout(timeoutMs, () => finish(() => reject(new CliError("network", "The connector did not answer in time", "Check it with thicket connect workers list"))));
    socket.once("error", () => finish(() => reject(NOT_RUNNING(profile))));
    socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    lines(socket, (line) => {
      let reply: ControlReply;
      try { reply = JSON.parse(line) as ControlReply; } catch { return; }
      finish(() => reply.ok ? resolve(reply.data as T) : reject(new CliError("api", reply.error)));
    });
    socket.once("close", () => finish(() => reject(new CliError("network", "The connector closed the line before answering"))));
  });
}

/** Follows a running runner: the first answer, then every event until either side closes. */
export function watch(path: string, profile: string, onEvent: (event: unknown) => void): Promise<{ first: unknown; closed: Promise<void>; close: () => void }> {
  return new Promise((resolve, reject) => {
    if (!existsSync(path)) { reject(NOT_RUNNING(profile)); return; }
    const socket = createConnection(path);
    let opened = false;
    let done!: () => void;
    const closed = new Promise<void>((r) => { done = r; });
    socket.once("error", () => { if (!opened) reject(NOT_RUNNING(profile)); done(); });
    socket.once("close", () => { if (!opened) reject(NOT_RUNNING(profile)); done(); });
    socket.once("connect", () => socket.write(`${JSON.stringify({ op: "watch" })}\n`));
    lines(socket, (line) => {
      let doc: { ok?: boolean; data?: unknown; error?: string; event?: unknown };
      try { doc = JSON.parse(line) as typeof doc; } catch { return; }
      if (!opened && doc.ok !== undefined) {
        opened = true;
        if (doc.ok) resolve({ first: doc.data, closed, close: () => socket.destroy() });
        else { reject(new CliError("api", doc.error ?? "The connector refused")); socket.destroy(); }
      } else if (doc.event !== undefined) onEvent(doc.event);
    });
  });
}
