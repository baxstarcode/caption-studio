/* caption-studio-relay — Cloudflare Worker
 *
 * WHAT THIS IS: the one door between Caption Studio (a public GitHub Pages app) and
 * Content360's API (Content360 is a white-labelled Mixpost; its API lives under /os/api/).
 * Content360 sends no CORS headers, so the browser cannot call it directly.
 *
 * WHO HOLDS WHAT (Baxstar_Build_Standards, SECRETS AND API ACCESS):
 *   C360_TOKEN  — Brady's Content360 access token. Encrypted Worker secret. Never in the
 *                 repo, never in the app, never returned to the caller.
 *   RELAY_KEY   — a passphrase Brady makes up. Encrypted Worker secret. He pastes the same
 *                 passphrase once per device into Caption Studio's setup row (the same
 *                 pattern as the outbox URL). The app sends it as X-Relay-Key.
 * The origin allowlist only stops other WEBSITES. A script can fake an Origin header, so
 * RELAY_KEY — not the allowlist — is what stands between the token and the internet.
 *
 * DEPLOY: Workers are not git-connected. Paste THIS file from the repo into a FRESH
 * dashboard editor tab and deploy. Never deploy from a stale open tab.
 */

// ---- config block: every Brady-specific value lives here ----
const VERSION = "2026-12-04.2";
const UPSTREAM = "https://app.content360.io";
const API_PREFIX = "/os/api/";
const ALLOWED_ORIGINS = ["https://baxstarcode.github.io"];
const ALLOWED_METHODS = ["GET", "POST", "PUT", "DELETE"];
// ---- end config ----

const enc = new TextEncoder();

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": ALLOWED_METHODS.concat("OPTIONS").join(","),
    "Access-Control-Allow-Headers": "content-type,x-relay-key",
    "Access-Control-Expose-Headers": "x-relay-version",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(body, status, extra) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign(
      { "Content-Type": "application/json", "Cache-Control": "no-store", "x-relay-version": VERSION },
      extra || {}
    ),
  });
}

// Constant-time compare: hash both sides so length and content leak nothing.
async function sameSecret(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// A passphrase is typed by a person on a phone. Capitals, hyphens, spaces (or none)
// must not lock him out: the letters are the secret, not the punctuation.
function looseKey(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
async function keyMatches(given, secret) {
  if (!given || !secret) return false;
  if (await sameSecret(given, secret)) return true;
  const a = looseKey(given), b = looseKey(secret);
  if (a.length < 8 || b.length < 8) return false; // too little left to compare loosely
  return sameSecret(a, b);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const originOk = ALLOWED_ORIGINS.includes(origin);
    const cors = originOk ? corsHeaders(origin) : {};
    const configured = Boolean(env && env.C360_TOKEN && env.RELAY_KEY);

    // Health: safe to call from anywhere, reveals no secret.
    if (url.pathname === "/health") {
      return json({ ok: true, service: "caption-studio-relay", version: VERSION, configured }, 200, cors);
    }

    if (!originOk) return json({ error: "origin_not_allowed" }, 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!ALLOWED_METHODS.includes(request.method)) return json({ error: "method_not_allowed" }, 405, cors);
    if (!configured) return json({ error: "relay_not_configured" }, 503, cors);

    const key = request.headers.get("X-Relay-Key") || "";
    if (!(await keyMatches(key, env.RELAY_KEY))) return json({ error: "bad_relay_key" }, 401, cors);

    if (!url.pathname.startsWith(API_PREFIX) || url.pathname.includes("..")) {
      return json({ error: "path_not_allowed" }, 404, cors);
    }

    const headers = new Headers();
    headers.set("Authorization", "Bearer " + env.C360_TOKEN);
    headers.set("Accept", "application/json");
    const ct = request.headers.get("Content-Type");
    if (ct) headers.set("Content-Type", ct);

    const init = { method: request.method, headers, redirect: "manual" };
    if (request.method !== "GET") init.body = request.body; // streamed straight through, never buffered

    let upstream;
    try {
      upstream = await fetch(UPSTREAM + url.pathname + url.search, init);
    } catch (err) {
      return json({ error: "upstream_unreachable" }, 502, cors);
    }

    const out = new Headers(cors);
    out.set("Content-Type", upstream.headers.get("Content-Type") || "application/json");
    out.set("Cache-Control", "no-store");
    out.set("x-relay-version", VERSION);
    return new Response(upstream.body, { status: upstream.status, headers: out });
  },
};
