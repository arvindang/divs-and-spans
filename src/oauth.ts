import type { Env } from "./index";
import { newSecret } from "./ids";
import { type Access, crossSite, currentUser, HttpError, sha256 } from "./accounts";
import { countryOf, track } from "./analytics";
import { isReadOnly } from "./billing";

/**
 * OAuth 2.1 for a workspace's MCP endpoint, the way MCP clients expect it: /w/<slug>/mcp
 * answers 401 pointing at its protected-resource metadata (RFC 9728), which names this
 * site as the authorization server (RFC 8414). Agents register themselves (RFC 7591), and
 * a signed-in member approves one workspace on /oauth/authorize (web/account.ts). Codes
 * need PKCE (S256). A token works in one workspace, as that member, and stops working
 * as soon as they leave it.
 */

const ACCESS_MS = 3_600_000;
const REFRESH_MS = 90 * 86_400_000;
const CODE_MS = 10 * 60_000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

export const resourceMetadataUrl = (origin: string, slug: string) => `${origin}/.well-known/oauth-protected-resource/w/${slug}/mcp`;

/** What /w/<slug>/mcp answers without a working token: where to go to get one. */
export function unauthorized(origin: string, slug: string, hadToken: boolean) {
  const challenge = `Bearer resource_metadata="${resourceMetadataUrl(origin, slug)}"${hadToken ? `, error="invalid_token"` : ""}`;
  return new Response(JSON.stringify({ error: hadToken ? "invalid_token" : "unauthorized", error_description: "Connect with OAuth: your MCP client signs you in to the workspace." }), {
    status: 401,
    headers: { "Content-Type": "application/json", "WWW-Authenticate": challenge, ...CORS },
  });
}

/** The member behind a bearer token, for /w/<slug>/mcp. Throws 401 for a missing, expired or other workspace's token, or a member who left. */
export async function agentAccess(request: Request, env: Env, slug: string): Promise<Access> {
  const token = request.headers.get("Authorization")?.match(/^Bearer\s+([a-z0-9]{32})$/i)?.[1];
  if (!token) throw new HttpError(401, "No token.");
  const row = await env.DB.prepare(
    `SELECT t.user_id, w.id, w.slug, w.name, w.status, w.trial_ends_at, w.stripe_subscription_id, m.role
     FROM oauth_tokens t
     JOIN workspaces w ON w.id = t.workspace_id
     JOIN members m ON m.workspace_id = w.id AND m.user_id = t.user_id
     WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ? AND w.slug = ?`,
  )
    .bind(await sha256(token), Date.now(), slug)
    .first<{ user_id: string; id: string; slug: string; name: string; status: string; trial_ends_at: number | null; stripe_subscription_id: string | null; role: Access["role"] }>();
  if (!row) throw new HttpError(401, "Invalid token.");
  return {
    userId: row.user_id,
    workspace: { id: row.id, slug: row.slug, name: row.name, status: row.status, trialEndsAt: row.trial_ends_at, readOnly: isReadOnly(row) },
    role: row.role,
    hasFile: false,
  };
}

/** /.well-known/oauth-*, /oauth/register, /oauth/token and /api/oauth/authorize. Null for anything else. */
export async function handleOAuth(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const origin = url.origin;
  if (request.method === "OPTIONS" && /^\/(\.well-known\/oauth-|oauth\/(register|token)$)/.test(path)) return new Response(null, { status: 204, headers: CORS });

  const m = path.match(/^\/\.well-known\/oauth-protected-resource\/w\/([a-z0-9-]+)\/mcp$/);
  if (m) {
    return json({
      resource: `${origin}/w/${m[1]}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "Divs & Spans workspace",
    });
  }
  if (path === "/.well-known/oauth-authorization-server") {
    return json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: [],
    });
  }
  if (path === "/oauth/register" && request.method === "POST") return register(request, env, ctx);
  if (path === "/oauth/token" && request.method === "POST") return token(request, env);
  if (path === "/api/oauth/authorize") {
    try {
      if (crossSite(request, url)) throw new HttpError(403, "Cross-site request refused.");
      return request.method === "POST" ? await approve(request, env, ctx, url) : await describe(request, env, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      throw e;
    }
  }
  return null;
}

// ---------- registration (RFC 7591) ----------

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https anywhere, http only on this machine, or an app's own scheme (cursor://, vscode://). Never script or data. */
function validRedirect(u: unknown): u is string {
  if (typeof u !== "string" || u.length > 500) return false;
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"].includes(url.protocol);
}

/** Exact match, except a loopback address may use any port (RFC 8252 §7.3). */
function redirectAllowed(registered: string[], uri: string) {
  if (registered.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" || !LOOPBACK.has(u.hostname)) return false;
  return registered.some((r) => {
    const x = new URL(r);
    x.port = u.port;
    return x.href === u.href;
  });
}

async function register(request: Request, env: Env, ctx: ExecutionContext) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return oauthError("invalid_client_metadata", "Send the client metadata as JSON.");
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirect))
    return oauthError("invalid_redirect_uri", "redirect_uris must be 1 to 10 https URLs, loopback http URLs or app URLs.");
  const name = String(body.client_name ?? "").trim().slice(0, 80) || "An agent";
  const method = String(body.token_endpoint_auth_method ?? "none");
  const confidential = method === "client_secret_post" || method === "client_secret_basic";
  const id = newSecret();
  const secret = confidential ? newSecret() : null;
  const now = Date.now();
  await env.DB.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, secret_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, name, JSON.stringify(uris), secret && (await sha256(secret)), now)
    .run();
  ctx.waitUntil(track(env, { event: "account", name: "oauth-register", detail: name.slice(0, 32), country: countryOf(request) }));
  return json(
    {
      client_id: id,
      client_id_issued_at: Math.floor(now / 1000),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: confidential ? method : "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    201,
  );
}

// ---------- the approval page's API ----------

interface AuthRequest {
  client: { id: string; name: string };
  redirectUri: string;
  state: string | null;
  challenge: string;
  /** The workspace the agent asked for (from `resource`), or null to let the person pick. */
  slug: string | null;
}

/** Checks an authorization request. Errors here are shown on the page, never sent back to the agent's redirect_uri. */
async function readAuthRequest(env: Env, p: URLSearchParams, origin: string): Promise<AuthRequest> {
  const client = await env.DB.prepare("SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?")
    .bind(p.get("client_id") ?? "")
    .first<{ id: string; name: string; redirect_uris: string }>();
  if (!client) throw new HttpError(400, "This agent isn't registered here. Remove the connector and add it again.");
  const registered = JSON.parse(client.redirect_uris) as string[];
  const redirectUri = p.get("redirect_uri") ?? (registered.length === 1 ? registered[0] : "");
  if (!redirectAllowed(registered, redirectUri)) throw new HttpError(400, "The agent's return address doesn't match the one it registered.");
  if (p.get("response_type") !== "code") throw new HttpError(400, "The agent asked for an unsupported response_type. Only code is supported.");
  const challenge = p.get("code_challenge") ?? "";
  if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge))
    throw new HttpError(400, "The agent has to use PKCE (S256) to connect.");
  let slug: string | null = null;
  const resource = p.get("resource");
  if (resource) {
    let path = "";
    try {
      path = new URL(resource).pathname;
    } catch {}
    slug = path.match(/^\/w\/([a-z0-9-]+)\/mcp\/?$/)?.[1] ?? null;
    if (!slug) throw new HttpError(400, `That isn't a workspace's MCP address. Connect ${origin}/w/<workspace>/mcp.`);
  }
  return { client: { id: client.id, name: client.name }, redirectUri, state: p.get("state"), challenge, slug };
}

const hostOf = (uri: string) => {
  const u = new URL(uri);
  return u.host || u.protocol.replace(/:$/, "");
};

/** GET: who's asking, where they return to, and which workspaces the person can give them. */
async function describe(request: Request, env: Env, url: URL) {
  const user = await currentUser(request, env);
  if (!user) throw new HttpError(401, "Sign in first.");
  const req = await readAuthRequest(env, url.searchParams, url.origin);
  const { results } = await env.DB.prepare(
    "SELECT w.slug, w.name FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name COLLATE NOCASE",
  )
    .bind(user.id)
    .all<{ slug: string; name: string }>();
  return json({
    client: { name: req.client.name, returnsTo: hostOf(req.redirectUri) },
    user: { email: user.email, name: user.name },
    asked: req.slug,
    workspaces: req.slug ? results.filter((w) => w.slug === req.slug) : results,
  });
}

/** POST { query, workspace, deny? }: where to send the browser next, with a code or access_denied. */
async function approve(request: Request, env: Env, ctx: ExecutionContext, url: URL) {
  const user = await currentUser(request, env);
  if (!user) throw new HttpError(401, "Sign in first.");
  const body = (await request.json().catch(() => ({}))) as { query?: string; workspace?: string; deny?: boolean };
  const req = await readAuthRequest(env, new URLSearchParams(String(body.query ?? "")), url.origin);
  const back = new URL(req.redirectUri);
  if (req.state) back.searchParams.set("state", req.state);
  back.searchParams.set("iss", url.origin);
  if (body.deny) {
    back.searchParams.set("error", "access_denied");
    return json({ redirect: back.href });
  }
  const slug = req.slug ?? String(body.workspace ?? "");
  const ws = await env.DB.prepare("SELECT w.id FROM workspaces w JOIN members m ON m.workspace_id = w.id AND m.user_id = ? WHERE w.slug = ?")
    .bind(user.id, slug)
    .first<{ id: string }>();
  if (!ws) throw new HttpError(404, "Workspace not found.");
  const code = newSecret();
  await env.DB.prepare(
    "INSERT INTO oauth_codes (code_hash, client_id, user_id, workspace_id, redirect_uri, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(await sha256(code), req.client.id, user.id, ws.id, req.redirectUri, req.challenge, Date.now() + CODE_MS)
    .run();
  ctx.waitUntil(track(env, { event: "account", name: "oauth-approve", detail: req.client.name.slice(0, 32), country: countryOf(request) }));
  back.searchParams.set("code", code);
  return json({ redirect: back.href });
}

// ---------- tokens ----------

async function pkce(verifier: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function readForm(request: Request): Promise<URLSearchParams> {
  if ((request.headers.get("Content-Type") ?? "").includes("application/json")) {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    return new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)]));
  }
  return new URLSearchParams(await request.text());
}

async function token(request: Request, env: Env) {
  const form = await readForm(request);
  let clientId = form.get("client_id") ?? "";
  let secret = form.get("client_secret");
  const basic = request.headers.get("Authorization")?.match(/^Basic\s+(\S+)$/i)?.[1];
  if (basic) {
    try {
      const [id, s = ""] = atob(basic).split(":").map(decodeURIComponent);
      clientId = id;
      secret = s;
    } catch {
      return oauthError("invalid_client", "Couldn't read the Basic credentials.", 401);
    }
  }
  const client = await env.DB.prepare("SELECT id, secret_hash FROM oauth_clients WHERE id = ?").bind(clientId).first<{ id: string; secret_hash: string | null }>();
  if (!client || (client.secret_hash && (!secret || (await sha256(secret)) !== client.secret_hash)))
    return oauthError("invalid_client", "Unknown client, or the wrong secret.", 401);

  const now = Date.now();
  let grant: { user_id: string; workspace_id: string };
  const type = form.get("grant_type");
  if (type === "authorization_code") {
    // single use: deleting it is what spends it
    const code = await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash = ? RETURNING *")
      .bind(await sha256(form.get("code") ?? ""))
      .first<{ client_id: string; user_id: string; workspace_id: string; redirect_uri: string; challenge: string; expires_at: number }>();
    if (!code || code.expires_at < now || code.client_id !== client.id) return oauthError("invalid_grant", "The code is wrong, expired or already used.");
    if (form.has("redirect_uri") && form.get("redirect_uri") !== code.redirect_uri) return oauthError("invalid_grant", "redirect_uri doesn't match the authorization request.");
    if ((await pkce(form.get("code_verifier") ?? "")) !== code.challenge) return oauthError("invalid_grant", "The code_verifier doesn't match the code_challenge.");
    grant = code;
  } else if (type === "refresh_token") {
    // refresh tokens rotate: the old one is spent
    const old = await env.DB.prepare("DELETE FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh' RETURNING client_id, user_id, workspace_id, expires_at")
      .bind(await sha256(form.get("refresh_token") ?? ""))
      .first<{ client_id: string; user_id: string; workspace_id: string; expires_at: number }>();
    if (!old || old.expires_at < now || old.client_id !== client.id) return oauthError("invalid_grant", "The refresh token is wrong, expired or already used.");
    grant = old;
  } else {
    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  // leaving the workspace ends the agent's access too
  const member = await env.DB.prepare("SELECT 1 FROM members WHERE workspace_id = ? AND user_id = ?").bind(grant.workspace_id, grant.user_id).first();
  if (!member) return oauthError("invalid_grant", "You're no longer in that workspace.");

  const access = newSecret();
  const refresh = newSecret();
  const insert = "INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
  await env.DB.batch([
    env.DB.prepare(insert).bind(await sha256(access), "access", client.id, grant.user_id, grant.workspace_id, now, now + ACCESS_MS),
    env.DB.prepare(insert).bind(await sha256(refresh), "refresh", client.id, grant.user_id, grant.workspace_id, now, now + REFRESH_MS),
    env.DB.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").bind(now),
  ]);
  return json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh });
}
