// End-to-end check through a real MCP client: node scripts/smoke.mjs [baseUrl]
// Plays the agent: creates a file, claims and writes frames, extracts tokens,
// follows an element link, and checks locks and version conflicts.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { strFromU8, unzipSync } from "fflate";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const base = process.argv[2] || "http://localhost:8787";
const client = new Client({ name: "smoke", version: "0" });
// "ds-test" marks our own traffic so scripts/weekly.mjs can leave it out (also `curl -A ds-test` for manual checks)
const requestInit = { headers: { "User-Agent": "ds-test/smoke" } };
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit }));

const callOn = async (c, name, args, expectError = false) => {
  const res = await c.callTool({ name, arguments: args });
  const text = res.content[0].text;
  if (!!res.isError !== expectError) throw new Error(`${name} ${expectError ? "should have failed" : "failed"}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const call = (...a) => callOn(client, ...a);
const fileIdOf = (link) => link.split("/").pop();
const ok = (cond, msg) => {
  if (!cond) throw new Error(`✗ ${msg}`);
  console.log(`✓ ${msg}`);
};

const { tools } = await client.listTools();
ok(tools.length === 13, `lists ${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`);
ok((client.getInstructions() || "").includes("tokens.css"), "server instructions carry the contract");

const { file_link } = await call("create_file", { name: "Tidal Nocturne" });
ok(/\/f\/[a-z0-9]{14}$/.test(file_link), `created ${file_link}`);

const first = await call("get_file", { link: file_link });
ok(first.frames.length === 0 && first.tokens_css.includes("color-scheme"), "empty file has default tokens");

// 1. first frame, designed freely (hardcoded colors on purpose)
const claim = await call("start_frame", { link: file_link, name: "01 Today", task: "Designing the daily field screen" });
ok(claim.lock && claim.frame_link, "start_frame returns a lock");
const state = await (await fetch(`${base}/api/files/${file_link.split("/").pop()}`)).json();
ok(state.frames[0].status === "working", "canvas sees the frame as working");

const noLock = await call("write_frame", { link: claim.frame_link, html: "<p>hi</p>" }, true);
ok(noLock.includes("didn't pass its lock"), "write without the lock is rejected, and the error asks for the lock");

const todayHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Today</title>
<style>
  body { margin: 0; font-family: var(--font-body); background: var(--surface); color: var(--text); }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 72px 48px; display: grid; gap: 48px; }
  .eyebrow { font: 500 13px/1 var(--font-mono); letter-spacing: .18em; text-transform: uppercase; color: var(--glow); }
  h1 { font: 400 clamp(48px, 6vw, 84px)/1.02 var(--font-display); margin: 12px 0 0; letter-spacing: -0.01em; }
  .lede { font: 400 22px/1.6 var(--font-display); color: var(--muted); max-width: 46ch; margin: 0; }
  .field { height: 280px; border-radius: 28px; background:
      radial-gradient(60% 80% at 30% 40%, color-mix(in oklab, var(--glow) 45%, transparent), transparent 70%),
      radial-gradient(50% 70% at 75% 60%, color-mix(in oklab, var(--warmth) 35%, transparent), transparent 70%),
      var(--horizon); }
  .areas { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
  .area { border: 1px solid var(--line); border-radius: 18px; padding: 22px; display: grid; gap: 10px; background: var(--raised); }
  .area b { font: 500 12px var(--font-mono); color: var(--glow); letter-spacing: .1em; }
  .area h3 { margin: 0; font: 400 26px/1.15 var(--font-display); }
  .area p { margin: 0; color: var(--muted); line-height: 1.5; }
  .row { display: flex; justify-content: space-between; align-items: center; border-top: 1px solid var(--line); padding-top: 24px; }
  .btn { background: var(--glow); color: var(--on-glow); border: 0; border-radius: 999px; padding: 14px 22px; font: 600 15px var(--font-body); }
  .note { color: #7a7a8c; }
</style></head><body><main class="wrap">
  <header><div class="eyebrow">Dasha.fm · Tuesday</div><h1>The tide turns inward today.</h1></header>
  <p class="lede">Moon in Shravana asks you to listen before you act. A good day for slow conversations and unfinished drafts.</p>
  <div class="field" role="img" aria-label="Today's field"></div>
  <section class="areas">
    <article class="area"><b>WORK</b><h3>Hold the draft</h3><p>Ideas need one more night. Share tomorrow.</p></article>
    <article class="area"><b>LOVE</b><h3>Ask, then listen</h3><p>A question lands better than a statement today.</p></article>
    <article class="area"><b>BODY</b><h3>Walk it off</h3><p>Evening movement settles a restless Mercury.</p></article>
  </section>
  <div class="row"><span class="note">Episode ready · 6 min</span><button class="btn">Play today's reading</button></div>
</main></body></html>`;
const w1 = await call("write_frame", { link: claim.frame_link, html: todayHtml, lock: claim.lock });
ok(w1.saved.version === 1 && w1.saved.elements > 10, `frame saved with ${w1.saved.elements} stamped elements`);
ok(String(w1.warnings).includes("no custom properties"), "lint nudges toward extracting tokens");

// 2. extract tokens, both schemes
const tokens = `:root {
  color-scheme: light dark;
  --surface: light-dark(#F6F3EC, #0D0D1A);
  --raised: light-dark(#FFFFFF, #161625);
  --horizon: light-dark(#E7E2F5, #2A2A40);
  --text: light-dark(#1B1A26, #ECEAF4);
  --muted: light-dark(#5F5C70, #A4A1B8);
  --line: light-dark(#E2DDD2, #26263A);
  --glow: light-dark(#6B4FD8, #A78BFA);
  --on-glow: light-dark(#FFFFFF, #0D0D1A);
  --warmth: light-dark(#B98A3E, #E8C794);
  --font-display: Georgia, "Times New Roman", serif;
  --font-body: -apple-system, "Helvetica Neue", Arial, sans-serif;
  --font-mono: "SF Mono", Menlo, monospace;
}
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }
`;
const t = await call("update_tokens", { link: file_link, css: tokens });
ok(t.tokens_version === 2 && !t.warning, "tokens updated with both schemes");

// 3. re-save the first frame: off-system color should be flagged, ids kept
const frame1 = await call("get_frame", { link: claim.frame_link });
const ids1 = [...frame1.html.matchAll(/data-ds="([a-z0-9]+)"/g)].map((m) => m[1]);
const w2 = await call("write_frame", { link: claim.frame_link, html: frame1.html, base_version: 1 });
ok(JSON.stringify(w2.warnings).includes("#7a7a8c"), "lint flags the off-system color #7a7a8c");
const frame1b = await call("get_frame", { link: claim.frame_link });
const ids2 = [...frame1b.html.matchAll(/data-ds="([a-z0-9]+)"/g)].map((m) => m[1]);
ok(JSON.stringify(ids1) === JSON.stringify(ids2), `all ${ids1.length} element ids survive a rewrite`);

await call("write_frame", { link: claim.frame_link, html: frame1.html, base_version: 1 }, true);
console.log("✓ stale base_version is rejected");

// 4. element link → just that element
const btnId = frame1b.html.match(/<button class="btn" data-ds="([a-z0-9]+)"/)[1];
const el = await call("get_frame", { link: `${claim.frame_link}#${btnId}` });
ok(el.element.tag === "button" && el.element.outer_html.includes("Play today"), `element link resolves to <button> (${el.element.path.join(" > ")})`);

// 5. foundations frame in one step (no claim)
const swatch = (n, v) => `<div class="sw" style="background: var(${v})"><span>${n}</span><code>${v}</code></div>`;
const foundations = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; background: var(--surface); color: var(--text); font-family: var(--font-body); }
  .wrap { padding: 72px 48px; max-width: 1120px; margin: 0 auto; display: grid; gap: 56px; }
  .k { font: 500 13px var(--font-mono); letter-spacing: .18em; color: var(--glow); text-transform: uppercase; }
  h1 { font: 400 72px/1 var(--font-display); margin: 12px 0 0; }
  .sws { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 14px; }
  .sw { height: 120px; border-radius: 18px; border: 1px solid var(--line); padding: 14px; display: flex; flex-direction: column; justify-content: flex-end; gap: 4px; }
  .sw span { font: 500 12px var(--font-mono); letter-spacing: .08em; color: var(--text); }
  .sw code { font: 12px var(--font-mono); color: var(--muted); }
  .voice { font: 400 44px/1.15 var(--font-display); margin: 0; max-width: 18ch; }
  p { color: var(--muted); line-height: 1.6; max-width: 60ch; margin: 0; }
</style></head><body><main class="wrap">
  <header><div class="k">Dasha.fm · Foundations</div><h1>Tidal Nocturne</h1></header>
  <section><div class="k">01 · Palette</div><div class="sws" style="margin-top:20px">
    ${swatch("Surface", "--surface")}${swatch("Raised", "--raised")}${swatch("Horizon", "--horizon")}${swatch("Glow", "--glow")}${swatch("Warmth", "--warmth")}
  </div></section>
  <section><div class="k">02 · Voice</div><p class="voice" style="margin-top:20px">Clarity, with room to breathe.</p>
  <p style="margin-top:16px">Georgia carries meaning. It appears only where the product is interpreting, reflecting or inviting attention. Controls stay in the system sans.</p></section>
</main></body></html>`;
const f2 = await call("write_frame", { link: file_link, name: "00 Foundations", html: foundations });
ok(f2.warnings === "none", "foundations frame is fully on-system");

const final = await call("get_file", { link: file_link });
ok(final.frames.length === 2 && final.foundations.html?.includes("Tidal Nocturne"), "get_file returns the styleguide frame");

// 5b. flows: links between frames come back as a map; dead ones are flagged
const episode = `<main><a href="#${claim.frame_id}">Back to today</a><button data-to="${claim.frame_id}/${btnId}">Replay</button>
  <a href="#notes">Notes</a><section id="notes"></section><a href="#nowhere">Broken</a><a href="https://example.com">Out</a></main>`;
const f3 = await call("write_frame", { link: file_link, name: "02 Episode", html: episode });
ok(f3.warnings.some((w) => w.startsWith('Dead link "Broken"')), "write_frame flags a dead #link");
ok(f3.warnings.some((w) => w.startsWith("No media queries")) && !JSON.stringify(w2.warnings).includes("No media queries"), "lint asks fixed layouts to adapt, not ones using clamp()");
const withFlows = await call("get_file", { link: file_link });
const fromEpisode = withFlows.flows.filter((f) => f.to === claim.frame_id);
ok(fromEpisode.length === 2 && fromEpisode.some((f) => f.to_element === btnId && f.text === "Replay"), "get_file returns both flows, one landing on an element");
ok(withFlows.dead_links?.length === 1 && withFlows.dead_links[0].link === "#nowhere", "in-page anchors and external links aren't flows");

// 6. the claim holder can renew its own claim; a second session can't steal it
const c2 = await call("start_frame", { link: claim.frame_link, task: "Tightening the hero" });
const renewed = await call("start_frame", { link: claim.frame_link, task: "Tightening the hero, take two", lock: c2.lock });
const working = (await (await fetch(`${base}/api/files/${file_link.split("/").pop()}`)).json()).frames.find((f) => f.id === claim.frame_id);
ok(renewed.lock === c2.lock && working.task === "Tightening the hero, take two", "start_frame with your own lock renews the claim");
await call("start_frame", { link: claim.frame_link, task: "Other session" }, true);
const wrongLock = await call("start_frame", { link: claim.frame_link, task: "Other session", lock: "x".repeat(20) }, true);
ok(wrongLock.includes("being worked on by another session"), "a second session can't claim a frame that's in progress, with or without a lock");
await call("release_frame", { link: claim.frame_link, lock: c2.lock });
const scratch = await call("start_frame", { link: file_link, name: "Scratch", task: "Trying an idea" });
await call("delete_frame", { link: scratch.frame_link }, true);
ok((await call("delete_frame", { link: scratch.frame_link, lock: scratch.lock })) === "Deleted.", "delete_frame takes the lock of a frame you claimed");
{
  const fid = file_link.split("/").pop();
  const rest = (path, method = "GET") => fetch(`${base}/api/files/${fid}${path}`, { method, headers: { "User-Agent": "ds-test/smoke" } });
  const trash = await (await rest("/trash")).json();
  ok(trash.frames.length === 1 && trash.frames[0].id === scratch.frame_id && trash.frames[0].purgeAt > Date.now(), "a deleted frame waits in the trash");
  ok((await call("get_frame", { link: scratch.frame_link }, true)).includes("restore it from the canvas"), "the agent hears a deleted frame can be restored");
  ok((await rest(`/frames/${scratch.frame_id}/restore`, "POST")).ok && (await call("get_frame", { link: scratch.frame_link })).frame.name === "Scratch", "anyone with the link restores a frame");
  ok((await rest(`/frames/${scratch.frame_id}`, "DELETE")).ok, "a person deletes a frame from the canvas without a lock");
  ok(!(await (await rest("")).json()).frames.some((f) => f.id === scratch.frame_id), "the canvas state leaves out deleted frames");
}

// 7. comments: a person pins one on the canvas, the agent reads it, replies and resolves
const fid = file_link.split("/").pop();
const person = { id: "smokeperson00001", name: "Curious Capybara", secret: "s".repeat(32) };
const api = (path, method = "GET", body) =>
  fetch(`${base}/api/files/${fid}/comments${path}`, { method, headers: { "Content-Type": "application/json", "User-Agent": "ds-test/smoke" }, body: body && JSON.stringify(body) });
ok((await api("", "POST", { frameId: claim.frame_id, body: "No key", author: { ...person, secret: undefined } })).status === 400, "a comment without the author's key is rejected");
const posted = await (await api("", "POST", {
  frameId: claim.frame_id, elementId: btnId, x: 0.9, y: 0.2, view: { device: "iphone-17", w: 402, h: 874, theme: "dark" },
  body: "This button feels small on a phone.", author: person,
})).json();
ok(posted.id && posted.status === "open" && posted.snapshot?.tag === "button", "a person pins a comment to an element over REST");
const commentLink = `${claim.frame_link}?c=${posted.id}`;
const withComments = await call("get_file", { link: file_link });
ok(withComments.open_comments?.count === 1 && withComments.open_comments.threads[0].link === commentLink, "get_file lists the open comment with its link");
const frameWithComments = await call("get_frame", { link: claim.frame_link });
ok(frameWithComments.open_comments?.[0]?.element === btnId, "get_frame lists the frame's open comments");
const read = await call("get_comments", { link: file_link });
const th = read.threads[0];
ok(th.element.tag === "button" && th.element.outer_html.includes("Play today") && th.where.includes("top-right") && th.seen_on.includes("402×874, dark"),
  `get_comments returns the pinned element's markup, where the pin is and the view (${th.where})`);
ok((await call("get_comments", { link: commentLink })).threads.length === 1, "a comment link reads one thread");
const done = await call("comment", { link: commentLink, text: "Made it full width on phones.", resolve: true });
ok(done.status === "resolved" && done.replies === 1, "the agent replies and resolves in one call");
const afterAgent = await (await api(`/${posted.id}`)).json();
ok(afterAgent.status === "resolved" && afterAgent.comments[1].authorKind === "agent" && afterAgent.resolvedBy, "the canvas sees the agent's reply and the resolve");
ok((await call("get_comments", { link: file_link })) === "No open comments in this file.", "resolved threads drop out of the open list");
const reopened = await (await api(`/${posted.id}`, "POST", { body: "Still small in landscape.", author: person })).json();
ok(reopened.status === "open" && reopened.comments.length === 3, "a person's reply reopens a resolved thread");
const mine = reopened.comments[2].id;
ok((await api(`/${posted.id}/${mine}`, "PATCH", { body: "Hijack", secret: "x".repeat(32) })).status === 403, "only the author's browser can edit a comment");
ok((await (await api(`/${posted.id}/${mine}`, "PATCH", { body: "Still small in landscape, sorry.", secret: person.secret })).json()).comments[2].editedAt, "the author edits their comment");
ok((await api(`/${posted.id}/${afterAgent.comments[1].id}`, "DELETE", {})).status === 403, "nobody can delete the agent's reply from the canvas");

// removing a commented element warns; put it back so later checks still find the button
const noButton = frame1b.html.replace(/<button class="btn"[^>]*>[^<]*<\/button>/, "");
const wNo = await call("write_frame", { link: claim.frame_link, html: noButton });
ok(wNo.warnings.some((w) => w.includes(`removed element ${btnId}`)) && wNo.open_comments, "write_frame warns when it removes an element with an open comment");
const gone = (await call("get_comments", { link: commentLink })).threads[0].element;
ok(gone.gone && gone.was.tag === "button", "a removed element comes back as gone, with how it looked");
await call("write_frame", { link: claim.frame_link, html: frame1b.html });
ok((await call("get_comments", { link: `${claim.frame_link}#${btnId}` })).threads.length === 1, "an element link filters comments to that element");

const asked = await call("comment", { link: `${claim.frame_link}#${btnId}`, text: "Should this say Listen instead of Play?" });
ok(/\?c=[a-z0-9]{10}$/.test(asked.comment_link), "the agent starts a thread on an element");
await call("comment", { link: asked.comment_link }, true);
const note = await (await api("", "POST", { body: "General: love the palette.", author: person })).json();
ok(note.frameId === null && (await (await api(`/${note.id}/${note.comments[0].id}`, "DELETE", { secret: person.secret })).json()).thread === null,
  "a file-level note is deleted with its last comment");

// 8. notes: one markdown doc per frame that the agent and people both edit
const notesApi = (body) =>
  fetch(`${base}/api/files/${fid}/frames/${claim.frame_id}/notes`, { method: body ? "PUT" : "GET", headers: { "Content-Type": "application/json", "User-Agent": "ds-test/smoke" }, body: body && JSON.stringify(body) });
ok((await call("get_frame", { link: claim.frame_link })).notes.version === 0, "a frame starts without notes");
const n1 = await call("write_notes", { link: claim.frame_link, markdown: `## Issue\nhttps://github.com/acme/app/issues/12\n\n- [Play](#${btnId}) starts today's episode`, base_version: 0 });
ok(n1.notes_version === 1, "the agent drafts a frame's notes");
ok((await call("get_file", { link: file_link })).frames.find((f) => f.id === claim.frame_id)?.has_notes, "get_file marks frames that have notes");
const byPerson = await (await notesApi({ body: "## Issue\nhttps://github.com/acme/app/issues/12\n\n## Open questions\n- Offline?", baseVersion: 1, by: "Curious Capybara" })).json();
ok(byPerson.version === 2 && byPerson.updatedByKind === "person", "a person edits the notes on the canvas");
ok((await call("write_notes", { link: claim.frame_link, markdown: "overwrite" }, true)).includes("base_version: 2"), "the agent can't overwrite notes it hasn't read");
ok((await call("write_notes", { link: claim.frame_link, markdown: "stale", base_version: 1 }, true)).includes("Version conflict"), "a stale notes write is rejected");
ok((await notesApi({ body: "stale", baseVersion: 1, by: "Someone" })).status === 409, "a stale edit from the canvas gets a 409");
const readNotes = (await call("get_frame", { link: claim.frame_link })).notes;
ok(readNotes.version === 2 && readNotes.markdown.includes("Offline?") && readNotes.updated_by === "Curious Capybara", "get_frame returns the notes with who edited them");

const render = await fetch(`${base}/api/files/${file_link.split("/").pop()}/frames/${claim.frame_id}/render?theme=dark`);
const rhtml = await render.text();
ok(render.headers.get("content-security-policy")?.includes("script-src 'none'"), "render blocks scripts via CSP");
ok(rhtml.includes('data-theme="dark"') && rhtml.includes("tokens.css?v=2"), "render injects tokens.css and forced theme");

const exp = await fetch(`${base}/api/files/${file_link.split("/").pop()}/export.zip`);
const zip = Object.fromEntries(Object.entries(unzipSync(new Uint8Array(await exp.arrayBuffer()))).map(([k, v]) => [k.split("/").pop(), strFromU8(v)]));
ok(exp.headers.get("content-disposition")?.includes('filename="tidal-nocturne.zip"'), "export downloads as a named zip");
ok(["README.md", "index.html", "tokens.css", "01-00-foundations.html", "02-01-today.html", "03-02-episode.html"].every((n) => n in zip), "export has README, index, tokens and every frame in canvas order");
ok(zip["02-01-today.notes.md"]?.includes("Offline?") && !("01-00-foundations.notes.md" in zip) && zip["README.md"].includes("02-01-today.notes.md"), "export carries each frame's notes as .notes.md");
ok(zip["03-02-episode.html"].includes('href="02-01-today.html"') && zip["03-02-episode.html"].includes('href="tokens.css"'), "exported frames link tokens.css and each other");
ok(zip["README.md"].includes("| 03-02-episode.html | Replay"), "export README lists the flows");

// embeds: a read-only player that reaches only its frame and the frames it links to
{
  const fid = fileIdOf(file_link);
  const st = await (await fetch(`${base}/api/files/${fid}`)).json();
  const ep = st.frames.find((f) => f.name === "02 Episode");
  const fnd = st.frames.find((f) => f.foundations);
  const eapi = (method) => fetch(`${base}/api/files/${fid}/embeds/${ep.id}`, { method, headers: { "User-Agent": "ds-test/smoke" } });
  ok((await (await eapi("GET")).json()).url === null, "a frame has no embed until someone makes one");
  const made = await eapi("POST");
  const { url: embedUrl, path: embedPath } = await made.json();
  const embed = `${base}${embedPath}`;
  ok(made.status === 201 && /\/e\/[0-9a-f]{64}\/[a-z0-9]{16}$/.test(embedUrl) && embedUrl.endsWith(embedPath) && !embedUrl.includes(fid), "embedding a frame makes a link without the file id");
  ok((await (await eapi("POST")).json()).path === embedPath, "embedding again returns the same link");
  const es = await (await fetch(`${embed}/state`)).json();
  ok(es.start === ep.id && es.frames.map((f) => f.id).sort().join() === [ep.id, claim.frame_id].sort().join() && !JSON.stringify(es).includes(fid),
    "the embed reaches its frame and the frames it links to, and never names the file");
  ok(es.flows.some((f) => f.from === ep.id && f.to === claim.frame_id && f.toElement === btnId), "the embed carries its flows");
  const er = await fetch(`${embed}/frames/${claim.frame_id}?theme=dark`);
  const erh = await er.text();
  ok(er.headers.get("content-security-policy")?.includes("script-src 'none'") && erh.includes(`${new URL(embed).pathname}/tokens.css?v=`) && !erh.includes(fid),
    "embed frames render without scripts and load tokens through the embed");
  ok((await fetch(`${embed}/frames/${fnd.id}`)).status === 404, "frames the embed can't reach stay private");
  ok((await fetch(`${embed}/tokens.css`)).ok, "the embed serves tokens.css");
  const page = await fetch(`${embed}?device=iphone-pro`);
  const ph = await page.text();
  ok(page.ok && !page.headers.get("x-frame-options") && ph.includes("application/json+oembed") && ph.includes("02 Episode"), "the player page can be iframed and advertises oEmbed");
  const oe = await (await fetch(`${base}/oembed?url=${encodeURIComponent(`${embed}?device=iphone-pro`)}`)).json();
  ok(oe.type === "rich" && oe.html.includes(`${new URL(embed).pathname}?device=iphone-pro`) && oe.height === 720, "oEmbed returns a sized iframe of the player");
  ok((await fetch(`${base}/oembed?url=${encodeURIComponent(file_link)}`)).status === 404, "oEmbed refuses file links");
  ok((await fetch(`${embed.replace(/[a-z0-9]{16}$/, "0".repeat(16))}/state`)).status === 404, "a wrong key finds nothing");

  const ws = new WebSocket(`${embed.replace(/^http/, "ws")}/ws`);
  const got = [];
  await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)));
  ws.onmessage = (m) => got.push(String(m.data));
  await api("", "POST", { frameId: ep.id, body: "Embed viewers shouldn't see this.", author: person });
  await call("update_tokens", { link: file_link, css: (await call("get_file", { link: file_link })).tokens_css });
  await new Promise((r) => setTimeout(r, 500));
  ok(got.length === 1 && got[0] === '{"type":"changed"}', "an embed's socket hears that something changed, never the comment itself");
  const closed = new Promise((r) => (ws.onclose = (e) => r(e.code)));
  ok((await eapi("DELETE")).ok && (await fetch(`${embed}/state`)).status === 404, "turning an embed off stops its link");
  ok((await closed) === 4004, "and tells open players");

  // the whole file: every screen, titled after the file
  const fapi = (method) => fetch(`${base}/api/files/${fid}/embeds`, { method, headers: { "User-Agent": "ds-test/smoke" } });
  const fmade = await fapi("POST");
  const { path: filePath } = await fmade.json();
  ok(fmade.status === 201 && filePath !== embedPath && (await (await fapi("POST")).json()).path === filePath, "the file has its own embed link, one per file");
  const fs = await (await fetch(`${base}${filePath}/state`)).json();
  ok(fs.scope === "file" && [fnd.id, ep.id, claim.frame_id].every((id) => fs.frames.some((f) => f.id === id)) && fs.start === fs.frames[0].id,
    "a file embed reaches every frame, starting on the first");
  ok((await fetch(`${base}${filePath}/frames/${fnd.id}`)).ok, "and renders frames a frame embed couldn't reach");
  ok((await fapi("DELETE")).ok && (await fetch(`${base}${filePath}/state`)).status === 404, "turning the file embed off stops its link");
}

// the in-chat preview (MCP Apps): show_design opens a view the host renders; the view reads through the app-only preview tool
{
  const show = tools.find((t) => t.name === "show_design");
  const uri = show?._meta?.ui?.resourceUri;
  ok(uri?.startsWith("ui://") && show._meta["ui/resourceUri"] === uri, "show_design points hosts at its ui:// view");
  ok(tools.find((t) => t.name === "preview")?._meta?.ui?.visibility?.join() === "app", "the preview tool is for the view only");
  const { contents: [view] } = await client.readResource({ uri });
  ok(view.mimeType === "text/html;profile=mcp-app" && view.text.includes("ui/initialize") && !/src="\/js\/|href="\/preview\.css"/.test(view.text),
    "the view is one self-contained MCP App page");
  ok(view._meta?.ui?.csp?.connectDomains?.includes(new URL(file_link).origin), "the view asks to reach our origin for live updates");
  const shown = await client.callTool({ name: "show_design", arguments: { link: `${claim.frame_link}#${btnId}` } });
  const sc = shown.structuredContent;
  ok(!shown.isError && sc.socket?.endsWith(`/api/files/${fileIdOf(file_link)}/ws`) && sc.start === claim.frame_id && sc.focus[0] === btnId && sc.frames.length === 3 && sc.flows.length >= 2,
    "show_design opens on the linked frame with its element in focus, the file's frames and flows");
  ok(JSON.parse(shown.content[0].text).showing.link === claim.frame_link, "and tells clients without apps where to look");
  const pv = (await client.callTool({ name: "preview", arguments: { link: file_link, frame: claim.frame_id, theme: "dark" } })).structuredContent;
  ok(pv.frame.html.includes("script-src 'none'") && pv.frame.html.includes("<style data-ds-tokens>") && pv.frame.html.includes('data-theme="dark"') && pv.frame.html.includes(`data-ds="${btnId}"`),
    "preview renders a frame for srcdoc: tokens inlined, scripts off, theme forced");
}

// the file's trash: deleted files read as deleted everywhere until someone with the link restores them
{
  const rest = (path, method = "GET") => fetch(`${base}/api/files/${fileIdOf(file_link)}${path}`, { method, headers: { "User-Agent": "ds-test/smoke" } });
  const del = await (await rest("", "DELETE")).json();
  ok(del.deleted && del.purgeAt - del.deletedAt === 30 * 24 * 3600 * 1000, "deleting a file moves it to a 30-day trash");
  const gone = await rest("");
  ok(gone.status === 410 && (await gone.json()).name === "Tidal Nocturne", "a deleted file's link answers 410 with what's needed to restore it");
  ok((await call("get_file", { link: file_link }, true)).includes("was deleted"), "the agent hears the file was deleted");
  ok((await rest("/tokens.css")).status === 410, "the file's other routes are closed while it's in the trash");
  ok((await rest("/restore", "POST")).ok && (await call("get_file", { link: file_link })).frames.length === 3, "anyone with the link restores the file, frames and all");
}

// 9. a workspace's own MCP server: OAuth sign-in, private links, and no way across
{
  const rand = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  const post = (path, body, headers = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "ds-test/smoke", ...headers }, body: JSON.stringify(body) });
  const started = await (await post("/api/auth/start", { email: `smoke-${rand}@example.com` })).json();
  if (!started.devLink) console.log("- skipped the workspace pass: this host emails sign-in links");
  else {
    const fin = await post("/api/auth/finish", { token: new URL(started.devLink, base).searchParams.get("token") });
    const cookie = fin.headers.get("set-cookie").split(";")[0];
    const slug = `smoke-${rand}`;
    ok((await post("/api/workspaces", { name: "Smoke", slug }, { Cookie: cookie })).status === 201, `signed in and made workspace ${slug}`);
    const mcpUrl = `${base}/w/${slug}/mcp`;
    const rpc = (headers = {}) => fetch(mcpUrl, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    const bare = await rpc();
    const challenge = bare.headers.get("www-authenticate") ?? "";
    ok(bare.status === 401 && /resource_metadata="[^"]+"/.test(challenge), "the workspace MCP answers 401 and points at its metadata");
    const prm = await (await fetch(challenge.match(/resource_metadata="([^"]+)"/)[1])).json();
    ok(prm.resource === mcpUrl && prm.authorization_servers[0] === base, "protected-resource metadata names this site as the authorization server");
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    ok(as.code_challenge_methods_supported.includes("S256") && as.registration_endpoint === `${base}/oauth/register`, "authorization-server metadata offers PKCE and registration");

    const redirect = "http://127.0.0.1:33418/callback";
    const regRes = await post("/oauth/register", { client_name: "Smoke agent", redirect_uris: [redirect] });
    const reg = await regRes.json();
    ok(regRes.status === 201 && reg.client_id && reg.token_endpoint_auth_method === "none", "an agent registers itself");
    ok((await post("/oauth/register", { redirect_uris: ["javascript:alert(1)"] })).status === 400, "registration refuses script redirect URIs");

    const verifier = rand.repeat(6);
    const q = new URLSearchParams({
      response_type: "code", client_id: reg.client_id, redirect_uri: redirect, state: "st8", resource: mcpUrl,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    });
    ok((await fetch(`${base}/api/oauth/authorize?${q}`)).status === 401, "approving an agent needs a signed-in person");
    const consent = await (await fetch(`${base}/api/oauth/authorize?${q}`, { headers: { Cookie: cookie } })).json();
    ok(consent.client.name === "Smoke agent" && consent.client.returnsTo === "127.0.0.1:33418" && consent.workspaces.map((w) => w.slug).join() === slug,
      "the consent page names the agent, where it returns to, and the workspace it asked for");
    const other = new URLSearchParams(q);
    other.set("redirect_uri", "https://evil.example/cb");
    ok((await fetch(`${base}/api/oauth/authorize?${other}`, { headers: { Cookie: cookie } })).status === 400, "an unregistered redirect_uri is refused");
    ok((await post("/api/oauth/authorize", { query: `?${q}` }, { Cookie: cookie, Origin: "https://evil.example" })).status === 403, "a cross-site approval is refused");
    const approveOnce = async () => new URL((await (await post("/api/oauth/authorize", { query: `?${q}` }, { Cookie: cookie })).json()).redirect);
    const cb = await approveOnce();
    ok(cb.origin + cb.pathname === redirect && cb.searchParams.get("state") === "st8" && cb.searchParams.get("code"), "approving sends the browser back with a code and the state");

    const form = (params) => fetch(`${base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
    const exchange = (code, code_verifier = verifier) => form({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: redirect, code_verifier });
    ok((await exchange(cb.searchParams.get("code"), "x".repeat(48))).status === 400 && (await exchange(cb.searchParams.get("code"))).status === 400,
      "a wrong PKCE verifier is refused, and spends the code");
    const code = (await approveOnce()).searchParams.get("code");
    const tok = await (await exchange(code)).json();
    ok(tok.access_token && tok.refresh_token && tok.token_type === "Bearer", "the code and verifier buy an access token and a refresh token");
    ok((await exchange(code)).status === 400, "a code works once");

    const agent = new Client({ name: "smoke-workspace", version: "0" });
    await agent.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { "User-Agent": "ds-test/smoke", Authorization: `Bearer ${tok.access_token}` } } }));
    const wcall = (...a) => callOn(agent, ...a);
    ok((await agent.listTools()).tools.length === tools.length && agent.getInstructions().includes("Smoke workspace"), "the workspace server has every tool and says which workspace it is");
    const { file_link: privateLink } = await wcall("create_file", { name: "Private plan" });
    ok(privateLink === `${base}/w/${slug}/f/${fileIdOf(privateLink)}`, `the agent makes a private file: ${privateLink}`);
    const pf = await wcall("write_frame", { link: privateLink, name: "01 Roadmap", html: "<main><h1>Q3 roadmap</h1></main>" });
    ok(pf.saved.frame_link.startsWith(`${privateLink}/`), "its frame links stay in the workspace");
    const ws = (await agent.callTool({ name: "show_design", arguments: { link: pf.saved.frame_link } })).structuredContent;
    ok(ws.file.link === privateLink && ws.frames[0].link === pf.saved.frame_link && ws.socket === null,
      "show_design keeps workspace links and polls instead of the cookie-gated socket");
    const list = await (await fetch(`${base}/w/${slug}/api/files`, { headers: { Cookie: cookie } })).json();
    ok(list.files.some((f) => f.id === fileIdOf(privateLink) && f.name === "Private plan"), "the file is in the workspace's list for its members");
    const render = await fetch(`${base}/w/${slug}/api/files/${fileIdOf(privateLink)}/frames/${fileIdOf(pf.saved.frame_link)}/render`, { headers: { Cookie: cookie } });
    ok(render.ok && (await render.text()).includes("Q3 roadmap"), "members see the agent's frame on the canvas");
    ok((await fetch(`${base}/w/${slug}/api/files/${fileIdOf(privateLink)}`)).status === 401, "signed out, the canvas API asks for sign-in");
    ok((await fetch(`${base}/api/files/${fileIdOf(privateLink)}`)).status === 404, "the public API can't reach a private file by its id");
    ok((await call("get_file", { link: privateLink }, true)).includes(`/w/${slug}/mcp`), "the public server points a private link at the workspace's server");
    ok((await wcall("get_file", { link: file_link }, true)).includes("not found"), "the workspace server won't open a public file");
    ok((await wcall("get_file", { link: privateLink.replace(`/w/${slug}/`, "/w/someone-else/") }, true)).includes("another workspace"), "or another workspace's link");
    ok((await wcall("get_file", { link: fileIdOf(privateLink) })).file.name === "Private plan", "a bare file id works inside the workspace");

    // billing: Stripe's webhook decides, and a lapsed workspace reads but doesn't write
    let whsec = process.env.STRIPE_WEBHOOK_SECRET;
    try {
      whsec ??= readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").match(/^STRIPE_WEBHOOK_SECRET=(.+)$/m)?.[1].trim();
    } catch {}
    if (!whsec) console.log("- skipped the billing checks: no STRIPE_WEBHOOK_SECRET in the environment or .dev.vars");
    else {
      const detail = async () => (await (await fetch(`${base}/api/workspaces/${slug}`, { headers: { Cookie: cookie } })).json()).workspace;
      const ws = await detail();
      ok(ws.billing.state === "trial" && !ws.billing.readOnly && ws.billing.price === "$99/month", "a new workspace is on its free trial");
      const now = Math.floor(Date.now() / 1000);
      const hook = (event, secret = whsec) => {
        const payload = JSON.stringify(event);
        const t = Math.floor(Date.now() / 1000);
        const sig = createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");
        return fetch(`${base}/api/stripe/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": `t=${t},v1=${sig}` }, body: payload });
      };
      const sub = (status, created, extra = {}) => ({
        type: "customer.subscription.updated", created,
        data: { object: { id: `sub_smoke${rand}`, customer: `cus_smoke${rand}`, status, metadata: { workspace_id: ws.id }, items: { data: [{ current_period_end: now + 30 * 86400 }] }, ...extra } },
      });
      ok((await hook(sub("canceled", now), "whsec_wrong")).status === 400, "the webhook refuses an event it can't verify");
      ok((await hook(sub("canceled", now))).ok, "a signed event is accepted");
      const lapsed = await detail();
      ok(lapsed.billing.state === "ended" && lapsed.billing.readOnly, "a cancelled subscription turns the workspace read-only");
      ok((await wcall("write_frame", { link: privateLink, name: "02 Late", html: "<main>late</main>" }, true)).includes("read-only"), "agents can't write to it");
      ok((await wcall("get_file", { link: privateLink })).frames.length === 1, "but can still read it");
      const api = (path, method = "GET", body) => fetch(`${base}/w/${slug}/api/files${path}`, { method, headers: { Cookie: cookie, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
      ok((await api(`/${fileIdOf(privateLink)}`, "PATCH", { name: "Renamed" })).status === 402 && (await api("", "POST", { name: "New" })).status === 402, "people can't change or create files");
      ok((await api(`/${fileIdOf(privateLink)}/export.zip`)).ok, "and can still export them");
      ok((await hook(sub("active", now - 60))).ok && (await detail()).billing.readOnly, "an older event arriving late changes nothing");
      ok((await hook(sub("active", now + 1))).ok, "a renewed subscription arrives");
      const back = await detail();
      ok(back.billing.state === "active" && !back.billing.readOnly && back.billing.periodEnd > Date.now(), "the workspace is active again, paid through next month");
      ok((await wcall("write_frame", { link: privateLink, name: "02 Back", html: "<main>back</main>" })).saved, "and agents write again");
      ok((await post(`/api/workspaces/${slug}/billing/checkout`, {}, { Cookie: cookie })).status === 409, "checkout won't start a second subscription");
    }
    await agent.close();

    const ref = await (await form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id })).json();
    ok(ref.access_token && ref.refresh_token !== tok.refresh_token, "a refresh token buys a new pair");
    ok((await form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id })).status === 400, "and is spent");
    ok((await rpc({ Authorization: `Bearer ${ref.access_token}` })).ok, "the new access token works");
    const elsewhere = await fetch(`${base}/w/someone-else/mcp`, { method: "POST", headers: { Authorization: `Bearer ${ref.access_token}` }, body: "{}" });
    ok(elsewhere.status === 401 && elsewhere.headers.get("www-authenticate").includes('error="invalid_token"'), "a token works only in its own workspace");
  }
}

console.log(`\nAll good. Open ${withFlows.frames[0].link}`);
await client.close();
