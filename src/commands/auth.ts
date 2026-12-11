// Auth & identity: the browser hand-off login (no password ever touches the
// CLI), token storage, status, and org selection.
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import pc from "picocolors";
import { openBrowser } from "../lib/browser.js";
import { credentialsPath, updateProfile } from "../lib/config.js";
import { userAgent, VERSION, type CliContext } from "../lib/context.js";
import {
  deleteStoredToken,
  getStoredToken,
  storeToken,
} from "../lib/keyring.js";
import { startLoopback } from "../lib/loopback.js";
import { NODE_FLOOR, nodeMeetsFloor } from "../lib/node-floor.js";
import { CliError, table, toCliError, type CommandResult } from "../lib/output.js";
import type { CommandSpec } from "../lib/registry.js";
import { CLI_CLIENT_ID, oauthBaseUrl, parseConnectionCredential, requestOAuthTokens, revokeOAuthConnection, withCredentialLock, type OAuthCredential } from "../lib/oauth.js";

const CATEGORY = "Auth & Config";

async function readTokenFromStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliError(
      "usage",
      "--with-token reads the token from stdin",
      "Pipe it in: printf '%s' \"$TOKEN\" | thicket auth login --with-token",
    );
  }
  const lines: string[] = [];
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) lines.push(line);
  const token = lines.join("").trim();
  if (!token) throw new CliError("usage", "No token arrived on stdin");
  return token;
}

async function login(
  ctx: CliContext,
  _args: string[],
  options: Record<string, unknown>,
): Promise<CommandResult> {
  if (options.scope !== "read" && options.scope !== "full") throw new CliError("usage", "Scope must be read or full");
  const scope = String(options.scope);
  const { profile } = ctx.settings;
  const baseUrl = oauthBaseUrl(ctx.settings.baseUrl);
  const existing = await getStoredToken(profile, ctx.env);
  if (existing && parseConnectionCredential(existing.token)?.kind === "agent")
    throw new CliError("auth", "This profile belongs to a named agent", "Choose a separate profile for your personal connection, or disconnect this profile first");

  let token: string;
  let connection: OAuthCredential | undefined;
  if (options.withToken) {
    token = await readTokenFromStdin();
    if (!token.startsWith("thicket_pat_")) throw new CliError("usage", "--with-token requires a personal access token", "For a browser connection, run: thicket auth login");
  } else {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(16).toString("base64url");
    const { port, result, close } = await startLoopback(state, undefined, baseUrl);
    void result.catch(() => {}); // Browser launch can fail before we await the callback.
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const authorizeUrl =
      `${baseUrl}/oauth/authorize?` +
      new URLSearchParams({
        client_id: CLI_CLIENT_ID,
        response_type: "code",
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        scope: scope === "full" ? "thicket.read thicket.write offline_access" : "thicket.read offline_access",
        resource: `${baseUrl}/api/v1`,
      }).toString();
    try {
      const opened = await openBrowser(authorizeUrl);
      process.stderr.write(
        (opened
          ? "Waiting for approval in your browser. If nothing opened, visit:\n"
          : "Open this URL in your browser to approve the sign-in:\n") +
          `  ${authorizeUrl}\n`,
      );
      const { code } = await result;
      connection = await requestOAuthTokens(baseUrl, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri }, userAgent(), ctx.fetch.bind(ctx));
      token = connection.token;
    } finally { close(); }
  }

  // Validate before storing: a bad paste should fail loudly here, not later.
  const probe = await ctx.fetch(`${baseUrl}/api/v1/authorization`, {
    headers: { authorization: `Bearer ${token}`, "user-agent": userAgent() },
    signal: AbortSignal.timeout(30_000), redirect: "error",
  });
  if (!probe.ok) {
    throw new CliError(
      "auth",
      `The token did not authenticate (HTTP ${probe.status})`,
    );
  }
  const doc = (await probe.json()) as {
    organizations: { slug: string; name: string }[];
    scope: string;
  };

  const store = await withCredentialLock(ctx.env, async () => {
    const previous = await getStoredToken(profile, ctx.env);
    if (previous && parseConnectionCredential(previous.token)?.kind === "agent")
      throw new CliError("auth", "This profile was connected as an agent by another process", "Choose a separate profile for your personal connection");
    const store = await storeToken(profile, connection ? JSON.stringify(connection) : token, ctx.env, previous?.store);
    updateProfile(profile, { base_url: baseUrl }, ctx.env);
    return store;
  });
  const orgs = doc.organizations;
  if (orgs.length === 1) {
    updateProfile(profile, { org: orgs[0].slug }, ctx.env);
  }
  const storeLabel =
    store === "keychain"
      ? "the macOS Keychain"
      : store === "secret-service"
        ? "the system keyring"
        : credentialsPath(ctx.env);
  return {
    data: {
      profile,
      authentication: connection ? "oauth" : "personal_access_token",
      scope: doc.scope,
      token_store: store,
      organizations: orgs,
    },
    summary: `Connected (${doc.scope} access). Credentials stored in ${storeLabel}.`,
    human: [
      `${pc.green("Signed in.")} Scope: ${doc.scope}. Token stored in ${storeLabel}.`,
      orgs.length === 1
        ? `Organization: ${orgs[0].name} (${orgs[0].slug})`
        : `You can reach ${orgs.length} organizations: ${orgs.map((o) => o.slug).join(", ")}`,
    ],
    breadcrumbs: [
      { action: "status", cmd: "thicket auth status", description: "Verify the sign-in" },
      { action: "projects", cmd: "thicket projects", description: "List your projects" },
      ...(orgs.length > 1
        ? [{ action: "org", cmd: "thicket orgs use <slug>", description: "Pick a default organization" }]
        : []),
    ],
  };
}

async function logout(ctx: CliContext): Promise<CommandResult> {
  const { profile, baseUrl } = ctx.settings;
  const { had, connection, gone } = await withCredentialLock(ctx.env, async () => {
    const had = await getStoredToken(profile, ctx.env);
    const connection = had ? parseConnectionCredential(had.token) : null;
    const outcome = connection ? await revokeOAuthConnection(connection, userAgent(), ctx.fetch.bind(ctx)) : null;
    await deleteStoredToken(profile, ctx.env);
    return { had, connection, gone: outcome === "already_gone" };
  });
  return {
    data: { profile, removed: !!had },
    summary: had
      ? `Signed out: the stored token for profile "${profile}" was removed from this machine.`
      : `Nothing stored for profile "${profile}".`,
    notice: had && !connection
      ? `The token itself stays valid until revoked: ${baseUrl} → Me → API Tokens`
      : gone
        ? "Thicket had already ended this agent connection (a newer connection replaced it, or it was disconnected in the app)"
        : undefined,
    human: [
      had
        ? `${pc.green("Signed out.")} Removed the stored token for profile "${profile}".`
        : `Nothing stored for profile "${profile}".`,
    ],
  };
}

/** A refused agent connection is never fixed by a person's sign-in: say what does fix it. */
async function agentConnectionEnded(ctx: CliContext, thrown: unknown): Promise<unknown> {
  const err = toCliError(thrown);
  if (err.code !== "auth" || ctx.env.THICKET_TOKEN?.trim()) return thrown;
  const { profile } = ctx.settings;
  const stored = await getStoredToken(profile, ctx.env).catch(() => null);
  let agent = false;
  try { agent = !!stored && parseConnectionCredential(stored.token)?.kind === "agent"; } catch { return thrown; }
  if (!agent) return thrown;
  return new CliError("auth", `Thicket refused this agent's connection (profile "${profile}")`,
    `It was replaced or disconnected. Remove it with: thicket auth logout --profile ${profile}, then connect again with: thicket auth agent connect --profile ${profile}`);
}

async function status(ctx: CliContext): Promise<CommandResult> {
  try { return await readStatus(ctx); }
  catch (err) { throw await agentConnectionEnded(ctx, err); }
}

async function readStatus(ctx: CliContext): Promise<CommandResult> {
  const creds = await ctx.credentials();
  const { profile, org, baseUrl, sources } = ctx.settings;
  if (!creds) {
    throw new CliError(
      "auth",
      `Not signed in (profile "${profile}")`,
      "Run: thicket auth login",
    );
  }
  const doc = await ctx.authorization();
  const data = {
    profile,
    token_store: creds.store,
    base_url: baseUrl,
    scope: doc.scope,
    expires_at: doc.expires_at,
    identity: doc.identity,
    org: org ?? null,
    org_source: sources.org ?? null,
    organizations: doc.organizations,
  };
  return {
    data,
    summary: `Signed in (${doc.scope} scope), ${doc.organizations.length} organization${doc.organizations.length === 1 ? "" : "s"}`,
    human: [
      `${pc.green("Signed in.")}`,
      `  Profile:  ${profile} (token from ${creds.store})`,
      `  Host:     ${baseUrl}`,
      `  Scope:    ${doc.scope}${doc.expires_at ? `, expires ${doc.expires_at}` : ""}`,
      `  Acting org: ${org ?? (doc.organizations.length === 1 ? doc.organizations[0].slug : pc.yellow("none set; pass --org or run: thicket orgs use <slug>"))}`,
      "",
      ...table(
        ["ORGANIZATION", "SLUG", "ROLE"],
        doc.organizations.map((o) => [o.name, o.slug, o.role]),
      ),
    ],
  };
}

async function printToken(ctx: CliContext): Promise<CommandResult> {
  const creds = await ctx.credentials();
  if (!creds) {
    throw new CliError("auth", "Not signed in", "Run: thicket auth login");
  }
  return {
    data: { token: creds.token },
    human: [creds.token],
    ids: [creds.token],
  };
}

async function orgsList(ctx: CliContext): Promise<CommandResult> {
  const doc = await ctx.authorization();
  const rows = doc.organizations;
  return {
    data: rows,
    summary: `${rows.length} organization${rows.length === 1 ? "" : "s"}`,
    human: table(
      ["NAME", "SLUG", "ROLE"],
      rows.map((o) => [o.name, o.slug, o.role]),
    ),
    ids: rows.map((o) => o.slug),
    breadcrumbs: [
      { action: "use", cmd: "thicket orgs use <slug>", description: "Set the default organization" },
      { action: "projects", cmd: "thicket projects --org <slug>", description: "List an organization's projects" },
    ],
  };
}

async function orgsUse(
  ctx: CliContext,
  args: string[],
): Promise<CommandResult> {
  const ref = args[0];
  const org = await ctx.membershipFor(ref);
  if (!org) {
    const doc = await ctx.authorization();
    throw new CliError(
      "not_found",
      `"${ref}" names no organization you belong to`,
      `Yours: ${doc.organizations.map((o) => o.slug).join(", ")}`,
    );
  }
  // Saved as the current slug: any slug carrying the key keeps naming it.
  updateProfile(ctx.settings.profile, { org: org.slug }, ctx.env);
  return {
    data: { profile: ctx.settings.profile, org: org.slug },
    summary: `Default organization for profile "${ctx.settings.profile}" is now ${org.name} (${org.slug}).`,
    human: [`${pc.green("Saved.")} Commands now act in ${org.name} (${org.slug}).`],
  };
}

/** For an agent credential: the agent's own person, with its owner when it is a personal agent. */
async function agentPerson(ctx: CliContext, doc: Awaited<ReturnType<CliContext["authorization"]>>) {
  const org = doc.organizations.length === 1 && doc.organizations[0].membership_kind === "agent" ? doc.organizations[0] : null;
  if (!org) return null;
  try {
    const sdk = await ctx.sdk();
    const person = await sdk.client.request<{ name: string; boss?: { membership_id: string; name: string } | null }>(
      "GET", `/api/v1/${org.slug}/people/${org.membership_id}`);
    const boss = person.boss ?? null;
    return { membership_id: org.membership_id, name: person.name, organization: org.slug, agent_type: boss ? "personal" : "shared", boss };
  } catch {
    return null; // Best effort: the membership id already says who.
  }
}

async function me(ctx: CliContext): Promise<CommandResult> {
  const doc = await ctx.authorization();
  const agent = await agentPerson(ctx, doc);
  return {
    data: agent ? { ...doc, agent } : doc,
    summary: agent
      ? `${agent.name}, a ${agent.agent_type} agent${agent.boss ? ` of ${agent.boss.name}` : ""} in ${agent.organization}; ${doc.scope} scope`
      : `Authenticated with ${doc.scope} scope; ${doc.organizations.length} organization${doc.organizations.length === 1 ? "" : "s"}`,
    human: [
      ...(agent ? [`Agent: ${agent.name}, a ${agent.agent_type} agent${agent.boss ? ` of ${agent.boss.name}` : ""}`] : []),
      `Identity: ${doc.identity.id}`,
      `Scope: ${doc.scope}${doc.expires_at ? ` (expires ${doc.expires_at})` : ""}`,
      ...doc.organizations.map(
        (o) => `  ${o.name} (${o.slug}) as ${o.role} (${o.membership_kind ?? "person"}), membership ${o.membership_id}`,
      ),
    ],
    breadcrumbs: [
      { action: "assignments", cmd: "thicket assignments", description: "Your open work" },
    ],
  };
}

async function doctor(ctx: CliContext): Promise<CommandResult> {
  const checks: { check: string; ok: boolean; detail: string }[] = [];
  const push = (check: string, ok: boolean, detail: string) =>
    checks.push({ check, ok, detail });

  push(
    "node",
    nodeMeetsFloor(process.versions.node),
    `v${process.versions.node} (needs ${NODE_FLOOR})`,
  );
  push("cli", true, `thicket-cli ${VERSION}`);
  push("host", true, ctx.settings.baseUrl);

  // Reachability is separate from authentication: any HTTP answer from
  // the host means the API is up, even a 401 for a missing token.
  try {
    const probe = await fetch(`${ctx.settings.baseUrl}/api/v1/authorization`, {
      headers: { "user-agent": userAgent() },
      signal: AbortSignal.timeout(8000),
    });
    push("reach", true, `${ctx.settings.baseUrl} answered HTTP ${probe.status}`);
  } catch (err) {
    push("reach", false, `${ctx.settings.baseUrl} unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }

  const creds = await ctx.credentials();
  push(
    "token",
    !!creds,
    creds ? `present (from ${creds.store})` : "missing; run: thicket auth login",
  );
  let whoami: Record<string, unknown> | null = null;
  if (creds) {
    try {
      const doc = await ctx.authorization();
      push("api", true, `authenticated, scope ${doc.scope}`);
      const orgCount = doc.organizations.length;
      const acting =
        ctx.settings.org ??
        (orgCount === 1 ? doc.organizations[0].slug : null);
      push(
        "org",
        !!acting || orgCount === 0,
        acting
          ? `acting in ${acting}`
          : `no default among ${orgCount} orgs; run: thicket orgs use <slug>`,
      );
      const org = (acting ? await ctx.membershipFor(acting) : undefined) ?? null;
      whoami = {
        identity: doc.identity.id,
        scope: doc.scope,
        expires_at: doc.expires_at,
        org: org?.slug ?? null,
        membership_id: org?.membership_id ?? null,
        role: org?.role ?? null,
        membership_kind: org?.membership_kind ?? (org ? "person" : null),
        organizations: doc.organizations.map((o) => ({
          slug: o.slug,
          membership_id: o.membership_id,
          role: o.role,
          membership_kind: o.membership_kind ?? "person",
        })),
      };
      push(
        "whoami",
        !!org || orgCount === 0,
        org
          ? `membership ${org.membership_id} (${org.membership_kind ?? "person"}, ${org.role}) in ${org.slug}`
          : "no acting org",
      );
    } catch (err) {
      push("api", false, err instanceof Error ? err.message : String(err));
    }
  }
  const healthy = checks.every((c) => c.ok);
  return {
    data: { healthy, checks, whoami },
    summary: healthy ? "All checks passed" : "Some checks failed",
    human: checks.map(
      (c) => `${c.ok ? pc.green("ok ") : pc.red("FAIL")} ${c.check.padEnd(6)} ${c.detail}`,
    ),
  };
}

const loginSpec: Omit<CommandSpec, "path"> = {
  category: CATEGORY,
  summary: "Connect through your browser with OAuth",
  description:
    "Approve access in Thicket. Credentials are stored in the OS keyring (credentials file fallback) and refresh automatically. Use --with-token to read a personal access token from stdin for automation.",
  flags: [
    { flag: "--scope <scope>", description: "Access: full (default) or read", default: "full" },
    { flag: "--with-token", description: "Read a personal access token from stdin instead of the browser flow" },
  ],
  notes: [
    "Read-and-write access is shown before approval; --scope read requests read-only access",
    "Disconnect browser connections in Me, under Connected Apps, or run thicket auth logout",
    "Personal access tokens remain managed in Me, under API Tokens",
  ],
  handler: login,
};

export const authCommands: CommandSpec[] = [
  { path: ["auth", "login"], ...loginSpec },
  { path: ["login"], ...loginSpec, summary: "Alias of auth login" },
  {
    path: ["auth", "logout"],
    category: CATEGORY,
    summary: "Disconnect OAuth and remove this profile's stored credentials",
    notes: ["Personal tokens are only removed locally; revoke them in Me, under API Tokens"],
    handler: logout,
  },
  {
    path: ["logout"],
    category: CATEGORY,
    summary: "Alias of auth logout",
    handler: logout,
  },
  {
    path: ["auth", "status"],
    category: CATEGORY,
    summary: "Show who you are signed in as, and from where",
    handler: status,
  },
  {
    path: ["auth", "token"],
    category: CATEGORY,
    summary: "Print the stored token for scripts",
    notes: ["Prints the secret to stdout; pipe with care"],
    handler: printToken,
  },
  {
    path: ["orgs"],
    category: CATEGORY,
    summary: "List the organizations you can reach",
    handler: orgsList,
  },
  {
    path: ["orgs", "list"],
    category: CATEGORY,
    summary: "List the organizations you can reach",
    handler: orgsList,
  },
  {
    path: ["orgs", "use"],
    category: CATEGORY,
    summary: "Save a default organization for this profile",
    args: [{ name: "slug", description: "Organization slug, or its key", required: true }],
    handler: orgsUse,
  },
  {
    path: ["me"],
    category: CATEGORY,
    summary: "Introspect the credential: identity, orgs, scope",
    notes: [
      "membership_id per org is who you are inside it (assignees speak membership ids)",
      "For a named agent's profile, data.agent gives its name and, for a personal agent, its owner (boss)",
    ],
    handler: me,
  },
  {
    path: ["doctor"],
    category: CATEGORY,
    summary: "Check CLI health: node, token, API reachability, org, whoami",
    notes: ["--json gives {healthy, checks[], whoami} with membership_kind (person or agent)"],
    handler: doctor,
  },
];
