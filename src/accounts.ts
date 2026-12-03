import type { Env } from "./index";
import { newSecret, newUserId, newWorkspaceId } from "./ids";
import { countryOf, track } from "./analytics";
import { billingInfo, isReadOnly, openPortal, startCheckout } from "./billing";

/**
 * Team workspaces: people sign in with an emailed link, belong to workspaces,
 * and join by invite link or by their email domain. Lives in D1 (env.DB).
 * Design files in a workspace stay in their Durable Objects; D1 lists them.
 */

const DAY = 86_400_000;
const SESSION_MS = 30 * DAY;
const LINK_MS = 15 * 60_000;
const TRIAL_MS = 14 * DAY;
const LINKS_PER_HOUR = 5;
export const SESSION_COOKIE = "ds_session";

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface User {
  id: string;
  email: string;
  name: string;
}

export interface Workspace {
  id: string;
  slug: string;
  name: string;
  joinDomain: string | null;
  status: string;
  trialEndsAt: number | null;
  billing: ReturnType<typeof billingInfo>;
}

export type Role = "owner" | "member";

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });

export async function sha256(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

const sessionCookie = (token: string, maxAge: number) =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}; Secure`;

export function normalizeEmail(input: unknown): string {
  const email = String(input ?? "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "That doesn't look like an email address.");
  return email;
}
const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);

/** Where to go after signing in: only paths on this site. */
const safeNext = (next: unknown) => {
  const s = String(next ?? "");
  return /^\/(?![/\\])[\x21-\x7e]{0,2000}$/.test(s) ? s : null;
};

/** Domains anyone can get an address at, so they can't be a workspace's join domain. */
const PUBLIC_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "gmx.net",
  "mail.com", "zoho.com", "yandex.com", "yandex.ru", "fastmail.com", "hey.com", "qq.com", "163.com", "126.com",
]);

const RESERVED_SLUGS = new Set(["api", "app", "account", "admin", "new", "settings", "signin", "signout", "join", "billing", "help", "www", "mcp", "team", "teams"]);

export function normalizeSlug(input: unknown): string {
  const slug = String(input ?? "").trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])$/.test(slug) || slug.includes("--"))
    throw new HttpError(400, "Use 2–32 lowercase letters, numbers and single dashes for the address.");
  if (RESERVED_SLUGS.has(slug)) throw new HttpError(409, "That address is taken.");
  return slug;
}

// ---------- sessions ----------

export async function currentUser(request: Request, env: Env): Promise<User | null> {
  const token = cookie(request, SESSION_COOKIE);
  if (!token || !/^[a-z0-9]{32}$/.test(token)) return null;
  return env.DB.prepare(
    "SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
  )
    .bind(await sha256(token), Date.now())
    .first<User>();
}

async function requireUser(request: Request, env: Env): Promise<User> {
  const user = await currentUser(request, env);
  if (!user) throw new HttpError(401, "Sign in first.");
  return user;
}

interface WorkspaceRow {
  id: string;
  slug: string;
  name: string;
  join_domain: string | null;
  invite_token: string | null;
  status: string;
  trial_ends_at: number | null;
  stripe_customer_id?: string | null;
  stripe_subscription_id?: string | null;
  period_end?: number | null;
  cancel_at?: number | null;
  role?: Role | null;
}

const toWorkspace = (r: WorkspaceRow): Workspace => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  joinDomain: r.join_domain,
  status: r.status,
  trialEndsAt: r.trial_ends_at,
  billing: billingInfo(r),
});

/** The workspace at /w/<slug> and the user's role in it (null when they aren't a member). */
export async function membership(env: Env, userId: string, slug: string): Promise<{ workspace: WorkspaceRow; role: Role | null } | null> {
  const row = await env.DB.prepare(
    "SELECT w.*, m.role FROM workspaces w LEFT JOIN members m ON m.workspace_id = w.id AND m.user_id = ? WHERE w.slug = ?",
  )
    .bind(userId, slug)
    .first<WorkspaceRow>();
  return row ? { workspace: row, role: row.role ?? null } : null;
}

async function requireMember(env: Env, user: User, slug: string, role?: "owner") {
  const m = await membership(env, user.id, slug);
  // a workspace you aren't in looks the same as one that doesn't exist
  if (!m?.role) throw new HttpError(404, "Workspace not found.");
  if (role === "owner" && m.role !== "owner") throw new HttpError(403, "Only the workspace's owners can do that.");
  return { workspace: m.workspace, role: m.role };
}

// ---------- workspace files ----------

export interface Access {
  userId: string;
  /** readOnly: the trial or subscription has ended, so nothing in the workspace can change (src/billing.ts). */
  workspace: { id: string; slug: string; name: string; status: string; trialEndsAt: number | null; readOnly: boolean };
  role: Role;
  /** Whether the file asked about is in this workspace (trashed ones count). */
  hasFile: boolean;
}

/**
 * The gate for everything under /w/<slug>: the signed-in member, their workspace
 * and, given a file id, whether that file is in it. One query when it passes.
 * Throws 401 when signed out and 404 when not a member, like a workspace that doesn't exist.
 */
export async function workspaceAccess(request: Request, env: Env, slug: string, fileId = ""): Promise<Access> {
  const token = cookie(request, SESSION_COOKIE);
  const row =
    token && /^[a-z0-9]{32}$/.test(token)
      ? await env.DB.prepare(
          `SELECT s.user_id, w.id, w.slug, w.name, w.status, w.trial_ends_at, w.stripe_subscription_id, m.role, f.id AS file_id
           FROM sessions s
           JOIN workspaces w ON w.slug = ?
           JOIN members m ON m.workspace_id = w.id AND m.user_id = s.user_id
           LEFT JOIN files f ON f.workspace_id = w.id AND f.id = ?
           WHERE s.token_hash = ? AND s.expires_at > ?`,
        )
          .bind(slug, fileId, await sha256(token), Date.now())
          .first<WorkspaceRow & { user_id: string; file_id: string | null }>()
      : null;
  if (!row) {
    if (!(await currentUser(request, env))) throw new HttpError(401, "Sign in first.");
    throw new HttpError(404, "Workspace not found.");
  }
  const workspace = { id: row.id, slug: row.slug, name: row.name, status: row.status, trialEndsAt: row.trial_ends_at, readOnly: isReadOnly(row) };
  return { userId: row.user_id, workspace, role: row.role!, hasFile: !!row.file_id };
}

/** Same-origin check for writes: the session cookie is SameSite=Lax, and cross-site writes are refused outright too. */
export function crossSite(request: Request, url: URL) {
  const origin = request.headers.get("Origin");
  return request.method !== "GET" && !!origin && origin !== url.origin;
}

/** The workspace's files, newest activity first, plus the trash (30 days, like the files themselves). */
export async function listFiles(env: Env, access: Access) {
  const { results } = await env.DB.prepare(
    `SELECT f.id, f.name, f.updated_at AS updatedAt, f.deleted_at AS deletedAt, u.name AS byName, u.email AS byEmail
     FROM files f LEFT JOIN users u ON u.id = f.created_by
     WHERE f.workspace_id = ? AND (f.deleted_at IS NULL OR f.deleted_at > ?)
     ORDER BY f.updated_at DESC LIMIT 500`,
  )
    .bind(access.workspace.id, Date.now() - 30 * DAY)
    .all<{ id: string; name: string; updatedAt: number; deletedAt: number | null; byName: string | null; byEmail: string | null }>();
  return results.map(({ byName, byEmail, ...f }) => ({ ...f, by: byName || byEmail || "" }));
}

export async function addFile(env: Env, access: Access, id: string, name: string) {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO files (id, workspace_id, name, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, access.workspace.id, name, access.userId, now, now)
    .run();
}

/** Whether a file is in the workspace (trashed ones count). */
export async function hasWorkspaceFile(env: Env, workspaceId: string, fileId: string) {
  return !!(await env.DB.prepare("SELECT 1 FROM files WHERE id = ? AND workspace_id = ?").bind(fileId, workspaceId).first());
}

/** Keeps the file list current after a change made through the workspace: a rename, the trash, or any other edit. */
export async function fileChanged(env: Env, access: Access, id: string, change: { name?: string; deleted?: boolean } = {}) {
  const now = Date.now();
  const sets = ["updated_at = ?"];
  const args: unknown[] = [now];
  if (change.name !== undefined) sets.push("name = ?"), args.push(change.name);
  if (change.deleted !== undefined) sets.push("deleted_at = ?"), args.push(change.deleted ? now : null);
  await env.DB.prepare(`UPDATE files SET ${sets.join(", ")} WHERE id = ? AND workspace_id = ?`)
    .bind(...args, id, access.workspace.id)
    .run();
}

// ---------- sign-in ----------

async function startSignIn(request: Request, env: Env, url: URL, body: any) {
  const email = normalizeEmail(body.email);
  const now = Date.now();
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM sign_in_links WHERE email = ? AND created_at > ?")
    .bind(email, now - 3_600_000)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= LINKS_PER_HOUR) throw new HttpError(429, "Too many sign-in emails for that address. Try again in an hour.");

  const token = newSecret();
  await env.DB.prepare("INSERT INTO sign_in_links (token_hash, email, next, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256(token), email, safeNext(body.next), now, now + LINK_MS)
    .run();
  const link = `${url.origin}/signin?token=${token}`;

  // npm run dev sets DEV: no mail goes out, the page shows the link instead (a path: wrangler dev sees the production host)
  if (env.DEV) return json({ sent: true, devLink: `/signin?token=${token}` });
  try {
    await env.EMAIL.send({
      from: { name: "Divs & Spans", email: env.EMAIL_FROM ?? "signin@divsandspans.com" },
      to: email,
      subject: "Sign in to Divs & Spans",
      text: `Sign in to Divs & Spans:\n\n${link}\n\nThe link works once, for 15 minutes. If you didn't ask for it, ignore this email.`,
      html: `<p>Sign in to Divs &amp; Spans:</p><p><a href="${link}">Sign in</a></p><p style="color:#76767a">The link works once, for 15 minutes. If you didn't ask for it, ignore this email.</p>`,
    });
  } catch (e) {
    console.error("sign-in email failed", e);
    throw new HttpError(502, "Couldn't send the sign-in email. Try again in a minute.");
  }
  return json({ sent: true });
}

async function finishSignIn(request: Request, env: Env, ctx: ExecutionContext, body: any) {
  const token = String(body.token ?? "");
  const expired = new HttpError(400, "This sign-in link has expired or was already used. Ask for a new one.");
  if (!/^[a-z0-9]{32}$/.test(token)) throw expired;
  const hash = await sha256(token);
  const now = Date.now();
  // single use: only the request that flips used_at gets a session
  const link = await env.DB.prepare(
    "UPDATE sign_in_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email, next",
  )
    .bind(now, hash, now)
    .first<{ email: string; next: string | null }>();
  if (!link) throw expired;

  let user = await env.DB.prepare("SELECT id, email, name FROM users WHERE email = ?").bind(link.email).first<User>();
  if (!user) {
    user = { id: newUserId(), email: link.email, name: "" };
    await env.DB.prepare("INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)").bind(user.id, user.email, "", now).run();
    ctx.waitUntil(track(env, { event: "account", name: "signup", country: countryOf(request) }));
  }
  const session = newSecret();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(session), user.id, now, now + SESSION_MS)
    .run();
  ctx.waitUntil(track(env, { event: "account", name: "signin", country: countryOf(request) }));
  return json({ next: link.next ?? "/account" }, 200, { "Set-Cookie": sessionCookie(session, SESSION_MS / 1000) });
}

async function signOut(request: Request, env: Env) {
  const token = cookie(request, SESSION_COOKIE);
  if (token && /^[a-z0-9]{32}$/.test(token)) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
  return json({ signedOut: true }, 200, { "Set-Cookie": sessionCookie("", 0) });
}

// ---------- you ----------

async function me(env: Env, user: User) {
  const { results: workspaces } = await env.DB.prepare(
    "SELECT w.*, m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name COLLATE NOCASE",
  )
    .bind(user.id)
    .all<WorkspaceRow>();
  const { results: joinable } = await env.DB.prepare(
    "SELECT w.* FROM workspaces w WHERE w.join_domain = ? AND NOT EXISTS (SELECT 1 FROM members m WHERE m.workspace_id = w.id AND m.user_id = ?) ORDER BY w.name COLLATE NOCASE",
  )
    .bind(domainOf(user.email), user.id)
    .all<WorkspaceRow>();
  return {
    user,
    workspaces: workspaces.map((w) => ({ ...toWorkspace(w), role: w.role })),
    joinable: joinable.map((w) => ({ slug: w.slug, name: w.name })),
  };
}

// ---------- workspaces ----------

async function createWorkspace(request: Request, env: Env, ctx: ExecutionContext, user: User, body: any) {
  const name = String(body.name ?? "").trim().slice(0, 80);
  if (!name) throw new HttpError(400, "Give the workspace a name.");
  const slug = normalizeSlug(body.slug);
  const id = newWorkspaceId();
  const now = Date.now();
  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO workspaces (id, slug, name, invite_token, status, trial_ends_at, created_by, created_at) VALUES (?, ?, ?, ?, 'trialing', ?, ?, ?)",
      ).bind(id, slug, name, newSecret(), now + TRIAL_MS, user.id, now),
      env.DB.prepare("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").bind(id, user.id, now),
    ]);
  } catch (e) {
    if (/UNIQUE/i.test(String(e))) throw new HttpError(409, "That address is taken.");
    throw e;
  }
  ctx.waitUntil(track(env, { event: "account", name: "workspace-create", country: countryOf(request) }));
  return json({ slug }, 201);
}

async function workspaceDetail(env: Env, user: User, slug: string) {
  const { workspace, role } = await requireMember(env, user, slug);
  const { results: members } = await env.DB.prepare(
    "SELECT u.id, u.email, u.name, m.role, m.created_at AS joinedAt FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY m.role = 'owner' DESC, m.created_at",
  )
    .bind(workspace.id)
    .all();
  return json({
    workspace: toWorkspace(workspace),
    role,
    you: user.id,
    members,
    // a path: the page adds its own origin (wrangler dev sees the production host here)
    invitePath: workspace.invite_token ? `/join/${workspace.invite_token}` : null,
    // the domain an owner could turn on: their own, unless anyone can get an address there
    ownDomain: PUBLIC_DOMAINS.has(domainOf(user.email)) ? null : domainOf(user.email),
  });
}

async function updateWorkspace(env: Env, user: User, slug: string, body: any) {
  const { workspace } = await requireMember(env, user, slug, "owner");
  if (body.name !== undefined) {
    const name = String(body.name).trim().slice(0, 80);
    if (!name) throw new HttpError(400, "Give the workspace a name.");
    await env.DB.prepare("UPDATE workspaces SET name = ? WHERE id = ?").bind(name, workspace.id).run();
  }
  if (body.joinDomain !== undefined) {
    let domain: string | null = null;
    if (body.joinDomain) {
      domain = String(body.joinDomain).trim().toLowerCase().replace(/^@/, "");
      // you can only open the workspace to the domain you yourself sign in with
      if (domain !== domainOf(user.email)) throw new HttpError(400, `You can only let in people from your own email domain (${domainOf(user.email)}).`);
      if (PUBLIC_DOMAINS.has(domain)) throw new HttpError(400, `Anyone can get an @${domain} address, so it can't be a join domain.`);
    }
    await env.DB.prepare("UPDATE workspaces SET join_domain = ? WHERE id = ?").bind(domain, workspace.id).run();
  }
  return workspaceDetail(env, user, slug);
}

async function setInvite(env: Env, user: User, slug: string, on: boolean) {
  const { workspace } = await requireMember(env, user, slug, "owner");
  await env.DB.prepare("UPDATE workspaces SET invite_token = ? WHERE id = ?").bind(on ? newSecret() : null, workspace.id).run();
  return workspaceDetail(env, user, slug);
}

async function countOwners(env: Env, workspaceId: string) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM members WHERE workspace_id = ? AND role = 'owner'").bind(workspaceId).first<{ n: number }>();
  return row?.n ?? 0;
}

async function memberRow(env: Env, workspaceId: string, userId: string) {
  const row = await env.DB.prepare("SELECT role FROM members WHERE workspace_id = ? AND user_id = ?").bind(workspaceId, userId).first<{ role: Role }>();
  if (!row) throw new HttpError(404, "That person isn't in this workspace.");
  return row;
}

async function removeMember(request: Request, env: Env, ctx: ExecutionContext, user: User, slug: string, userId: string) {
  const self = userId === user.id;
  const { workspace } = await requireMember(env, user, slug, self ? undefined : "owner");
  const target = await memberRow(env, workspace.id, userId);
  if (target.role === "owner" && (await countOwners(env, workspace.id)) === 1)
    throw new HttpError(400, self ? "You're the only owner. Make someone else an owner before you leave." : "A workspace needs an owner.");
  await env.DB.prepare("DELETE FROM members WHERE workspace_id = ? AND user_id = ?").bind(workspace.id, userId).run();
  ctx.waitUntil(track(env, { event: "account", name: self ? "leave" : "remove", country: countryOf(request) }));
  return json({ removed: true });
}

async function setRole(env: Env, user: User, slug: string, userId: string, body: any) {
  const { workspace } = await requireMember(env, user, slug, "owner");
  const role: Role = body.role === "owner" ? "owner" : "member";
  const target = await memberRow(env, workspace.id, userId);
  if (target.role === "owner" && role === "member" && (await countOwners(env, workspace.id)) === 1) throw new HttpError(400, "A workspace needs an owner.");
  await env.DB.prepare("UPDATE members SET role = ? WHERE workspace_id = ? AND user_id = ?").bind(role, workspace.id, userId).run();
  return workspaceDetail(env, user, slug);
}

async function addMember(request: Request, env: Env, ctx: ExecutionContext, workspaceId: string, userId: string, how: string) {
  const res = await env.DB.prepare("INSERT OR IGNORE INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)")
    .bind(workspaceId, userId, Date.now())
    .run();
  if (res.meta.changes) ctx.waitUntil(track(env, { event: "account", name: "join", detail: how, country: countryOf(request) }));
}

async function inviteWorkspace(env: Env, token: string) {
  if (!/^[a-z0-9]{32}$/.test(token)) throw new HttpError(404, "This invite link was turned off or replaced. Ask for a new one.");
  const row = await env.DB.prepare("SELECT * FROM workspaces WHERE invite_token = ?").bind(token).first<WorkspaceRow>();
  if (!row) throw new HttpError(404, "This invite link was turned off or replaced. Ask for a new one.");
  return row;
}

// ---------- routes ----------

/** /api/auth/*, /api/me, /api/workspaces/*, /api/join/*. Returns null for anything else. */
export async function handleAccounts(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (!/^\/api\/(auth\/|me$|workspaces(\/|$)|join\/)/.test(path)) return null;
  const method = request.method;
  try {
    if (crossSite(request, url)) throw new HttpError(403, "Cross-site request refused.");
    const body: any = method === "GET" || method === "DELETE" ? {} : await request.json().catch(() => ({}));

    if (path === "/api/auth/start" && method === "POST") return await startSignIn(request, env, url, body);
    if (path === "/api/auth/finish" && method === "POST") return await finishSignIn(request, env, ctx, body);
    if (path === "/api/auth/signout" && method === "POST") return await signOut(request, env);

    let m = path.match(/^\/api\/join\/([a-z0-9]+)$/);
    if (m) {
      const workspace = await inviteWorkspace(env, m[1]);
      const user = await currentUser(request, env);
      if (method === "GET") {
        const member = user ? !!(await membership(env, user.id, workspace.slug))?.role : false;
        return json({ workspace: { name: workspace.name, slug: workspace.slug }, signedIn: !!user, member });
      }
      if (method === "POST") {
        if (!user) throw new HttpError(401, "Sign in first.");
        await addMember(request, env, ctx, workspace.id, user.id, "invite");
        return json({ slug: workspace.slug });
      }
    }

    const user = await requireUser(request, env);

    if (path === "/api/me") {
      if (method === "PATCH" && body.name !== undefined) {
        await env.DB.prepare("UPDATE users SET name = ? WHERE id = ?").bind(String(body.name).trim().slice(0, 80), user.id).run();
        user.name = String(body.name).trim().slice(0, 80);
      }
      return json(await me(env, user));
    }

    if (path === "/api/workspaces" && method === "POST") return await createWorkspace(request, env, ctx, user, body);

    m = path.match(/^\/api\/workspaces\/([a-z0-9-]+)\/billing\/(checkout|portal)$/);
    if (m && method === "POST") {
      const { workspace } = await requireMember(env, user, m[1], "owner");
      if (m[2] === "checkout") return json(await startCheckout(request, env, ctx, url, user.email, workspace));
      return json(await openPortal(env, url, workspace));
    }

    m = path.match(/^\/api\/workspaces\/([a-z0-9-]+)(?:\/(invite|join|members\/([a-z0-9]+)))?$/);
    if (m) {
      const [, slug, sub, memberId] = m;
      if (!sub && method === "GET") return await workspaceDetail(env, user, slug);
      if (!sub && method === "PATCH") return await updateWorkspace(env, user, slug, body);
      if (sub === "invite" && (method === "POST" || method === "DELETE")) return await setInvite(env, user, slug, method === "POST");
      if (sub === "join" && method === "POST") {
        const found = await membership(env, user.id, slug);
        if (!found || !found.workspace.join_domain || found.workspace.join_domain !== domainOf(user.email))
          throw new HttpError(404, "Workspace not found.");
        await addMember(request, env, ctx, found.workspace.id, user.id, "domain");
        return json({ slug });
      }
      if (memberId && method === "DELETE") return await removeMember(request, env, ctx, user, slug, memberId);
      if (memberId && method === "PATCH") return await setRole(env, user, slug, memberId, body);
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Something went wrong." }, 500);
  }
}
