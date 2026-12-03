// The in-chat preview: an MCP App view that Claude, ChatGPT and other hosts render under a
// show_design call (src/app.ts serves it). It runs in the host's sandbox on the host's origin,
// so it reads the file through the app-only `preview` tool the host proxies to our server,
// draws each frame from srcdoc (no nested iframe from our origin, which hosts may block), and
// sends picked elements back to the conversation as a message with element links.
import { CHROME_CSS, CHROME_HTML } from "../src/chrome";
import { DEFAULT_BY_KIND, EMBED_SIZES, deviceById, embedSizeOf, kindForWidth, type Device, type EmbedSize } from "./devices";

interface PreviewFrame {
  id: string;
  name: string;
  version: number;
  width: number | null;
  status: string;
  link: string;
}
interface PreviewFlow {
  from: string;
  element: string;
  to: string;
  toElement: string | null;
}
interface PreviewState {
  file: { id: string; name: string; link: string };
  tokensVersion: number;
  frames: PreviewFrame[];
  flows: PreviewFlow[];
}
interface ShowResult extends PreviewState {
  start: string | null;
  focus: string[];
}
interface Rendered {
  id: string;
  version: number;
  tokensVersion: number;
  theme: Scheme;
  html: string;
}
type Scheme = "light" | "dark";
type DisplayMode = "inline" | "fullscreen" | "pip";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const stage = $("stage");
const fit = $("fit");
const screen = $("screen");
const message = $("message");
const live = $("live");
const frameSel = $<HTMLSelectElement>("frameSel");
const ask = $("ask");
const askText = $<HTMLTextAreaElement>("askText");
const picksEl = $("picks");

// ---------- host bridge (JSON-RPC over postMessage, MCP Apps 2026-01-26) ----------
const PROTOCOL = "2026-01-26";
let rpcId = 0;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
const post = (msg: object) => window.parent.postMessage({ jsonrpc: "2.0", ...msg }, "*");
function request<T = any>(method: string, params: object = {}, timeout = 30000): Promise<T> {
  const id = ++rpcId;
  post({ id, method, params });
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => pending.delete(id) && reject(new Error(`${method} timed out`)), timeout);
  });
}
const notify = (method: string, params: object = {}) => post({ method, params });

addEventListener("message", (e) => {
  if (e.source !== window.parent) return;
  const m = e.data;
  if (!m || m.jsonrpc !== "2.0") return;
  if (m.method === undefined && typeof m.id === "number") {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message ?? "Host error"));
    else p.resolve(m.result);
    return;
  }
  if (m.id !== undefined) {
    // requests from the host
    if (m.method === "ui/resource-teardown" || m.method === "ping") post({ id: m.id, result: {} });
    else post({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
    return;
  }
  onNotification(m.method, m.params ?? {});
});

interface HostContext {
  theme?: Scheme;
  displayMode?: DisplayMode;
  availableDisplayModes?: DisplayMode[];
  containerDimensions?: { height?: number; maxHeight?: number; width?: number; maxWidth?: number };
  styles?: { variables?: Record<string, string | undefined> };
  platform?: "web" | "desktop" | "mobile";
}
let host: HostContext = {};
let caps: { message?: object; updateModelContext?: object; openLinks?: object; serverTools?: object } = {};

function applyHost(ctx: HostContext) {
  host = { ...host, ...ctx };
  for (const [k, v] of Object.entries(ctx.styles?.variables ?? {})) if (v) document.documentElement.style.setProperty(k, v);
  if (ctx.theme) {
    document.documentElement.dataset.scheme = ctx.theme;
    if (!schemeChosen && ctx.theme !== scheme) setScheme(ctx.theme, false);
  }
  document.documentElement.dataset.mode = host.displayMode ?? "inline";
  $("expandBtn").hidden = !host.availableDisplayModes?.includes("fullscreen");
  $("expandBtn").setAttribute("aria-pressed", String(host.displayMode === "fullscreen"));
  layout();
}

function onNotification(method: string, params: any) {
  if (method === "ui/notifications/tool-input") {
    const link = params.arguments?.link;
    if (typeof link === "string" && !fileLink) fileLink = link;
  } else if (method === "ui/notifications/tool-result") {
    const s = params.structuredContent as ShowResult | undefined;
    if (params.isError || !s?.file) {
      const text = params.content?.find((c: any) => c.type === "text")?.text;
      return showMessage("Couldn't open this design", text ?? "The link may be wrong, or the file was deleted.");
    }
    start(s);
  } else if (method === "ui/notifications/tool-cancelled") {
    if (!state) showMessage("Cancelled", "The preview wasn't opened.");
  } else if (method === "ui/notifications/host-context-changed") {
    applyHost(params);
  }
}

async function callPreview(args: { frame?: string; theme?: Scheme }): Promise<{ state: PreviewState; frame?: Rendered }> {
  const res = await request("tools/call", { name: "preview", arguments: { link: fileLink, ...args } });
  if (res?.isError || !res?.structuredContent?.state) {
    throw new Error(res?.content?.find((c: any) => c.type === "text")?.text ?? "The preview couldn't read the file.");
  }
  return res.structuredContent;
}

// ---------- state ----------
let fileLink = "";
let state: PreviewState | null = null;
let current = "";
let scheme: Scheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
let schemeChosen = false;
let device: Device = deviceById("laptop")!;
const sizeDevices = Object.fromEntries(EMBED_SIZES.map((s) => [s.id, deviceById(s.fallback)!])) as Record<EmbedSize, Device>;
let pendingFocus: string[] = [];
let pendingElement: string | null = null;
const frameById = (id: string) => state?.frames.find((f) => f.id === id);
const index = () => state?.frames.findIndex((f) => f.id === current) ?? -1;

const chromeStyle = document.createElement("style");
chromeStyle.textContent = CHROME_CSS;
document.head.prepend(chromeStyle);
screen.innerHTML = CHROME_HTML;

function start(s: ShowResult) {
  const first = !state;
  state = { file: s.file, tokensVersion: s.tokensVersion, frames: s.frames, flows: s.flows };
  fileLink = s.file.link;
  if (!first) return void refreshed();
  const startFrame = (s.start && frameById(s.start)) || state.frames[0];
  // a frame pinned to a width opens on that kind of device; responsive ones on a laptop, or a phone in a narrow chat
  const w = startFrame?.width;
  const narrow = (host.containerDimensions?.width ?? host.containerDimensions?.maxWidth ?? innerWidth) < 520 || host.platform === "mobile";
  device = w ? deviceById(DEFAULT_BY_KIND[kindForWidth(w)])! : deviceById(narrow ? "iphone-pro" : "laptop")!;
  sizeDevices[embedSizeOf(device)] = device;
  renderSizes();
  pendingFocus = s.focus ?? [];
  if (!startFrame) return showMessage("Nothing to show yet", "This file has no screens with content yet.");
  go(startFrame.id);
  connect();
}

// ---------- layout ----------
const CAP = 600;
let lastHeight = 0;
function layout() {
  const d = device;
  const chrome = d.radius > 0;
  screen.classList.toggle("device", chrome);
  screen.dataset.kind = d.kind;
  screen.dataset.cutout = d.cutout ?? "";
  screen.dataset.scheme = scheme;
  screen.style.setProperty("--radius", `${d.radius}px`);
  screen.style.setProperty("--safe-top", `${d.safeTop}px`);
  screen.style.setProperty("--safe-bottom", `${d.safeBottom}px`);
  screen.style.width = `${d.w}px`;
  screen.style.height = `${d.h}px`;
  const bezel = chrome ? (d.kind === "tablet" ? 18 : 12) + 1.5 : 0;
  const pad = 12;
  const full = host.displayMode === "fullscreen";
  const width = stage.clientWidth || innerWidth;
  let height: number;
  if (full) {
    height = stage.clientHeight;
    stage.style.height = "";
  } else {
    // inline: as tall as the device needs at this width, within what the host allows
    const chromeH = $("bar").offsetHeight + (ask.hidden ? 0 : ask.offsetHeight);
    const max = Math.min(CAP, (host.containerDimensions?.maxHeight ?? Infinity) - chromeH);
    const s = Math.min(1, (width - pad * 2) / (d.w + bezel * 2), (max - pad * 2) / (d.h + bezel * 2));
    height = Math.round((d.h + bezel * 2) * s + pad * 2);
    stage.style.height = `${height}px`;
  }
  const s = Math.min(1, (width - pad * 2) / (d.w + bezel * 2), (height - pad * 2) / (d.h + bezel * 2));
  fit.style.width = `${(d.w + bezel * 2) * s}px`;
  fit.style.height = `${(d.h + bezel * 2) * s}px`;
  screen.style.left = screen.style.top = `${bezel * s}px`;
  screen.style.transform = `scale(${s})`;
  if (!full) {
    const total = document.body.scrollHeight;
    if (total !== lastHeight) {
      lastHeight = total;
      notify("ui/notifications/size-changed", { height: total });
    }
  }
}
new ResizeObserver(() => layout()).observe(document.body);

// ---------- frames ----------
const FRAME_CSS = `
[data-ds-hot] { cursor: pointer; }
html[data-ds-hints] [data-ds-hot] {
  outline: 2px solid rgb(79 70 229 / 0.7) !important;
  outline-offset: 2px;
  background-color: rgb(79 70 229 / 0.1) !important;
}
html[data-ds-picking], html[data-ds-picking] * { cursor: crosshair !important; }
[data-ds-hover] { outline: 2px dashed rgb(79 70 229 / 0.9) !important; outline-offset: 1px; }
[data-ds-picked] { outline: 2px solid rgb(79 70 229) !important; outline-offset: 2px; }
[data-ds-focus] { outline: 3px solid rgb(245 158 11) !important; outline-offset: 2px; transition: outline-color 0.6s; }
`;

const cache = new Map<string, string>();
const keyOf = (f: PreviewFrame) => `${f.id}:${f.version}:${state!.tokensVersion}:${scheme}`;
let shownKey = "";
let loadSeq = 0;

/** Render a frame behind the current one and swap on load, so live updates don't flash. */
async function load(id: string, keepScroll = false) {
  const f = frameById(id);
  if (!f || !state) return;
  const key = keyOf(f);
  if (key === shownKey) return;
  const seq = ++loadSeq;
  let html = cache.get(key);
  if (!html) {
    try {
      const res = await callPreview({ frame: id, theme: scheme });
      if (res.frame) {
        html = res.frame.html;
        cache.set(`${id}:${res.frame.version}:${res.frame.tokensVersion}:${res.frame.theme}`, html);
      }
      state = res.state;
      renderBar();
    } catch (e) {
      if (seq === loadSeq) showMessage("Couldn't load this screen", (e as Error).message);
      return;
    }
  }
  if (seq !== loadSeq || html === undefined) return;
  const old = screen.querySelector<HTMLIFrameElement>("iframe:not([data-loading])");
  screen.querySelectorAll("iframe[data-loading]").forEach((n) => n.remove());
  const scroll = keepScroll && old?.dataset.frame === id ? old.contentWindow?.scrollY ?? 0 : 0;
  const next = document.createElement("iframe");
  // same origin so the view can listen and highlight; srcdoc's own CSP (script-src 'none') keeps the frame's scripts off
  next.setAttribute("sandbox", "allow-same-origin allow-scripts");
  next.title = f.name;
  next.dataset.frame = id;
  next.dataset.loading = "";
  next.style.colorScheme = scheme;
  next.addEventListener("load", () => {
    instrument(next, id);
    delete next.dataset.loading;
    old?.remove();
    shownKey = key;
    message.hidden = true;
    fit.hidden = false;
    if (scroll) next.contentWindow?.scrollTo(0, scroll);
    const doc = next.contentDocument;
    if (doc && pendingElement) {
      doc.querySelector(`[data-ds="${CSS.escape(pendingElement)}"]`)?.scrollIntoView({ block: "center" });
      pendingElement = null;
    }
    if (doc && pendingFocus.length) {
      const els = pendingFocus.map((p) => doc.querySelector(`[data-ds="${CSS.escape(p)}"]`)).filter(Boolean) as Element[];
      els[0]?.scrollIntoView({ block: "center" });
      els.forEach((el) => el.setAttribute("data-ds-focus", ""));
      setTimeout(() => els.forEach((el) => el.removeAttribute("data-ds-focus")), 2500);
      pendingFocus = [];
    }
  }, { once: true });
  next.srcdoc = html;
  screen.prepend(next);
}

function instrument(iframe: HTMLIFrameElement, frameId: string) {
  const doc = iframe.contentDocument;
  if (!doc || !state) return;
  const style = doc.createElement("style");
  style.textContent = FRAME_CSS;
  (doc.head || doc.documentElement).append(style);
  applySafeArea(doc);
  doc.documentElement.toggleAttribute("data-ds-picking", picking);
  // picks survive live rewrites as long as their elements do
  if (pickFrame === frameId) {
    for (const id of [...picks.keys()]) {
      const el = doc.querySelector(`[data-ds="${CSS.escape(id)}"]`);
      if (el) el.setAttribute("data-ds-picked", "");
      else picks.delete(id);
    }
    renderPicks();
  }
  const out = new Map<string, PreviewFlow>();
  for (const fl of state.flows) {
    if (fl.from !== frameId || !frameById(fl.to)) continue;
    out.set(fl.element, fl);
    doc.querySelector(`[data-ds="${CSS.escape(fl.element)}"]`)?.setAttribute("data-ds-hot", "");
  }
  let hovered: Element | null = null;
  doc.addEventListener("mouseover", (e) => {
    if (!picking) return;
    const el = (e.target as Element).closest?.("[data-ds]") ?? null;
    if (el === hovered) return;
    hovered?.removeAttribute("data-ds-hover");
    hovered = el;
    el?.setAttribute("data-ds-hover", "");
  });
  doc.addEventListener("mouseleave", () => (hovered?.removeAttribute("data-ds-hover"), (hovered = null)));
  doc.addEventListener("click", (e) => {
    e.preventDefault(); // designs are static: only flows navigate
    if (picking) {
      const el = (e.target as Element).closest?.("[data-ds]");
      if (el) togglePick(frameId, el);
      return;
    }
    const hot = (e.target as Element).closest?.("[data-ds-hot]");
    const fl = hot && out.get(hot.getAttribute("data-ds")!);
    if (fl) go(fl.to, fl.toElement);
    else flashHints(doc);
  }, true);
  doc.addEventListener("submit", (e) => e.preventDefault(), true);
  doc.addEventListener("keydown", onKey);
}

function applySafeArea(doc: Document) {
  let style = doc.querySelector<HTMLStyleElement>("style[data-ds-device]");
  if (!style) {
    style = doc.createElement("style");
    style.setAttribute("data-ds-device", "");
    (doc.head || doc.documentElement).append(style);
  }
  const chrome = device.radius > 0;
  style.textContent = `:root { --ds-safe-top: ${chrome ? device.safeTop : 0}px; --ds-safe-bottom: ${chrome ? device.safeBottom : 0}px; }`;
}

let flashTimer = 0;
function flashHints(doc: Document) {
  if (!doc.querySelector("[data-ds-hot]")) return;
  doc.documentElement.setAttribute("data-ds-hints", "");
  clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => doc.documentElement.removeAttribute("data-ds-hints"), 700);
}
const frameDoc = () => screen.querySelector<HTMLIFrameElement>("iframe:not([data-loading])")?.contentDocument ?? null;

function go(id: string, element: string | null = null) {
  if (!frameById(id)) return;
  if (id !== current && pickFrame && pickFrame !== id) clearPicks();
  current = id;
  pendingElement = element;
  load(id);
  renderBar();
  shareView();
}
function step(by: number) {
  const next = state?.frames[index() + by];
  if (next) go(next.id);
}

function renderBar() {
  if (!state) return;
  const n = state.frames.length;
  const opts = state.frames.map((f) => `${f.id}\u0000${f.name}`).join("\u0001");
  if (frameSel.dataset.opts !== opts) {
    frameSel.dataset.opts = opts;
    frameSel.replaceChildren(...state.frames.map((f) => new Option(f.name, f.id)));
  }
  frameSel.value = current;
  $("frameCount").textContent = n > 1 ? `${index() + 1} / ${n}` : "";
  $<HTMLButtonElement>("backBtn").disabled = index() <= 0;
  $<HTMLButtonElement>("fwdBtn").disabled = index() < 0 || index() >= n - 1;
  $("backBtn").hidden = $("fwdBtn").hidden = n < 2;
  const working = frameById(current)?.status === "working";
  live.classList.toggle("busy", working);
  live.lastChild!.textContent = working ? "Agent is working on this screen" : socketOpen ? "Live" : "Updates every few seconds";
}

function showMessage(title: string, text: string) {
  fit.hidden = true;
  message.hidden = false;
  message.innerHTML = `<b></b><span></span>`;
  message.querySelector("b")!.textContent = title;
  message.querySelector("span")!.textContent = text;
  layout();
}

// ---------- device + theme ----------
const sizesEl = $("sizes");
sizesEl.innerHTML = EMBED_SIZES.map(
  (s) => `<button class="btn icon" role="radio" data-size="${s.id}" title="${s.label} ([ and ] step)" aria-label="${s.label}"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">${s.icon}</svg></button>`,
).join("");
function renderSizes() {
  const on = embedSizeOf(device);
  sizesEl.querySelectorAll<HTMLElement>("[data-size]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.size === on)));
}
function setSize(id: EmbedSize) {
  device = sizeDevices[id];
  layout();
  renderSizes();
  screen.querySelectorAll("iframe").forEach((f) => f.contentDocument && applySafeArea(f.contentDocument));
  shareView();
}
function stepSize(by: number) {
  const i = EMBED_SIZES.findIndex((s) => s.id === embedSizeOf(device));
  const next = EMBED_SIZES[Math.max(0, Math.min(EMBED_SIZES.length - 1, i + by))];
  if (next) setSize(next.id);
}
sizesEl.addEventListener("click", (e) => {
  const id = (e.target as Element).closest<HTMLElement>("[data-size]")?.dataset.size as EmbedSize | undefined;
  if (id) setSize(id);
});
function setScheme(next: Scheme, chosen = true) {
  scheme = next;
  schemeChosen ||= chosen;
  layout();
  if (current) load(current, true);
  if (chosen) shareView();
}

// ---------- picking ----------
let picking = false;
let pickFrame: string | null = null;
const picks = new Map<string, { tag: string; text: string }>();

function setPicking(on: boolean) {
  picking = on;
  document.documentElement.toggleAttribute("data-picking", on);
  $("pickBtn").setAttribute("aria-pressed", String(on));
  screen.querySelectorAll("iframe").forEach((f) => {
    const doc = f.contentDocument;
    doc?.documentElement.toggleAttribute("data-ds-picking", on);
    if (!on) doc?.querySelectorAll("[data-ds-hover]").forEach((el) => el.removeAttribute("data-ds-hover"));
  });
}
function togglePick(frameId: string, el: Element) {
  const id = el.getAttribute("data-ds")!;
  if (pickFrame !== frameId) clearPicks();
  pickFrame = frameId;
  if (picks.has(id)) {
    picks.delete(id);
    el.removeAttribute("data-ds-picked");
  } else {
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    picks.set(id, { tag: el.tagName.toLowerCase(), text: text.length > 60 ? `${text.slice(0, 59)}…` : text });
    el.setAttribute("data-ds-picked", "");
  }
  renderPicks();
  askText.focus();
}
function clearPicks() {
  picks.clear();
  pickFrame = null;
  frameDoc()?.querySelectorAll("[data-ds-picked]").forEach((el) => el.removeAttribute("data-ds-picked"));
  renderPicks();
}
function renderPicks() {
  picksEl.replaceChildren(
    ...[...picks].map(([id, p]) => {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.innerHTML = `<code></code><span></span><button type="button" aria-label="Remove">×</button>`;
      chip.querySelector("code")!.textContent = `<${p.tag}>`;
      chip.querySelector("span")!.textContent = p.text;
      chip.title = id;
      chip.querySelector("button")!.addEventListener("click", () => {
        picks.delete(id);
        frameDoc()?.querySelector(`[data-ds="${CSS.escape(id)}"]`)?.removeAttribute("data-ds-picked");
        renderPicks();
      });
      return chip;
    }),
  );
  const show = picks.size > 0;
  if (ask.hidden === show) {
    ask.hidden = !show;
    $("fallback").hidden = true;
  }
  layout();
}
const pickedLink = () => {
  const f = pickFrame && frameById(pickFrame);
  return f ? `${f.link}#${[...picks.keys()].join(",")}` : "";
};

async function send() {
  const f = pickFrame && frameById(pickFrame);
  if (!f || !picks.size) return;
  const link = pickedLink();
  const what = askText.value.trim();
  const list = [...picks.values()].map((p) => `- <${p.tag}>${p.text ? ` “${p.text}”` : ""}`).join("\n");
  const text = `${what || "Take a look at this."}\n\n${f.name}: ${link}\n${list}`;
  let sent = false;
  if (caps.message) {
    try {
      const res = await request("ui/message", { role: "user", content: [{ type: "text", text }] });
      sent = !res?.isError;
    } catch {}
  }
  if (!sent) {
    $("fallback").hidden = false;
    const input = $<HTMLInputElement>("fallbackLink");
    input.value = `${what ? `${what} ` : ""}${link}`;
    input.select();
    layout();
    return;
  }
  askText.value = "";
  clearPicks();
  setPicking(false);
}
$("sendBtn").addEventListener("click", send);
askText.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  } else if (e.key === "Escape") {
    e.preventDefault();
    clearPicks();
    askText.blur();
  }
});
askText.addEventListener("input", () => {
  askText.style.height = "auto";
  askText.style.height = `${Math.min(96, askText.scrollHeight + 2)}px`;
  layout();
});
$("clearBtn").addEventListener("click", clearPicks);

// ---------- telling the agent what's on screen ----------
let shareTimer = 0;
function shareView() {
  if (!caps.updateModelContext || !state) return;
  clearTimeout(shareTimer);
  shareTimer = window.setTimeout(() => {
    const f = frameById(current);
    if (!f) return;
    const text = `In the Divs & Spans preview the person is looking at “${f.name}” (${f.link}) on ${device.name}, ${scheme} theme.`;
    request("ui/update-model-context", { content: [{ type: "text", text }] }).catch(() => {});
  }, 600);
}

// ---------- live updates ----------
let socketOpen = false;
let pollTimer = 0;
let lastChange = Date.now();
async function refresh() {
  if (!fileLink) return;
  try {
    const res = await callPreview({});
    const before = JSON.stringify(state);
    state = res.state;
    if (JSON.stringify(state) !== before) lastChange = Date.now();
    refreshed();
  } catch (e) {
    showMessage("Couldn't refresh this design", (e as Error).message);
  }
}
function refreshed() {
  if (!state) return;
  if (!state.frames.length) return showMessage("Nothing to show yet", "This file has no screens with content yet.");
  if (!frameById(current)) return go(state.frames[0].id);
  load(current, true);
  renderBar();
}
/** The canvas's own socket says when anything changed. Hosts that don't allow it (connect-src) get polling. */
function connect() {
  if (!state) return;
  const origin = new URL(state.file.link).origin.replace(/^http/, "ws");
  let ws: WebSocket;
  try {
    ws = new WebSocket(`${origin}/api/files/${state.file.id}/ws`);
  } catch {
    return poll();
  }
  let ping = 0;
  let debounce = 0;
  ws.addEventListener("open", () => {
    socketOpen = true;
    live.hidden = false;
    renderBar();
    ping = window.setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 25000);
  });
  ws.addEventListener("message", (e) => {
    if (e.data === "pong") return;
    clearTimeout(debounce);
    debounce = window.setTimeout(refresh, 250);
  });
  ws.addEventListener("close", () => {
    clearInterval(ping);
    const was = socketOpen;
    socketOpen = false;
    if (was) setTimeout(() => (connect(), refresh()), 2000);
    else poll();
  });
}
function poll() {
  live.hidden = false;
  renderBar();
  clearTimeout(pollTimer);
  // every 3s while things change, easing off to 15s when they don't
  const quiet = Date.now() - lastChange > 120000;
  pollTimer = window.setTimeout(async () => {
    if (document.visibilityState === "visible") await refresh();
    poll();
  }, quiet ? 15000 : 3000);
}

// ---------- controls ----------
async function toggleFullscreen() {
  if (!host.availableDisplayModes?.includes("fullscreen")) return;
  const mode = host.displayMode === "fullscreen" ? "inline" : "fullscreen";
  try {
    const res = await request("ui/request-display-mode", { mode });
    applyHost({ displayMode: res?.mode ?? mode });
  } catch {}
}
function openCanvas() {
  const f = frameById(current);
  const url = picks.size && pickFrame === current ? pickedLink() : f?.link ?? state?.file.link;
  if (!url) return;
  if (caps.openLinks) request("ui/open-link", { url }).catch(() => window.open(url, "_blank", "noopener"));
  else window.open(url, "_blank", "noopener");
}

function onKey(e: KeyboardEvent) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target as HTMLElement | null;
  if (t?.closest?.("input, textarea, select, [contenteditable]")) return;
  if (e.key === "ArrowLeft") step(-1);
  else if (e.key === "ArrowRight") step(1);
  else if (e.key === "t" || e.key === "T") setScheme(scheme === "dark" ? "light" : "dark");
  else if (e.key === "p" || e.key === "P") setPicking(!picking);
  else if (e.key === "f" || e.key === "F") toggleFullscreen();
  else if (e.key === "o" || e.key === "O") openCanvas();
  else if (e.key === "[" || e.key === "]") stepSize(e.key === "]" ? 1 : -1);
  else if (e.key === "Escape" && picks.size) clearPicks();
  else if (e.key === "Escape" && picking) setPicking(false);
  else return;
  e.preventDefault();
}
addEventListener("keydown", onKey);
$("backBtn").addEventListener("click", () => step(-1));
$("fwdBtn").addEventListener("click", () => step(1));
frameSel.addEventListener("change", () => go(frameSel.value));
$("themeBtn").addEventListener("click", () => setScheme(scheme === "dark" ? "light" : "dark"));
$("pickBtn").addEventListener("click", () => setPicking(!picking));
$("expandBtn").addEventListener("click", toggleFullscreen);
$("openBtn").addEventListener("click", openCanvas);

// ---------- start ----------
fit.hidden = true;
renderSizes();
layout();
request("ui/initialize", {
  appInfo: { name: "divs-and-spans-preview", version: "1.0.0" },
  appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
  protocolVersion: PROTOCOL,
})
  .then((res) => {
    caps = res?.hostCapabilities ?? {};
    applyHost(res?.hostContext ?? {});
    notify("ui/notifications/initialized");
  })
  .catch(() => showMessage("This chat can't show the preview", "Open the design from the link in the reply instead."));
