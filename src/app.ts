/**
 * The in-chat preview: an MCP App (https://modelcontextprotocol.io/extensions/apps) that
 * Claude, ChatGPT and other hosts render under a show_design call. The view (web/preview.ts)
 * runs in the host's sandboxed iframe on the host's own origin, so it gets everything through
 * tool calls the host proxies to us (the app-only `preview` tool) and draws frames from srcdoc.
 * Hosts may block nested iframes from other sites, and srcdoc needs none.
 */
import type { Env } from "./index";
import type { DesignFile } from "./design-file";
import { renderForCanvas } from "./html";

export const PREVIEW_URI = "ui://divs-and-spans/preview.html";
export const APP_MIME = "text/html;profile=mcp-app";

/** What the preview needs to draw a file: frames in canvas order and the flows between them. */
export interface PreviewState {
  file: { id: string; name: string; link: string };
  /** The canvas socket for live updates; null for workspace files, whose socket needs a session cookie the host's iframe won't send. */
  socket: string | null;
  tokensVersion: number;
  frames: { id: string; name: string; version: number; width: number | null; status: string; link: string }[];
  flows: { from: string; element: string; to: string; toElement: string | null }[];
}

export async function previewState(stub: DurableObjectStub<DesignFile>, fileId: string, base: string, live: boolean): Promise<PreviewState> {
  const state = await stub.getState();
  const { flows } = await stub.getFlows();
  const frames = state.frames.filter((f) => f.hasContent);
  const ids = new Set(frames.map((f) => f.id));
  return {
    file: { id: fileId, name: state.name, link: `${base}/f/${fileId}` },
    socket: live ? `${base.replace(/^http/, "ws")}/api/files/${fileId}/ws` : null,
    tokensVersion: state.tokensVersion,
    frames: frames.map((f) => ({ id: f.id, name: f.name, version: f.version, width: f.width, status: f.status, link: `${base}/f/${fileId}/${f.id}` })),
    flows: flows.filter((f) => ids.has(f.from) && ids.has(f.to)).map((f) => ({ from: f.from, element: f.element, to: f.to, toElement: f.to_element ?? null })),
  };
}

/** The frame's own scripts never run (as on the canvas); the view's listeners still do. */
const SRCDOC_CSP = "script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export async function previewFrame(stub: DurableObjectStub<DesignFile>, frameId: string, theme: "light" | "dark") {
  const frame = await stub.getFrame(frameId);
  const tokens = await stub.getTokens();
  const html = await renderForCanvas(frame.html || "<!doctype html><html><head></head><body></body></html>", { tokensCss: tokens.css, theme, csp: SRCDOC_CSP });
  return { id: frame.id, version: frame.version, tokensVersion: tokens.version, theme, html };
}

/** public/preview.html with its stylesheet and script inlined: the host serves the view from its own origin, so nothing loads from ours. */
export async function previewHtml(env: Env, origin: string): Promise<string> {
  const asset = async (path: string) => {
    const res = await env.ASSETS.fetch(new Request(`${origin}${path}`));
    if (!res.ok) throw new Error(`Preview asset ${path} missing (${res.status}). Run npm run build:web.`);
    return res.text();
  };
  const [page, css, js] = await Promise.all([asset("/preview.html"), asset("/preview.css"), asset("/js/preview.js")]);
  return page
    .replace(/<link rel="stylesheet" href="\/preview\.css">/, () => `<style>${css}</style>`)
    .replace(/<script type="module" src="\/js\/preview\.js"><\/script>/, () => `<script type="module">${js.replace(/<\/script/gi, "<\\/script")}</script>`);
}

/** Origins the view may reach: our API for the live-update socket. Hosts that refuse it get polling instead. */
export function previewCsp(origin: string) {
  const ws = origin.replace(/^http/, "ws");
  return { connectDomains: [origin, ws], resourceDomains: [] as string[] };
}
