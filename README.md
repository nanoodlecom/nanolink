# nanolink

Make a [Nanoodle](https://nanoodle.com) workflow or app link short enough to send in a message. Nanolink stores the full destination and gives it an eight-character code. Anyone with the short link can open the destination and read its contents.

## Follow a real example

1. Open the [greeting app](https://nanoodle.com/play#a=H4sIAAAAAAAAA5WRQWrDMBBFr5L89SwaOStdoL1DyUJFk9StLAlZpDZGdy_TRESmptDVgPR5_Dez4Ap9IHgzMDSeE3Pu_QWESzLxHXqpgd5CHwlOZkfwwfII_bpAHuAPIOQ5CiTzlEGYoI9PhPk2zj07Owrv51vjhZ0LKIUqQf1J2EJ8heTsvmV0D8ZH6D22xKY7boZWaoUdOUKDdijlJKb-szF0YnhOYZCk2FfrGFKunQshhzbQPQKmKerUBkz9A_YmHQthNEN0q0P8XkHLJMT1jq_1FLRLbCynPcqpfAPeXMcAFwIAAA). The saved sample reads `Hello, reader!`. Choose **Run** to get `Hello, world!` on your device.
2. Change **Second text** to `everyone!` and run again. Open **Share**. The app can include `Hello, everyone!` as a sample, even though the shared form starts with `world!`.
3. Clear **Include sample results** if you want to leave the preview out. Check the full link in a private window. [See what a recipient gets](https://nanoodle.com/guide/share-links#greeting).
4. For a link you are comfortable publishing, choose **nanolink**. The service receives the entire destination, including the part after `#`. Keep private workflows off shorteners.

To try the shortener without publishing anything, run this command from a checkout with a supported version of Node. The test uses the same two public links as this page, a local key-value store and an in-memory creator. It checks both the lookup response and the link a visitor can follow.

```sh
node --test --test-name-pattern="README examples" test/worker.test.mjs
```

## Why the full link matters

A short name like [`#library=join-two-shots`](https://nanoodle.com/#library=join-two-shots) opens a maintained example. A `#g=` or `#a=` link can hold a whole edited workflow or app. Treat everything after `#` as part of the destination. Dropping it can open an empty page.

Large destinations can exceed the limits on an HTTP `Location` header. A visitor to `GET /<slug>` receives an HTML page with the full URL in the body. It opens that URL and also offers a visible **Continue to nanoodle** link.

This repository contains a Cloudflare Worker, a KV namespace and a SQLite-backed Durable Object that coordinates the first save. It has no runtime package dependencies. See [Deploy](#deploy) to run your own instance.

## Page artwork

The home and missing-link pages include the Nanoodle connector, wordmark
and fonts in the HTML. The illustration shows a workflow becoming a short
link. The redirect page only needs the connector and system type. Opening
a short link never requests fonts or images from the brand site.

To refresh the artwork, extract the [Nanoodle brand kit](https://branding.nanoodle.com/downloads/)
and run the following from this repository.

```sh
node support/sync-brand.mjs /path/to/extracted/kit
npm test
```

## API

### `GET /`

A tiny static landing page (`200 text/html`, cached for an hour) naming the
service and linking to nanoodle.com — no script, nothing dynamic.

### `POST /api/links`

Send this JSON body with `Content-Type: application/json`. This example opens the [two-camera train edit](https://nanoodle.com/guide/local-edits#join-two-shots). Choose **Use sample**, then **Run** to join two shots without a model call.

```json
{"url":"https://nanoodle.com/#library=join-two-shots"}
```

The local test uses `nanolink.example`. A deployed service returns its own host.

```json
{"slug":"eHTEofUV","shortUrl":"https://nanolink.example/eHTEofUV"}
```

### Destination and storage

- `url` must be a string, at most **131072** characters, and parse (via
  `new URL`) to origin `https://nanoodle.com` or `https://www.nanoodle.com`
  exactly. Origin comparison, not prefix matching —
  `https://nanoodle.com.evil.tld/...` is rejected.
- The slug is the first 8 chars of `base64url(SHA-256(url))`. **Deterministic**:
  the same link always yields the same slug. A per-slug Durable Object reserves
  the first URL/card atomically and publishes it to KV; retries cannot change
  the original choice. A conflicting URL at that slug returns `409`.
- The KV value is a JSON record `{"url", "title", "desc", "img"?}` —
  `title`/`desc` are card metadata best-effort derived from the workflow
  already encoded in the URL fragment (see *Rich link previews*), or `null`
  when the fragment can't be decoded. Values written by v1 were the bare URL
  string; reads accept all shapes forever, so existing links keep working
  unchanged.
- `card` (optional) is a client-rendered preview image for the link: a
  base64-encoded PNG, **exactly 1200×630**, at most **200 KiB** decoded
  (checked against the PNG signature and IHDR — anything else is a `400`).
  It is stored under `img:<slug>` and served as the link's `og:image`.
  **Honored only when the slug is first created**: accepting it later would
  let anyone who knows a public share URL attach a new image to someone
  else's already-circulating short link. Re-posting an existing URL with a
  card silently ignores the card.
- Invalid input returns `4xx` with `{"error": "..."}`. Streamed request bodies
  are bounded before JSON parsing (`413` when oversized). Storage/coordinator
  failures return uncached, CORS-enabled `503` with `Retry-After: 5`; retrying
  resumes the original creation, including its original card.
- CORS: browser calls are allowed from `https://nanoodle.com` only
  (`OPTIONS` preflight handled).

### `GET /<slug>`

Returns the body-bounce page (`200 text/html`): `<meta http-equiv="refresh">`,
inline `location.replace(...)`, and a visible "Continue to nanoodle →" link.
Sent with `Referrer-Policy: no-referrer`, `noindex`,
`X-Content-Type-Options: nosniff`, and
`Cache-Control: public, max-age=31536000, immutable` — safe because a slug's
content is immutable by construction (it *is* the hash of the URL). Every HTML
response also carries a `Content-Security-Policy` of `default-src 'none'`;
the bounce page's single inline script is allowlisted by the sha256 hash of
its exact emitted source (not `'unsafe-inline'`), so even a hypothetical
escaping bug couldn't execute injected script. Unknown slugs get an uncached
404 page.

### `GET /<slug>/og.png`

The card PNG uploaded when the link was created (`200 image/png`, immutable —
a card is only ever written at slug creation), or a 404 for links that were
created without one.

### `GET /api/links/<slug>`

Peek without bouncing: `200 {"url": "..."}` or `404 {"error": "not found"}`.
Same CORS policy as `POST`.

## Rich link previews

Short links posted to X/Reddit/Discord/Slack render a card instead of a naked
URL: the bounce page carries Open Graph + Twitter tags (`og:title`,
`og:description`, `og:site_name`, `og:type`, `og:url` pointing at the short
link, `og:image`, and `twitter:card: summary_large_image`). `og:image` is the
per-link card at `/<slug>/og.png` when the creating client uploaded one — the
nanoodle editor renders a 1200×630 picture of the workflow's *structure*
(step names, port colors and wires) when shortening a link. It
falls back to nanoodle.com's shared 1200×630 social card otherwise.

The title is derived **once, at store time**, from the workflow already
encoded in the shared URL's fragment — no fetch, no extra data:

- `#a=` / `#a=u` (app links): the app's `name`, else the `<title>` of its
  packed `index.html`, else the graph chain below.
- `#g=` / `#j=` (graph links): a node-type chain like `text → llm → image`,
  in dependency order when possible. It skips sticky notes and caps the title at 70 characters.
- Anything undecodable (or no fragment): a generic "A nanoodle workflow"
  card. A malformed fragment can never fail link creation.

The image skips prompts, field values, notes and media. Custom step
names are visible. Keep private information out of them. The destination
can still contain the full text of the workflow and shared samples.
[See what a link contains](https://nanoodle.com/guide/share-links).

New cards use a fixed description. The Worker also substitutes this
description when rendering the previous stock line on an older record.
Saved destinations, images and titles stay intact. A cached page or
third-party preview may keep the earlier wording. The Worker HTML-escapes
the title, description and image text. Open Graph and Twitter use the same
image. A custom preview uses the escaped title as its label. The stock image
has its own description.

**How this works with the body bounce:** card scrapers read the first HTML
response, and `GET /<slug>` serves the full page — OG tags included — with
the first byte; the meta-refresh/JS bounce doesn't get in the way of that.
One honest caveat: some scrapers (Facebook, and a few link-preview bots)
*follow* `<meta http-equiv="refresh">` and scrape the destination instead.
For nanolink that destination is nanoodle.com itself, which serves its own
site-wide OG tags — so those platforms show the generic nanoodle card rather
than the per-workflow title. No platform shows a broken preview.

## Deploy

### Deploy for nanoodle.com — quickstart

wrangler is not a dependency of this repo (the worker itself has zero
dependencies) — `npx` fetches it on first use. From the repo root:

```bash
npx wrangler login                       # opens the Cloudflare OAuth flow
npx wrangler kv namespace create LINKS   # prints the namespace id
# paste the id into wrangler.jsonc ("kv_namespaces" -> "id")
npx wrangler deploy                     # includes v1-creators SQLite migration
```

That gives you a live worker at `https://nanolink.<your-subdomain>.workers.dev`.
Then (optional, but what the nanoodle pages expect by default): route the
custom domain **link.nanoodle.com** to the worker in the Cloudflare dashboard
(Workers & Pages → nanolink → Settings → Domains & Routes → Add → Custom
domain). Keep the origin allowlists as is — `ALLOWED_ORIGINS` in `src/lib.mjs`
(whose URLs may be *shortened*) and `ALLOW_ORIGIN` in `src/worker.mjs` (the
CORS origin for browser calls) both point at nanoodle.com, and neither changes
with the host the worker itself is served from.

Run the tests (offline, no wrangler/miniflare needed — the worker is plain
`fetch` in/out and Node 22.23.5+, 24.22.3+, or 26.13.1+ has `crypto.subtle`, `Request`, and `Response`
as globals):

```bash
npm test
```

## Privacy stance

- **Storage.** The worker stores the destination and serves it to anyone
  with the slug. It does not forward it to another shortening service.
- **No logs, no analytics, no cookies.** The worker records nothing about who
  created or followed a link. Workers observability is explicitly disabled in
  `wrangler.jsonc`. KV holds the link record and optional image. The durable
  coordinator retains the selected record and temporarily holds the original
  image until publication succeeds, then clears its image copy. Metadata comes
  from the URL itself, never request context.
- **No per-request records.** A deterministic slug has one durable reservation
  and one public KV record, with an optional image. Re-shortening a published
  link performs no further KV writes.
- `Referrer-Policy: no-referrer` on the bounce page, so the short URL isn't
  leaked onward either.

## Integrating with nanoodle

The editor’s **Share workflow** panel and the app’s **Share** panel use the full destination in the dialog. The address bar can lack the workflow data.

- **Copy** uses the displayed link. Opening the Share panel in an app can also copy its full link.
- **nanolink** sends the full URL to `POST /api/links` at `NANOLINK_ORIGIN`, which defaults to `https://link.nanoodle.com`. The editor and app can send a preview card of the steps and wires. The dialog shows the returned `shortUrl`.
- **da.gd** is a separate, third-party option in Nanoodle. Choosing it sends the destination directly to that service. A failure of nanolink never selects da.gd for the user.
- **X**, **Reddit** and **Facebook** request a nanolink URL when the displayed link exceeds 2,000 characters. **Email** uses the displayed link.
- If shortening fails, copy the full link. Send it in a text file if your messaging app cuts it off. Changing the sample choice creates a different destination. It cannot retract a link that has already been shared.

## Limitations

- **No delete/expiry.** Links live until the KV pair is removed by hand
  (`wrangler kv key delete`). Fine for share links; not a general shortener.
- **Takedown needs a cache purge too.** Bounce pages are edge-cached for a
  year (`immutable`), so deleting the KV key does **not** retract a bounce
  page an edge location has already cached — to fully take a link down,
  also purge the short URL from the Cloudflare cache (dashboard → Caching →
  Custom Purge, or the `purge_cache` API).
- **No rate limit on `POST /api/links`.** Any caller who can reach the
  endpoint can mint unlimited distinct KV records (up to 128 KiB each, plus
  up to 200 KiB of card PNG per link) — the CORS allowlist only gates
  *browsers*, not server-side callers. KV storage abuse is the exposure. If
  that matters for your deployment, put a Cloudflare rate-limiting rule
  (WAF → Rate limiting) in front of `POST /api/links`.
- **Card images are caller-supplied.** The worker validates that a card is a
  well-formed 1200×630 PNG, not what it depicts — whoever first shortens a
  URL picks its preview image, same trust model as the derived title. It is
  served with `image/png` + `nosniff`, so it can't execute as anything else.
- **8-char slugs are truncated hashes**, not unguessable secrets. Anyone who
  can guess or observe a slug can read the link — same as any shortener.
  Don't shorten links you consider private.
- **nanoodle URLs only.** By design, the worker refuses to shorten anything
  off `nanoodle.com` / `www.nanoodle.com`.
- **KV is eventually consistent** — a freshly created link can take a few
  seconds to resolve from a different edge location.
- Collisions across the 64⁸ = 2⁴⁸ ≈ 2.8×10¹⁴ slug values are possible; creation
  rejects a different existing URL with `409` rather than returning a wrong link.
- First deployment of the creation coordinator must replace all old writers.
  KV cannot reveal an already-stale legacy value; drain old in-flight creates
  and avoid gradual traffic splits with pre-coordinator versions. Never roll
  back to a version that writes directly to KV.

See [the state-machine audit and release runbook](docs/state-machines.md) for
state transitions, recovery behavior, verification, and rollout limits.

## License

MIT — see [LICENSE](LICENSE). Part of the
[nanoodle](https://github.com/nanoodlecom) project.
