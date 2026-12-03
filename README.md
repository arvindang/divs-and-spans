# Divs & Spans

Visual markdown for UI. An LLM writes HTML and CSS over MCP, the canvas renders it live, and you point at things with links: a file, a frame, or any single element.

No design tooling on purpose. No layers, shapes, or pen. The canvas renders and links; the model designs.

Live: https://divsandspans.com · MCP at `https://divsandspans.com/mcp` (the original `divs-and-spans.arvindang.workers.dev` still works; `www` redirects to the apex)

## Pricing

- **Free, $0.** Files at public links, no sign-in. Anyone with a link can view and edit, and agents have no usage caps.
- **Team, $99/month for the whole team.** A private workspace with unlimited people and agents, and its own MCP server that agents sign in to. 14 days free without a card. See [Team workspaces](#team-workspaces).

The home page shows both at `/#pricing`.

## Run it

```sh
npm install
npm run db:migrate   # once, and after pulling new migrations/: sets up the local D1 database
npm run dev          # http://localhost:8787  ·  MCP at http://localhost:8787/mcp
npm run smoke        # in a second terminal: drives the MCP server end to end
```

Team workspaces sign people in with an emailed link. Under `npm run dev` no mail is sent: the sign-in page shows the link instead.

Billing needs three Stripe settings, in `.dev.vars` locally and as secrets in production (`npx wrangler secret put <NAME>`): `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID` (the $99/month price) and `STRIPE_WEBHOOK_SECRET`. The webhook endpoint is `https://<host>/api/stripe/webhook` with the events `checkout.session.completed` and `customer.subscription.created`, `.updated` and `.deleted`. Locally, `stripe listen --forward-to localhost:8787/api/stripe/webhook` prints the signing secret to use; smoke signs its own test events with whatever `.dev.vars` holds.

Deploy to Cloudflare:

```sh
npx wrangler login
npm run deploy       # prints https://divs-and-spans.<you>.workers.dev
```

The live site deploys itself: every push to `main` runs `.github/workflows/deploy.yml`, which typechecks, applies D1 migrations, runs `wrangler deploy`, and then runs the smoke test against https://divsandspans.com. Pull requests get the typecheck only. The workflow needs a `CLOUDFLARE_API_TOKEN` secret (the "Edit Cloudflare Workers" token template plus D1 Edit) and a `CLOUDFLARE_ACCOUNT_ID` repo variable.

Then in Claude: **Settings → Connectors → Add custom connector** → `https://divs-and-spans.<you>.workers.dev/mcp`. Paste a file link into a chat with a task.

Claude.ai connectors call your server from the cloud, so they need the deployed URL (or a tunnel: `cloudflared tunnel --url http://localhost:8787`). Claude Code can use localhost directly:

```sh
claude mcp add --transport http divs-and-spans http://localhost:8787/mcp
```

## How it fits together

```
MCP client ──► /mcp (stateless Streamable HTTP, src/mcp.ts)
                   │
Canvas (web/) ──► /api/files/:id/...  ──►  DesignFile Durable Object (src/design-file.ts)
     ▲                                       one per file · SQLite · serializes writes
     └────────── WebSocket broadcast ◄───────┘
```

- **One Durable Object per file** holds frames, `tokens.css` and claims. Every write goes through it in order, so two sessions can't trample each other.
- **Claims.** `start_frame` locks a frame for 10 minutes and the canvas shimmers with the task. `write_frame` with the lock finishes it. A second session gets a clear "in progress" error. `base_version` rejects stale overwrites.
- **Stable element ids.** On save, every element in `<body>` gets a `data-ds` id (HTMLRewriter). Existing ids are kept across rewrites, so links survive edits. Links look like `/f/<file>/<frame>#<element>`; `get_frame` resolves the fragment to that element's markup and ancestor path.
- **Devices.** The toolbar picks a 2026 device (iPhone 402/420/440, iPad 744/820/1032, laptop, desktop, Android). Every frame follows it, like Safari's responsive design mode; a frame's `width` only marks it as device-specific (no responsive lint) and picks the device a file opens on until you choose one. Each file remembers its device. Frames pad around device chrome with `var(--ds-safe-top)` / `var(--ds-safe-bottom)`, which the canvas sets per device (0 elsewhere). Device chrome is drawn in CSS, not Apple's bezel PNGs, whose license rules out serving them.
- **Flows.** Frames link to each other with plain HTML: `href="#<frame>"` or `data-to="<frame>"`, plus `/<element>` to land on one element. `get_file` returns them as a flow map, `write_frame` warns about dead links, and the canvas draws them (`src/flows.ts` is shared by the worker and the canvas).
- **tokens.css** is injected into every frame before the frame's own styles. The default is empty except for `color-scheme: light dark`; the agent fills it in after its first frame. The canvas forces a scheme with `data-theme` on `<html>` and `color-scheme` on the iframe, so `light-dark()` and `prefers-color-scheme` both work.
- **Lint is consistency, not taste.** `write_frame` warns about colors and fonts that aren't in tokens.css, a single color scheme, or frames that use no tokens. It never comments on layout or style.
- **Comments.** People comment on an element, a spot on a frame, the canvas beside a frame, or the whole file, and reply to and resolve each other's threads. Threads live in the file's Durable Object (their tables are created on the first comment) and broadcast live. There are no accounts: each browser gets a random animal name ("Curious Capybara") and a key in localStorage, and only the browser that wrote a comment can edit or delete it. A pin holds its element's `data-ds` id, so it stays on the element when the agent rewrites the frame. Links look like `/f/<file>/<frame>?c=<thread>`. The agent sees open threads in `get_file` and `get_frame`. `get_comments` returns each thread with the element's current markup, or a snapshot if the element was removed, plus where the pin sits and the device and theme the person was viewing. `comment` replies, resolves or starts a thread. `write_frame` warns when it removes an element that has an open comment.
- **Notes.** Each frame has one markdown doc beside it that people (N on the canvas) and agents (`get_frame`, `write_notes`) both edit: the issues it relates to, behavior and states the screen can't show, decisions, open questions. It's versioned like a frame: every save carries the version it started from, so a stale save is rejected (409 on the API) instead of overwriting someone. No claim is needed. The `notes` table is created on the first save, notes are erased with their frame, and the export writes them as `<frame>.notes.md`. Embeds never show them.
- **Trash.** There's no auth, so anyone with a file link can delete; the trash makes every delete recoverable by anyone with the link too. A deleted frame (from the canvas or `delete_frame`) and a deleted file wait 30 days, then a Durable Object alarm erases them. The canvas's **Trash** deletes the selected frame, lists deleted frames to restore, and holds **Delete this file** (two clicks). A deleted file's link shows a restore card instead of the canvas, and the MCP tools answer that it was deleted. **×** on the home page only drops a file from this browser's recent list.
- **Review in chat.** `show_design` is an [MCP App](https://modelcontextprotocol.io/extensions/apps): in Claude, ChatGPT, VS Code and other hosts that support MCP Apps, the file opens as a live preview right in the conversation. The view (`web/preview.ts`, `public/preview.html`/`preview.css`, inlined into one `ui://divs-and-spans/preview.html` resource by `src/app.ts`) runs in the host's sandbox on the host's origin. Hosts may refuse iframes from other sites, so it reads everything through the app-only `preview` tool, which the host proxies, and draws frames from `srcdoc`, with tokens.css inlined and a `script-src 'none'` meta CSP. It updates over the canvas WebSocket where the host allows a connection to our origin, and polls `preview` otherwise. Pick mode sends the request and element links to the chat as a user message (`ui/message`). The view also tells the agent which screen, device and theme the person is looking at (`ui/update-model-context`). Hosts that can't take messages get a link to copy. Clients without MCP Apps get the frame links as text.
- **Frames are static.** Frames are agent-written HTML on our origin, so the render route sends `script-src 'none'`, which is what keeps them script-free. The canvas iframes are `sandbox="allow-same-origin allow-scripts"` only because Safari won't fire the canvas's own listeners in a script-less sandbox. The canvas reads the frame DOM for picking and sizing.

## Analytics

Events go to Workers Analytics Engine (dataset `divs_and_spans_events`, layout in `src/analytics.ts`): every MCP tool call (outcome, latency, bytes, lint warnings), MCP client connects, files created, people's comment actions (create, reply, resolve, …; never the text), team account events (sign-ins, workspaces, joins, agent approvals, checkout and subscription status; no ids or emails), and one event per canvas connection with an anonymous random viewer id, time open and engaged time (visible tab, input in the last 2 minutes). File ids are hashed before they're written, and frame HTML is never recorded.

```sh
CF_ACCOUNT_ID=… CF_API_TOKEN=… npm run weekly   # token needs Account Analytics: Read + Workers Scripts: Read
```

## MCP tools

| tool | what it does |
| --- | --- |
| `create_file` | new file, returns its link |
| `get_file` | frames, tokens.css, and the foundations/styleguide frame |
| `get_frame` | one frame's HTML; with `#element`, that element's markup and path; its open comments |
| `start_frame` | claim a new or existing frame; the canvas shows the working state |
| `write_frame` | save a full HTML document; returns lint warnings |
| `update_tokens` | replace tokens.css |
| `release_frame` / `delete_frame` | give up a claim / move a frame to the trash (restorable for 30 days) |
| `get_comments` | comment threads for a comment, file, frame or element link: what each is pinned to (current markup), where, the viewer's device, every reply |
| `comment` | reply to or resolve a thread (comment link), or start one on a frame, element or the file |
| `show_design` | open the file as a live, clickable preview in the conversation (MCP Apps): step through flows, switch device and theme, pick elements to ask for changes |
| `preview` | app-only (`visibility: ["app"]`): the `show_design` view reads the file and renders frames through it |
| `write_notes` | replace a frame's markdown notes (`get_frame` returns them); needs `base_version` once notes exist, so people's edits aren't overwritten |

The server's `instructions` (in `src/mcp.ts`, `CONTRACT`) are the only design guidance, and they're structural on purpose.

## Canvas keys

Every control shows its key as a keycap. On narrower screens the toolbar drops the secondary caps first (theme, device, zoom), then all of them below 1380px; tooltips always name the key.

`L` select an element to copy its link (Shift-click to select more; a selected container includes everything inside it; Option-click for its parent) · `0`–`9` select a frame · `Tab`/`Shift+Tab` next/previous frame · `⌘C` (Ctrl+C) copy links to the selected elements (or the selected frame), unless text is highlighted · `Space`+drag or drag empty canvas to pan · pinch or ⌘/Ctrl+scroll to zoom · `Shift+1` fit · `Shift+0` 100% · `F` focus selected frame · `O` open the selected frame on its own page (`/f/<file>/<frame>/view`, in the current theme, or the viewer's own with Both on) to share as is · `I` embed the selected frame in Notion, Confluence or any page that takes an iframe: a read-only, live player of that frame and the frames it links to (`Shift+I` or Export → Embed this file embeds every screen instead, including ones added later), on a device and theme you pick, with a link that never reveals the file (Turn off makes it stop working everywhere; the player has `←` / `→` previous and next screen, `T` theme, `H` show links, Phone / Tablet / Laptop / Desktop with `[` and `]` (the device always fits inside the embed; narrow embeds move these into a ⋯ menu) and `F` full screen, with `F` or `Esc` to collapse; where the host doesn't allow full screen it opens a tab whose same button closes it) · `T` cycle light, dark and both · `[` / `]` previous / next device · `H` full height vs one screen · `D` device bezel (status bar, Dynamic Island, home indicator) · drag a frame's right or bottom edge to resize every frame to a custom size · `P` show every link between frames (a selected element always shows its own links; with `P` on, the selected frame's links stand out; click a line to focus just that link, again to follow it; Option-click a link in a frame to follow it) · `E` export the file as a zip (every frame as .html, tokens.css, an index.html to browse offline and a README.md to hand to another agent) · `Backspace` delete the selected frame · `⌘Z` (Ctrl+Z) bring back frames you deleted, newest first · `Shift+Backspace` the Trash: restore deleted frames, or delete the file · `N` notes: the selected frame's markdown notes, in a panel on the left that follows the selection. You and your agent both edit them (Enter or double-click to edit, ⌘Enter or Esc saves, Cancel discards); keep linked issues, behavior and states the screen can't show, decisions and open questions there. `[text](#<element id>)` links outline the element on hover and select it on click, and if someone saves while you're editing you choose whose version wins. Frames with notes say so next to their version · `C` comment: click an element in a frame (Option-click for its parent) or the canvas beside a frame to leave a comment, Enter posts, Shift+Enter adds a line, and ⌘Enter resolves (sending any reply first); the panel lists open and resolved threads, a click flies to one, and your name at the bottom is editable · `Esc` steps back: an open thread, then comment mode, then a focused line, then selected elements, then Select and Flows, then the frame.

## Preview keys (in chat)

`←` / `→` previous and next screen (or the screen menu) · clicking a link in a frame follows the flow · Phone / Tablet / Laptop / Desktop with `[` and `]` · `T` light and dark · `P` pick: click elements (again to unpick), type what should change, `Enter` sends it to the chat with their links, `Esc` clears the picks · `F` full screen where the host offers it · `O` open the screen (or the picked elements) on the canvas. On touch the same controls are buttons in the bar.

## On a phone

Under 820px wide the tools move to a dock at the bottom: **Move** (one finger pans anywhere, two pinch to zoom, tap a frame to select it), **Select** (tap an element to select it and copy its link; frames scroll), **Flows**, **Notes** (the page: the selected frame's notes as a sheet above the dock), **Comment** (the speech bubble, with the open count: tap an element to comment, threads open as a sheet above the dock), a `‹ 2/5 ›` stepper that fits one frame at a time (tap the count to fit all), and **View** (theme, device, bezel, full height, zoom, Export, Connect). On touch, the pick bar has buttons in place of the modifier keys: **Parent** (Option-click), **+ Add** (Shift-click), **Go →** (follow the selected link), **Copy** and clear. The selected frame's Open ↗, Embed and Copy link sit above it. **Share** sends the selection's, frame's or file's link through the share sheet. **Trash** (in View) deletes the selected frame and restores deleted ones.

## Team workspaces

The paid tier: $99/month per workspace, unlimited people and agents, 14 days free without a card. Free files at `/f/` are unchanged.

- **Sign-in.** People sign in at `/signin` with an emailed link (no passwords) and create workspaces at `/account`.
- **Private files.** A workspace's files live at `/w/<workspace>`, and `/w/<workspace>/f/<file>` opens only for signed-in members. The public `/f/` link form can't reach them, even with the file id.
- **People.** `/w/<workspace>/settings` has an invite link (`/join/<token>`; owners can replace or turn it off), an optional rule that anyone with the owner's email domain can join, and owner/member roles.
- **Agents.** Each workspace has its own MCP server, `/w/<workspace>/mcp` (the workspace page shows it with a Copy button). It uses OAuth the way MCP clients expect: the first call answers 401 pointing at `/.well-known/oauth-protected-resource/w/<workspace>/mcp`, the client registers itself at `/oauth/register`, and a member approves it on `/oauth/authorize`. The agent then works on that workspace's files as that member, with the same tools as `/mcp`, and loses access the moment they leave. It can't open public files or another workspace's, and `/mcp` points private links at the right server.
- **Billing.** Owners subscribe from the workspace's settings through Stripe Checkout (days left on the trial carry over), then manage the card, invoices and cancellation in Stripe's customer portal. Stripe reports back through the webhook at `/api/stripe/webhook`.
- **Read-only.** When the trial or subscription ends, nobody can change the workspace's files, people or agents. Everyone can still open, read and export them, and subscribing makes them editable again. A failed payment doesn't lock anything while Stripe retries.

## Not in the MVP yet

Auth on free files (file ids are unguessable capability URLs; anyone with a link can edit or comment; teams use a workspace for privacy) · a list of a workspace's connected agents to revoke one by one · an owner switch for embeds of private files · comment notifications, mentions and reactions · pasted images (R2) · screenshots for the agent · frame reordering on the canvas.

## License

[FSL-1.1-ALv2](LICENSE.md). Use, modify and self-host it for anything except a competing hosted service; each version becomes Apache 2.0 two years after it's released.
