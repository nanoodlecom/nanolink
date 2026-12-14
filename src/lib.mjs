import { BRAND_FONTS } from "./brand-fonts.mjs";
import { CONNECTOR_IMAGE, SHORT_LINK, WORDMARK } from "./brand-images.mjs";
// Pure logic for the nanolink worker: validation, slugs, escaping, card
// metadata, and HTML pages. No I/O, no state — everything here runs
// unmodified in plain Node (>= 20, where crypto.subtle, atob, and
// DecompressionStream are globals) and in Cloudflare Workers.

/** Hard ceiling on stored URL length (128 KiB). */
export const MAX_URL_LENGTH = 131072;

/** Slugs are the first 8 chars of base64url(SHA-256(url)). */
export const SLUG_LENGTH = 8;

/** What a valid slug looks like (base64url alphabet, fixed length). */
export const SLUG_RE = /^[A-Za-z0-9_-]{8}$/;

/** Only these exact origins may be shortened. */
export const ALLOWED_ORIGINS = Object.freeze([
  "https://nanoodle.com",
  "https://www.nanoodle.com",
]);

/**
 * Decide whether `url` is allowed as a shorten target.
 * Parses with `new URL` and compares origin + protocol exactly — a prefix
 * check would wave through "https://nanoodle.com.evil.tld/…" or
 * "https://nanoodle.com@evil.tld/…"; this does not.
 *
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function validateTarget(url) {
  if (typeof url !== "string") {
    return { ok: false, reason: "url must be a string" };
  }
  if (url.length > MAX_URL_LENGTH) {
    return { ok: false, reason: `url must be at most ${MAX_URL_LENGTH} characters` };
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: "url must be a valid absolute URL" };
  }
  if (parsed.protocol !== "https:" || !ALLOWED_ORIGINS.includes(parsed.origin)) {
    return { ok: false, reason: "url must be on https://nanoodle.com" };
  }
  return { ok: true };
}

/**
 * Deterministic slug: first 8 chars of base64url(SHA-256(url)).
 * Same URL → same slug, always — so re-shortening a link never stores a
 * second copy and never mints a second short URL.
 */
export async function slugFor(url) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url));
  const bytes = new Uint8Array(digest);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64url = btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return b64url.slice(0, SLUG_LENGTH);
}

/** Escape a string for HTML text and attribute contexts. */
export function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);
}

/**
 * Escape a string for embedding inside a JS string literal in an inline
 * <script>. Uses uniform \uXXXX escapes so quotes, backslashes, `</script>`
 * sequences, and the U+2028/U+2029 line terminators are all inert.
 */
export function escapeJsString(s) {
  return s.replace(/[\\'"<>\u0000-\u001f\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

// --- link-preview card metadata ---------------------------------------------
//
// nanoodle share links carry the whole workflow in the URL fragment:
//   #g=  base64url(gzip(graph JSON))      #j=  base64url(graph JSON)
//   #a=  base64url(gzip(app JSON))        #a=u base64url(app JSON)
// At store time we best-effort decode that fragment to derive a human title
// for Open Graph / Twitter cards. Every failure path returns null — a
// malformed fragment must never break link creation, it just gets the
// generic card.

/** Fixed brand line used as og:description on every card. */
export const CARD_DESC =
  "Open this shared nanoodle workflow or app in your browser. Anyone with the link can see what was shared.";

// Older stored records claimed that shortening never uploads anything.
// Refresh that one stock line at read time, leaving the records untouched.
const OLD_CARD_DESC =
  "A visual AI workflow — opens in your browser, runs on your own NanoGPT key. Nothing is uploaded.";

/** og:title when the fragment can't be decoded (or there is none). */
export const GENERIC_TITLE = "A nanoodle workflow";

/** nanoodle.com's social card image (1200×630 — large-format). */
export const CARD_IMAGE = "https://nanoodle.com/og-card.png";

/** Required pixel size for an uploaded per-link card (the OG large format). */
export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;

/** Hard ceiling on an uploaded card PNG (decoded bytes). */
export const MAX_CARD_BYTES = 200 * 1024;

/** Full JSON transport ceiling, including worst-case escaped URLs. */
export const MAX_REQUEST_BYTES = MAX_URL_LENGTH * 6 + Math.ceil(MAX_CARD_BYTES / 3) * 4 + 4096;

/** KV key holding the card PNG for a slug. ":" is outside the slug alphabet,
 *  so these keys can never collide with slug records. */
export function cardKey(slug) {
  return `img:${slug}`;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Validate a client-rendered card image (base64-encoded PNG). Strict on
 * purpose: exact PNG magic, exact IHDR 1200×630, hard byte ceiling — the
 * endpoint is unauthenticated, so anything looser turns KV into a free
 * image host.
 *
 * @returns {{ok: true, bytes: Uint8Array} | {ok: false, reason: string}}
 */
export function validateCard(b64) {
  if (typeof b64 !== "string") {
    return { ok: false, reason: "card must be a base64 string" };
  }
  // 4/3 base64 expansion plus padding slack — rejects oversized payloads
  // before spending time decoding them.
  if (b64.length > Math.ceil(MAX_CARD_BYTES / 3) * 4 + 4) {
    return { ok: false, reason: `card must be at most ${MAX_CARD_BYTES} bytes` };
  }
  let bytes;
  try {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    return { ok: false, reason: "card must be valid base64" };
  }
  if (bytes.length > MAX_CARD_BYTES) {
    return { ok: false, reason: `card must be at most ${MAX_CARD_BYTES} bytes` };
  }
  // A PNG opens with the 8-byte signature followed immediately by the IHDR
  // chunk: length(4) "IHDR"(4) width(4) height(4) — so 24 bytes in, the
  // dimensions are right there.
  if (bytes.length < 33 || !PNG_MAGIC.every((b, i) => bytes[i] === b)) {
    return { ok: false, reason: "card must be a PNG" };
  }
  if (String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]) !== "IHDR") {
    return { ok: false, reason: "card must be a PNG" };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = view.getUint32(16);
  const h = view.getUint32(20);
  if (w !== CARD_WIDTH || h !== CARD_HEIGHT) {
    return { ok: false, reason: `card must be ${CARD_WIDTH}×${CARD_HEIGHT}` };
  }
  return { ok: true, bytes };
}

/** Longest og:title we emit. */
export const MAX_TITLE_LENGTH = 70;

/** Decompressed-size ceiling for gunzip — a stored URL is ≤128 KiB, but a
 *  crafted gzip bomb inside it could expand far beyond that. */
const MAX_INFLATED_BYTES = 4 * 1024 * 1024;

/** base64url → bytes (mirror of the nanoodle editor's b64urlToBytes). */
export function b64urlToBytes(s) {
  s = s.replaceAll("-", "+").replaceAll("_", "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * gunzip → string via DecompressionStream (a global in Workers and Node ≥ 18).
 * Reads incrementally and throws past `maxBytes` so a gzip bomb can't balloon
 * worker memory.
 */
export async function gunzip(bytes, maxBytes = MAX_INFLATED_BYTES) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("decompressed payload too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(out);
}

function capTitle(s) {
  s = s.trim().replace(/\s+/g, " ");
  if (!s) return null;
  return s.length > MAX_TITLE_LENGTH ? s.slice(0, MAX_TITLE_LENGTH - 1) + "…" : s;
}

/**
 * "text → llm → image" from a graph's node types, in topological-ish order
 * (Kahn over links, source nodes first; nodes in cycles or with dangling
 * links are appended in declaration order). Simple and safe beats perfect —
 * this is a card title, not an execution plan. Returns null for no nodes.
 */
export function graphChainTitle(graph) {
  const nodes = (Array.isArray(graph?.nodes) ? graph.nodes : [])
    .filter((n) => n && typeof n.id === "string" && typeof n.type === "string" && n.type !== "comment");
  if (!nodes.length) return null;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  const outs = new Map(nodes.map((n) => [n.id, []]));
  for (const l of Array.isArray(graph.links) ? graph.links : []) {
    const from = l?.from?.node, to = l?.to?.node;
    if (!byId.has(from) || !byId.has(to)) continue;
    indeg.set(to, indeg.get(to) + 1);
    outs.get(from).push(to);
  }
  const queue = nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  const seen = new Set();
  const order = [];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const id = queue[cursor];
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    for (const to of outs.get(id)) {
      indeg.set(to, indeg.get(to) - 1);
      if (indeg.get(to) <= 0) queue.push(to);
    }
  }
  for (const n of nodes) if (!seen.has(n.id)) order.push(n.id); // cycle leftovers
  return capTitle(order.map((id) => byId.get(id).type).join(" → "));
}

/** Title for an #a= app payload: its `name` field (files-less shares carry
 *  the app title there), else the <title> of the packed index.html, else the
 *  node-type chain of its graph. */
function appTitle(app) {
  if (typeof app?.name === "string") {
    const t = capTitle(app.name);
    if (t) return t;
  }
  const html = app?.files?.["index.html"];
  if (typeof html === "string") {
    const m = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    const t = m && capTitle(m[1]);
    if (t) return t;
  }
  return graphChainTitle(app?.graph);
}

/**
 * Best-effort card metadata for a nanoodle share URL.
 * Returns {title, desc} or null (→ generic card). NEVER throws: any
 * malformed, truncated, oversized, or hostile fragment resolves to null.
 */
export async function deriveCardMeta(url) {
  try {
    const hash = new URL(url).hash;
    let title = null;
    let m;
    if ((m = hash.match(/^#([gj])=(.+)$/))) {
      // #g= gzip / #j= plain graph JSON
      const bytes = b64urlToBytes(m[2]);
      const json = m[1] === "g" ? await gunzip(bytes) : new TextDecoder().decode(bytes);
      title = graphChainTitle(JSON.parse(json));
    } else if ((m = hash.match(/^#a=(u?)(.+)$/))) {
      // #a= gzip / #a=u plain app JSON
      const bytes = b64urlToBytes(m[2]);
      const json = m[1] ? new TextDecoder().decode(bytes) : await gunzip(bytes);
      title = appTitle(JSON.parse(json));
    }
    return title ? { title, desc: CARD_DESC } : null;
  } catch {
    return null;
  }
}

// --- KV record shape ----------------------------------------------------------
//
// v3 adds an optional `img: true` flag (a card PNG exists at img:<slug>);
// v2 stores a JSON object per slug; v1 stored the bare URL string. Reads
// accept all three forever — existing links keep working.

/** Serialize a record for KV. `img` marks that a card PNG is stored. */
export function packRecord(url, meta, img = false) {
  const rec = { url, title: meta?.title ?? null, desc: meta?.desc ?? null };
  if (img) rec.img = true;
  return JSON.stringify(rec);
}

/**
 * Parse a KV value into {url, title, desc, img}. Handles the v2/v3 JSON
 * shape and legacy v1 values, which were the plain URL string (always
 * "https://…", never "{…", so the two are unambiguous).
 */
export function parseRecord(raw) {
  if (typeof raw === "string" && raw.startsWith("{")) {
    try {
      const rec = JSON.parse(raw);
      if (rec && typeof rec.url === "string") {
        return {
          url: rec.url,
          title: typeof rec.title === "string" ? rec.title : null,
          desc: typeof rec.desc === "string" ? rec.desc : null,
          img: rec.img === true,
        };
      }
    } catch { /* fall through to legacy */ }
  }
  return { url: raw, title: null, desc: null, img: false };
}

/**
 * The one intentional inline script on the bounce page. Factored out so the
 * worker can compute a CSP sha256 hash over the *exact* source that
 * bouncePage emits — the hash allowlists this script and nothing else, so
 * even a hypothetical escaping bug could not execute injected script.
 */
export function bounceScript(url) {
  return `location.replace("${escapeJsString(url)}");`;
}

/**
 * CSP source expression ('sha256-…', standard base64) for an inline script.
 */
export async function inlineScriptHash(source) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  let bin = "";
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return `'sha256-${btoa(bin)}'`;
}

// All illustration, icon and type assets are local. Opening a short link
// never requires a request to a separate asset or font host.
const CONNECTOR = `<link rel="icon" type="image/png" href="${CONNECTOR_IMAGE}">`;
const SIGNATURE = `<div class="signature">
  <img width="28" height="28" src="${CONNECTOR_IMAGE}" alt="">
  <img width="110" height="19" src="${WORDMARK}" alt="nanoodle">
  <span>nanolink</span>
</div>`;

const PAGE_CSS = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; min-height: 100svh; display: grid; place-items: center;
    padding: clamp(1rem,5vw,3rem); grid-template-columns: minmax(0,1fr); overflow-wrap: anywhere;
    font: 1rem/1.65 Manrope, system-ui, sans-serif;
    background: #0b0d12; color: #eef1f7;
  }
  main { width: min(100%,38rem); min-width: 0; }
  h1 { margin: 0; font: 400 clamp(1.7rem,8.6vw,3.25rem)/1.08 Righteous,system-ui,sans-serif; }
  p { color: #c3c9d6; }
  a { display: inline-flex; align-items: center; min-height: 44px; max-width: 100%;
    color: #a9b6ff; text-underline-offset: .2em; }
  a.go {
    padding: .6rem 1.2rem; border-radius: 8px; text-decoration: none; font-weight: 750;
    background: #7c8cff; color: #0b0d12;
  }
  a:hover { color: #eef1f7; }
  a.go:hover { background: #a9b6ff; color: #0b0d12; }
  :focus-visible { outline: 2px solid #a9b6ff; outline-offset: 3px; }
  .opening { text-align: center; }
  .opening h1 { margin: 1rem auto; font-size: clamp(1.5rem,5vw,2.3rem); }
`.replace(/\s+/g, " ").trim();

const SITE_CSS = `
  body { background-image: radial-gradient(#1c202b .8px, transparent .8px); background-size: 24px 24px; }
  .signature, .hero, .actions, footer { display: flex; align-items: center; flex-wrap: wrap; }
  .signature { gap: .5rem; margin-bottom: 2rem; border-bottom: 1px solid #262c3a; padding-bottom: 1.25rem; }
  .signature span { padding-inline-start: .85rem; border-left: 1px solid #67728a; margin-inline-start: .35rem;
    font: .85rem/1.35 ui-monospace,monospace; color: #a9b6ff; }
  .hero { gap: 1rem; justify-content: space-between; }
  .hero h1 { flex: 1 1 10rem; }
  .hero img { width: 30%; height: auto; }
  h1 span { display: block; color: #a9b6ff; }
  strong { color: #eef1f7; }
  .actions { gap: .5rem 1.35rem; margin-block: 1.5rem 2rem; }
  aside { border: 1px solid #262c3a; border-radius: 12px; padding: 1rem 1.25rem; background: #12151d; }
  aside h2 { margin: 0; font: 750 1rem/1.5 Manrope,system-ui,sans-serif; }
  aside p { margin: .25rem 0 0; font-size: .94rem; }
  footer { justify-content: space-between; color: #aeb7c8; font-size: .86rem; margin-top: .6rem; }
  @media (max-width: 18rem) { .hero img { order: -1; width: 7rem; max-width: 100%; } }
`.replace(/\s+/g, " ").trim();

/**
 * The body-bounce page for GET /<slug>. The long URL travels in the response
 * BODY (meta refresh + JS location.replace + a visible fallback link), never
 * in a Location header — Cloudflare's h3 edge stalls on response headers over
 * ~10KB, and nanoodle share links can be 10–60KB.
 *
 * `url` is validated same-origin before it is ever stored, but it is
 * HTML-escaped in attributes and \uXXXX-escaped in the script anyway.
 *
 * `card` (all optional) drives the Open Graph / Twitter tags so the short
 * link renders a rich preview on X/Reddit/Discord/Slack:
 *   {shortUrl, title, desc, image} — titles can come from user-supplied
 * graph JSON. Escape all metadata here. Missing pieces fall back to
 * the generic card. `image` is the per-slug card PNG URL when one was
 * uploaded at creation time, else the shared brand card.
 */
export function bouncePage(url, card = {}) {
  const attr = escapeHtml(url);
  const title = escapeHtml(card.title || GENERIC_TITLE);
  const desc = escapeHtml(!card.desc || card.desc === OLD_CARD_DESC ? CARD_DESC : card.desc);
  const customImage = card.image && card.image !== CARD_IMAGE;
  const image = escapeHtml(card.image || CARD_IMAGE);
  const alt = customImage
    ? `Shared preview for ${title}`
    : "Nanoodle editor. Build an AI workflow. Share an app. Five noodles lead to text, image, video, audio and 3D symbols.";
  const ogUrl = card.shortUrl ? `\n<meta property="og:url" content="${escapeHtml(card.shortUrl)}">` : "";
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${CONNECTOR}
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0;url=${attr}">
<title>${title} · nanoodle</title>
<meta property="og:site_name" content="nanoodle">
<meta property="og:type" content="website">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">${ogUrl}
<meta property="og:image" content="${image}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${alt}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${image}">
<meta name="twitter:image:alt" content="${alt}">
<style>${PAGE_CSS}</style>
<script>${bounceScript(url)}</script>
<main class="opening">
  <img width="32" height="32" src="${CONNECTOR_IMAGE}" alt="">
  <h1>Opening your noodle…</h1>
  <a class="go" href="${attr}">Continue to nanoodle &rarr;</a>
  <p class="about">Anyone with this link can open the shared workflow or app.</p>
</main>
</html>
`;
}

/** 404 page for unknown slugs. */
export function notFoundPage() {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${CONNECTOR}
<meta name="robots" content="noindex">
<title>nanolink — not found</title>
<style>${BRAND_FONTS}${PAGE_CSS}${SITE_CSS}</style>
<main>
  ${SIGNATURE}
  <h1>Link not found</h1>
  <p>Check the letters and numbers after <strong>link.nanoodle.com/</strong>. If the link is incomplete, ask the sender for a new copy.</p>
  <a class="go" href="https://nanoodle.com/">Go to nanoodle &rarr;</a>
</main>
</html>
`;
}

/** Minimal landing page for GET /. */
export function homePage() {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${CONNECTOR}
<title>nanolink · Short links for Nanoodle workflows and apps</title>
<meta name="description" content="Make a short link from the Share menu in Nanoodle. Check what readers can open before you send it.">
<style>${BRAND_FONTS}${PAGE_CSS}${SITE_CSS}</style>
<main>
  ${SIGNATURE}
  <div class="hero">
    <h1>Share a <span>short link.</span></h1>
    <img src="${SHORT_LINK}" width="400" height="193" alt="">
  </div>
  <p>Choose <strong>Share workflow</strong> in the editor or <strong>Share</strong> in an app.
  Review what’s included, then choose <strong>nanolink</strong>.</p>
  <div class="actions">
    <a class="go" href="https://nanoodle.com/">Open nanoodle ↗</a>
    <a href="https://nanoodle.com/guide/share-links">See what a link contains</a>
  </div>
  <aside>
    <h2>Before you share</h2>
    <p>When you shorten a link, nanolink saves the full destination and any preview image. Anyone with the short link can open what you shared.</p>
  </aside>
  <footer>No analytics, no logs, no cookies.<a href="https://branding.nanoodle.com/">Brand guidelines</a></footer>
</main>
</html>
`;
}
