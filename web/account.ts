import { $, copy, escapeHtml as h, toast } from "./shared";

/** One page for the team side: /signin, /account, /w/<slug> (its files), /w/<slug>/settings, /join/<token> and /oauth/authorize. */

interface Workspace {
  slug: string;
  name: string;
  joinDomain: string | null;
  status: string;
  trialEndsAt: number | null;
  /** On /w/<slug>/api/files: the trial or subscription has ended. */
  readOnly?: boolean;
  billing?: Billing;
  role?: "owner" | "member";
}
interface Billing {
  state: "trial" | "active" | "past_due" | "canceling" | "ended";
  readOnly: boolean;
  subscribed: boolean;
  hasCustomer: boolean;
  trialEndsAt: number | null;
  periodEnd: number | null;
  cancelAt: number | null;
  price: string;
}
interface Me {
  user: { id: string; email: string; name: string };
  workspaces: Workspace[];
  joinable: { slug: string; name: string }[];
}
interface FileRow {
  id: string;
  name: string;
  updatedAt: number;
  deletedAt: number | null;
  by: string;
}
interface Files {
  workspace: Workspace;
  role: "owner" | "member";
  files: FileRow[];
}
interface Member {
  id: string;
  email: string;
  name: string;
  role: "owner" | "member";
}
interface Detail {
  workspace: Workspace;
  role: "owner" | "member";
  you: string;
  members: Member[];
  invitePath: string | null;
  ownDomain: string | null;
}

class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? "Something went wrong.");
  return data as T;
}

const view = $("#view");
const head = `<h1><a href="/" class="plain">Divs &amp; Spans <span>&lt;/&gt;</span></a></h1>`;
const render = (html: string) => {
  view.innerHTML = head + html;
};
const signInFirst = () => location.replace(`/signin?next=${encodeURIComponent(location.pathname + location.search)}`);

/** Run a click/submit handler, showing its error instead of failing silently. */
const guard =
  <E extends Event>(fn: (e: E) => Promise<unknown>) =>
  async (e: E) => {
    const btn = (e.target as Element).closest?.("button") ?? (e.target as HTMLFormElement).querySelector?.("button[type=submit]");
    if (btn) btn.disabled = true;
    try {
      await fn(e);
    } catch (err) {
      toast(h(err instanceof Error ? err.message : String(err)), 4000);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

const slugify = (s: string) =>
  s.normalize("NFKD").toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/[\s-]+/g, "-").replace(/^-|-$/g, "").slice(0, 32);

const daysLeft = (t: number) => {
  const days = Math.max(0, Math.ceil((t - Date.now()) / 86_400_000));
  return `${days} day${days === 1 ? "" : "s"}`;
};
const longDay = (t: number) => new Date(t).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });

function trialLine(w: Workspace) {
  if (w.readOnly) return "";
  if (w.status !== "trialing" || !w.trialEndsAt) return "";
  return `<p class="acct-note">Free trial: ${daysLeft(w.trialEndsAt)} left. Then $99/month for the whole team.</p>`;
}

/** The read-only notice on the files page. */
function readOnlyLine(w: Workspace, role: "owner" | "member") {
  if (!w.readOnly) return "";
  const fix = role === "owner" ? `<a href="/w/${h(w.slug)}/settings#billing">Subscribe</a> to make changes again.` : "Ask an owner to subscribe to make changes again.";
  return `<p class="acct-banner"><strong>Read-only.</strong> The trial or subscription has ended, so files can be opened and exported but not changed, by people or agents. ${fix}</p>`;
}

/** Settings' Billing section: where the workspace stands, and the owner's button. */
function billingSection(b: Billing, owner: boolean) {
  const lines: Record<Billing["state"], string> = {
    trial: b.subscribed
      ? `Subscribed. The first ${b.price} charge is on ${longDay(b.trialEndsAt ?? b.periodEnd ?? Date.now())}, when the trial ends.`
      : `Free trial: ${daysLeft(b.trialEndsAt ?? Date.now())} left. Then ${b.price} for the whole team, or the workspace turns read-only.`,
    active: `Subscribed: ${b.price} for the whole team.${b.periodEnd ? ` Renews ${longDay(b.periodEnd)}.` : ""}`,
    canceling: `Cancelled. Everything works until ${longDay(b.cancelAt ?? b.periodEnd ?? Date.now())}, then the workspace turns read-only.`,
    past_due: "The last payment failed. Stripe will retry it; update the card so the workspace doesn't turn read-only.",
    ended: "Read-only: the trial or subscription has ended. Files can still be opened and exported, but not changed.",
  };
  const subscribe = !b.subscribed && `<button class="btn primary" id="subscribe">Subscribe · ${h(b.price)}</button>`;
  const manage = b.hasCustomer && `<button class="btn" id="manageBilling">${b.state === "ended" ? "Invoices" : "Manage billing"}</button>`;
  const buttons = owner ? [subscribe, manage].filter(Boolean).join(" ") : "";
  return `<h3 id="billing">Billing</h3>
    <p class="${b.readOnly || b.state === "past_due" ? "acct-banner" : "acct-text"}">${lines[b.state]}</p>
    ${buttons ? `<div class="acct-buttons">${buttons}</div>` : owner ? "" : `<p class="acct-note">Owners manage billing.</p>`}`;
}

// ---------- /signin ----------

function signIn() {
  const params = new URLSearchParams(location.search);
  const token = params.get("token");
  if (token) {
    // a button, not an automatic sign-in: mail scanners open links, and the link only works once
    render(`<p>Finish signing in on this browser.</p><button class="btn primary big" id="finish">Sign in</button>`);
    $("#finish").addEventListener(
      "click",
      guard(async () => {
        const { next } = await api<{ next: string }>("/api/auth/finish", "POST", { token });
        location.replace(next);
      }),
    );
    return;
  }
  const next = params.get("next") ?? "/account";
  render(`
    <p>Sign in to your team workspace. We'll email you a link, no password.</p>
    <form id="signinForm">
      <input name="email" type="email" placeholder="you@company.com" aria-label="Email" autocomplete="email" required autofocus>
      <button class="btn primary" type="submit">Email me a link</button>
    </form>
    <p class="acct-note">Design files on the free canvas don't need an account. Workspaces keep a team's files private.</p>`);
  $("#signinForm").addEventListener(
    "submit",
    guard(async (e: SubmitEvent) => {
      e.preventDefault();
      const email = String(new FormData(e.target as HTMLFormElement).get("email")).trim();
      const res = await api<{ devLink?: string }>("/api/auth/start", "POST", { email, next });
      render(`
        <p>Check <strong>${h(email)}</strong> for a sign-in link. It works once, for 15 minutes.</p>
        ${res.devLink ? `<p class="acct-note">Local dev, no email sent: <a href="${h(res.devLink)}">open the sign-in link</a></p>` : ""}
        <p class="acct-note"><a href="${h(location.pathname + location.search)}">Use a different email</a></p>`);
    }),
  );
}

// ---------- /account ----------

async function account() {
  let me: Me;
  try {
    me = await api<Me>("/api/me");
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return signInFirst();
    throw e;
  }
  render(`
    <div class="acct-row acct-you">
      <div><strong>${h(me.user.name || me.user.email)}</strong>${me.user.name ? `<br><span class="muted">${h(me.user.email)}</span>` : ""}</div>
      <button class="btn" id="signOut">Sign out</button>
    </div>
    ${me.user.name ? "" : `<form id="nameForm"><input name="name" placeholder="Your name, shown to your team" aria-label="Your name" autocomplete="name" maxlength="80"><button class="btn" type="submit">Save</button></form>`}
    <h3>Workspaces</h3>
    <ul class="recent">${
      me.workspaces
        .map((w) => `<li><a href="/w/${w.slug}"><span>${h(w.name)}</span><time>${w.billing?.readOnly ? "Read-only · " : ""}${w.role === "owner" ? "Owner" : "Member"}</time></a></li>`)
        .join("") || `<li class="muted acct-empty">None yet.</li>`
    }</ul>
    ${
      me.joinable.length
        ? `<h3>Your team is here</h3><ul class="acct-list">${me.joinable
            .map((w) => `<li class="acct-row"><span>${h(w.name)}</span><button class="btn primary" data-join="${w.slug}">Join</button></li>`)
            .join("")}</ul>`
        : ""
    }
    <h3>New workspace</h3>
    <form id="createForm" class="acct-create">
      <input name="name" placeholder="Team name" aria-label="Workspace name" maxlength="80" required autocomplete="organization">
      <label class="acct-slug"><span>${h(location.host)}/w/</span><input name="slug" aria-label="Workspace address" maxlength="32" required pattern="[a-z0-9][a-z0-9\\-]*[a-z0-9]" placeholder="team"></label>
      <button class="btn primary" type="submit">Create workspace</button>
      <p class="acct-note">14 days free, then $99/month. Unlimited people and agents.</p>
    </form>`);

  $("#signOut").addEventListener(
    "click",
    guard(async () => {
      await api("/api/auth/signout", "POST", {});
      location.replace("/");
    }),
  );
  $("#nameForm")?.addEventListener(
    "submit",
    guard(async (e: SubmitEvent) => {
      e.preventDefault();
      await api("/api/me", "PATCH", { name: new FormData(e.target as HTMLFormElement).get("name") });
      await account();
    }),
  );
  view.querySelectorAll<HTMLButtonElement>("[data-join]").forEach((b) =>
    b.addEventListener(
      "click",
      guard(async () => {
        const { slug } = await api<{ slug: string }>(`/api/workspaces/${b.dataset.join}/join`, "POST", {});
        location.href = `/w/${slug}`;
      }),
    ),
  );
  const form = $<HTMLFormElement>("#createForm");
  const name = form.elements.namedItem("name") as HTMLInputElement;
  const slug = form.elements.namedItem("slug") as HTMLInputElement;
  // the address follows the name until someone edits it
  name.addEventListener("input", () => {
    if (!slug.dataset.edited) slug.value = slugify(name.value);
  });
  slug.addEventListener("input", () => (slug.dataset.edited = "1"));
  form.addEventListener(
    "submit",
    guard(async (e: SubmitEvent) => {
      e.preventDefault();
      const res = await api<{ slug: string }>("/api/workspaces", "POST", { name: name.value, slug: slug.value });
      location.href = `/w/${res.slug}`;
    }),
  );
}

// ---------- /w/<slug> ----------

const notInWorkspace = () =>
  render(`<p>This workspace doesn't exist, or you aren't in it. Ask a member for an invite link.</p><p class="acct-note"><a href="/account">Your workspaces</a></p>`);

const day = (t: number) => new Date(t).toLocaleDateString();

async function files(slug: string) {
  let d: Files;
  try {
    d = await api<Files>(`/w/${slug}/api/files`);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return signInFirst();
    if (e instanceof ApiError && e.status === 404) return notInWorkspace();
    throw e;
  }
  const w = d.workspace;
  const live = d.files.filter((f) => !f.deletedAt);
  const trashed = d.files.filter((f) => f.deletedAt);
  const row = (f: FileRow, when: string) =>
    `<li><a href="/w/${h(slug)}/f/${f.id}"${f.by ? ` title="Made by ${h(f.by)}"` : ""}><span>${h(f.name)}</span><time>${when}</time></a></li>`;
  document.title = `${w.name} · Divs & Spans`;
  render(`
    <p class="acct-crumb"><a href="/account">Your workspaces</a> · <a href="/w/${h(slug)}/settings">Settings</a></p>
    <h2 class="acct-title">${h(w.name)}</h2>
    <p class="muted">Private to the workspace's members.</p>
    ${trialLine(w)}${readOnlyLine(w, d.role)}
    ${
      w.readOnly
        ? ""
        : `<form id="newFile">
      <input name="name" placeholder="New file name" aria-label="File name" maxlength="120" autocomplete="off">
      <button class="btn primary" type="submit">New file</button>
    </form>`
    }
    <h3>Connect your agent</h3>
    <div class="field"><input id="mcpUrl" readonly value="${h(`${location.origin}/w/${slug}/mcp`)}" aria-label="Workspace MCP address"><button class="btn" id="copyMcp">Copy</button></div>
    <p class="acct-note">Add it as a remote MCP server (Claude, Cursor, Codex). It asks you to sign in once, then works on this workspace's files as you.</p>
    <h3>Files${live.length ? ` · ${live.length}` : ""}</h3>
    <ul class="recent">${live.map((f) => row(f, day(f.updatedAt))).join("") || `<li class="muted acct-empty">No files yet. Make one, then give its link to your agent.</li>`}</ul>
    ${trashed.length ? `<h3>Deleted</h3><ul class="recent">${trashed.map((f) => row(f, `Deleted ${day(f.deletedAt!)}`)).join("")}</ul><p class="acct-note">Open one to restore it. They're erased 30 days after deletion.</p>` : ""}`);

  $("#copyMcp").addEventListener("click", () => copy(`${location.origin}/w/${slug}/mcp`, "MCP address copied"));
  $("#newFile")?.addEventListener(
    "submit",
    guard(async (e: SubmitEvent) => {
      e.preventDefault();
      const name = String(new FormData(e.target as HTMLFormElement).get("name")).trim() || "Untitled";
      const file = await api<{ path: string }>(`/w/${slug}/api/files`, "POST", { name });
      location.href = file.path;
    }),
  );
}

// ---------- /w/<slug>/settings ----------

async function settings(slug: string) {
  let d: Detail;
  try {
    d = await api<Detail>(`/api/workspaces/${slug}`);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return signInFirst();
    if (e instanceof ApiError && e.status === 404) return notInWorkspace();
    throw e;
  }
  showSettings(slug, d);
  if (new URLSearchParams(location.search).get("billing") === "done") {
    history.replaceState(null, "", location.pathname);
    // Stripe's webhook usually lands within seconds; look again once it has
    if (!d.workspace.billing?.subscribed) setTimeout(() => settings(slug), 3000);
    toast("Thanks! The subscription is set up.", 4000);
  }
}

function showSettings(slug: string, d: Detail) {
  const owner = d.role === "owner";
  const w = d.workspace;
  const inviteLink = d.invitePath && location.origin + d.invitePath;
  document.title = `${w.name} · Divs & Spans`;
  render(`
    <p class="acct-crumb"><a href="/account">Your workspaces</a> · <a href="/w/${h(w.slug)}">Files</a></p>
    ${
      owner
        ? `<form id="renameForm" class="acct-title"><input name="name" value="${h(w.name)}" aria-label="Workspace name" maxlength="80" required><button class="btn" type="submit">Rename</button></form>`
        : `<h2 class="acct-title">${h(w.name)}</h2>`
    }
    <p class="muted">${h(location.host)}/w/${h(w.slug)}</p>
    ${w.billing ? billingSection(w.billing, owner) : ""}
    <h3>Invite link</h3>
    ${
      inviteLink
        ? `<div class="field"><input id="inviteLink" readonly value="${h(inviteLink)}" aria-label="Invite link"><button class="btn" id="copyInvite">Copy</button></div>
           <p class="acct-note">Anyone with this link can join after signing in.${owner ? ` <button class="link" id="rotateInvite">Make a new link</button> · <button class="link" id="offInvite">Turn off</button>` : ""}</p>`
        : `<p class="acct-note">Invite link is off.${owner ? ` <button class="link" id="rotateInvite">Turn on</button>` : " Ask an owner to turn it on."}</p>`
    }
    ${
      owner && (d.ownDomain || w.joinDomain)
        ? `<label class="acct-check"><input type="checkbox" id="domainJoin" ${w.joinDomain ? "checked" : ""}> Anyone with an @${h(w.joinDomain ?? d.ownDomain!)} email can join</label>`
        : w.joinDomain
          ? `<p class="acct-note">Anyone with an @${h(w.joinDomain)} email can join.</p>`
          : ""
    }
    <h3>People · ${d.members.length}</h3>
    <ul class="acct-list">${d.members
      .map((m) => {
        const you = m.id === d.you;
        const actions = you
          ? `<button class="link" data-leave="${m.id}">Leave</button>`
          : owner
            ? `<button class="link" data-role="${m.id}" data-to="${m.role === "owner" ? "member" : "owner"}">${m.role === "owner" ? "Make member" : "Make owner"}</button> <button class="link danger" data-remove="${m.id}">Remove</button>`
            : "";
        return `<li class="acct-row"><div><strong>${h(m.name || m.email)}</strong>${you ? ` <span class="muted">(you)</span>` : ""}${m.name ? `<br><span class="muted">${h(m.email)}</span>` : ""}</div><div class="acct-actions"><span class="muted">${m.role === "owner" ? "Owner" : "Member"}</span>${actions}</div></li>`;
      })
      .join("")}</ul>
    <p class="acct-note">Every person and agent is included.</p>`);

  const reload = (next: Detail) => showSettings(slug, next);
  // both go to Stripe and come back here
  const toStripe = (kind: "checkout" | "portal") =>
    guard(async () => {
      const { url } = await api<{ url: string }>(`/api/workspaces/${slug}/billing/${kind}`, "POST", {});
      location.href = url;
    });
  $("#subscribe")?.addEventListener("click", toStripe("checkout"));
  $("#manageBilling")?.addEventListener("click", toStripe("portal"));
  $("#renameForm")?.addEventListener(
    "submit",
    guard(async (e: SubmitEvent) => {
      e.preventDefault();
      reload(await api<Detail>(`/api/workspaces/${slug}`, "PATCH", { name: new FormData(e.target as HTMLFormElement).get("name") }));
      toast("Renamed");
    }),
  );
  $("#copyInvite")?.addEventListener("click", () => copy(inviteLink!, "Invite link copied"));
  $("#rotateInvite")?.addEventListener(
    "click",
    guard(async () => {
      reload(await api<Detail>(`/api/workspaces/${slug}/invite`, "POST", {}));
      toast(inviteLink ? "New invite link. The old one no longer works." : "Invite link is on");
    }),
  );
  $("#offInvite")?.addEventListener(
    "click",
    guard(async () => {
      reload(await api<Detail>(`/api/workspaces/${slug}/invite`, "DELETE"));
      toast("Invite link turned off");
    }),
  );
  $<HTMLInputElement>("#domainJoin")?.addEventListener(
    "change",
    guard(async (e: Event) => {
      const on = (e.target as HTMLInputElement).checked;
      reload(await api<Detail>(`/api/workspaces/${slug}`, "PATCH", { joinDomain: on ? d.ownDomain : null }));
    }),
  );
  view.querySelectorAll<HTMLButtonElement>("[data-role]").forEach((b) =>
    b.addEventListener(
      "click",
      guard(async () => reload(await api<Detail>(`/api/workspaces/${slug}/members/${b.dataset.role}`, "PATCH", { role: b.dataset.to }))),
    ),
  );
  view.querySelectorAll<HTMLButtonElement>("[data-remove]").forEach((b) =>
    b.addEventListener(
      "click",
      guard(async () => {
        // two clicks: the first arms it
        if (!b.dataset.confirm) {
          b.dataset.confirm = "1";
          b.textContent = "Remove?";
          return;
        }
        await api(`/api/workspaces/${slug}/members/${b.dataset.remove}`, "DELETE");
        await settings(slug);
      }),
    ),
  );
  view.querySelectorAll<HTMLButtonElement>("[data-leave]").forEach((b) =>
    b.addEventListener(
      "click",
      guard(async () => {
        if (!b.dataset.confirm) {
          b.dataset.confirm = "1";
          b.textContent = "Leave?";
          return;
        }
        await api(`/api/workspaces/${slug}/members/${b.dataset.leave}`, "DELETE");
        location.href = "/account";
      }),
    ),
  );
}

// ---------- /join/<token> ----------

async function join(token: string) {
  let info: { workspace: { name: string; slug: string }; signedIn: boolean; member: boolean };
  try {
    info = await api(`/api/join/${token}`);
  } catch (e) {
    render(`<p>${h(e instanceof Error ? e.message : String(e))}</p>`);
    return;
  }
  const { workspace } = info;
  document.title = `Join ${workspace.name} · Divs & Spans`;
  if (info.member) {
    render(`<p>You're already in <strong>${h(workspace.name)}</strong>.</p><a class="btn primary big" href="/w/${workspace.slug}">Open workspace</a>`);
    return;
  }
  if (!info.signedIn) {
    render(`<p>You're invited to <strong>${h(workspace.name)}</strong> on Divs &amp; Spans.</p><a class="btn primary big" href="/signin?next=${encodeURIComponent(location.pathname)}">Sign in to join</a>`);
    return;
  }
  render(`<p>You're invited to <strong>${h(workspace.name)}</strong> on Divs &amp; Spans.</p><button class="btn primary big" id="join">Join ${h(workspace.name)}</button>`);
  $("#join").addEventListener(
    "click",
    guard(async () => {
      const { slug } = await api<{ slug: string }>(`/api/join/${token}`, "POST", {});
      location.href = `/w/${slug}`;
    }),
  );
}

// ---------- /oauth/authorize ----------

interface Consent {
  client: { name: string; returnsTo: string };
  user: { email: string; name: string };
  asked: string | null;
  workspaces: { slug: string; name: string }[];
}

/** An agent asks to work in a workspace as you. The worker hands this page the agent's request unchanged. */
async function authorize() {
  const query = location.search;
  let d: Consent;
  try {
    d = await api<Consent>(`/api/oauth/authorize${query}`);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return signInFirst();
    throw e;
  }
  document.title = `Connect ${d.client.name} · Divs & Spans`;
  const go = async (body: { workspace?: string; deny?: boolean }) => {
    const { redirect } = await api<{ redirect: string }>("/api/oauth/authorize", "POST", { query, ...body });
    render(`<p>${body.deny ? "Cancelled." : `Connected. Back to ${h(d.client.name)}…`}</p>`);
    location.href = redirect;
  };
  if (!d.workspaces.length) {
    render(`
      <p><strong>${h(d.client.name)}</strong> wants to work in ${d.asked ? `the <strong>${h(d.asked)}</strong> workspace` : "one of your workspaces"}, but you aren't in ${d.asked ? "it" : "any yet"}.</p>
      <p class="acct-note">Signed in as ${h(d.user.email)}. <a href="/account">Your workspaces</a></p>
      <button class="btn" id="deny">Cancel</button>`);
    $("#deny").addEventListener("click", guard(() => go({ deny: true })));
    return;
  }
  const one = d.workspaces.length === 1 ? d.workspaces[0] : null;
  render(`
    <p><strong>${h(d.client.name)}</strong> wants to work on ${one ? `<strong>${h(one.name)}</strong>'s` : "a workspace's"} design files as you.</p>
    <form id="consent">
      ${one ? "" : `<select class="btn" name="workspace" aria-label="Workspace">${d.workspaces.map((w) => `<option value="${h(w.slug)}">${h(w.name)}</option>`).join("")}</select>`}
      <button class="btn primary" type="submit">Allow</button>
      <button class="btn" type="button" id="deny">Cancel</button>
    </form>
    <p class="acct-note">It can read, create and change the workspace's files and comments, as ${h(d.user.name || d.user.email)}. It goes back to <strong>${h(d.client.returnsTo)}</strong>. It loses access if you leave the workspace.</p>`);
  $("#consent").addEventListener(
    "submit",
    guard((e: SubmitEvent) => {
      e.preventDefault();
      return go({ workspace: one?.slug ?? String(new FormData(e.target as HTMLFormElement).get("workspace")) });
    }),
  );
  $("#deny").addEventListener("click", guard(() => go({ deny: true })));
}

// ---------- route ----------

const path = location.pathname.replace(/\/$/, "");
let m: RegExpMatchArray | null;
const done =
  path === "/signin"
    ? Promise.resolve(signIn())
    : path === "/account"
      ? account()
      : (m = path.match(/^\/w\/([a-z0-9-]+)$/))
        ? files(m[1])
        : (m = path.match(/^\/w\/([a-z0-9-]+)\/settings$/))
        ? settings(m[1])
        : // the worker sends a file link here when you aren't in its workspace
          path.match(/^\/w\/[a-z0-9-]+\/f\//)
          ? Promise.resolve(notInWorkspace())
        : (m = path.match(/^\/join\/([a-z0-9]+)$/))
          ? join(m[1])
          : path === "/oauth/authorize"
            ? authorize()
          : Promise.resolve(render(`<p>Page not found.</p>`));
done.catch((e) => render(`<p>${h(e instanceof Error ? e.message : String(e))}</p><p class="acct-note"><a href="">Try again</a></p>`));
