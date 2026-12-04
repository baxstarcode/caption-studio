// Contract test for relay/worker.js — runs the Worker's fetch handler in Node with the
// upstream mocked. No network, no secrets. Run: node .devtest/relay.test.mjs
import worker from "../relay/worker.js";
import assert from "node:assert/strict";

const ORIGIN = "https://baxstarcode.github.io";
const env = { C360_TOKEN: "tok-secret-123", RELAY_KEY: "four random lake words" };
const base = "https://caption-studio-relay.example.workers.dev";
let seen = null;
globalThis.fetch = async (u, init) => {
  seen = { url: String(u), method: init.method, auth: init.headers.get("Authorization"), ct: init.headers.get("Content-Type"), hasBody: init.body != null };
  return new Response(JSON.stringify({ data: [{ id: 7, name: "baxstarfishing" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
};
const call = (path, opt = {}, e = env) => worker.fetch(new Request(base + path, opt), e);
let n = 0; const ok = (name) => { n++; console.log("ok", n, name); };

let r = await call("/health");
let j = await r.json();
assert.equal(r.status, 200); assert.equal(j.configured, true); assert.ok(!JSON.stringify(j).includes("tok-secret")); ok("health reports configured and leaks nothing");

r = await call("/health", {}, {});
assert.equal((await r.json()).configured, false); ok("health reports not configured when secrets are missing");

r = await call("/os/api/ws/accounts", { headers: { Origin: "https://evil.example", "X-Relay-Key": env.RELAY_KEY } });
assert.equal(r.status, 403); assert.equal(seen, null); ok("foreign origin refused before upstream");

r = await call("/os/api/ws/accounts", { headers: { "X-Relay-Key": env.RELAY_KEY } });
assert.equal(r.status, 403); ok("missing origin refused");

r = await call("/os/api/ws/media", { method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-relay-key,content-type" } });
assert.equal(r.status, 204); assert.equal(r.headers.get("Access-Control-Allow-Origin"), ORIGIN);
assert.match(r.headers.get("Access-Control-Allow-Headers"), /x-relay-key/); ok("preflight allowed for the app origin");

r = await call("/os/api/ws/accounts", { headers: { Origin: ORIGIN, "X-Relay-Key": env.RELAY_KEY } }, {});
assert.equal(r.status, 503); assert.equal(seen, null); ok("unconfigured relay answers 503, never calls upstream");

r = await call("/os/api/ws/accounts", { headers: { Origin: ORIGIN } });
assert.equal(r.status, 401); assert.equal(seen, null); ok("no relay key refused");

r = await call("/os/api/ws/accounts", { headers: { Origin: ORIGIN, "X-Relay-Key": "wrong" } });
assert.equal(r.status, 401); assert.equal(seen, null); ok("wrong relay key refused");

// Typed-by-a-human forgiveness: capitals, hyphens vs spaces, stray spaces.
for (const typed of ["Four Random Lake Words", "four-random-lake-words", "  four  random lake words ", "FOUR_RANDOM.LAKE,WORDS", "fourrandomlakewords"]) {
  seen = null;
  r = await call("/os/api/ws/accounts", { headers: { Origin: ORIGIN, "X-Relay-Key": typed } });
  assert.equal(r.status, 200, typed); assert.ok(seen, typed);
}
ok("passphrase matches whatever the capitals, hyphens or spacing (or none)");

seen = null;
r = await call("/os/api/ws/accounts", { headers: { Origin: ORIGIN, "X-Relay-Key": "four random lake word" } });
assert.equal(r.status, 401); assert.equal(seen, null);
r = await call("/os/api/ws/accounts", { headers: { Origin: ORIGIN, "X-Relay-Key": "four random lake wards" } });
assert.equal(r.status, 401); assert.equal(seen, null); ok("a missing letter or a different word is still refused");

// A secret saved with a trailing space or capitals in Cloudflare still matches the plain words.
seen = null;
r = await call("/os/api/ws/accounts", { headers: { Origin: ORIGIN, "X-Relay-Key": "four random lake words" } }, { C360_TOKEN: "t", RELAY_KEY: "Four-Random Lake Words \n" });
assert.equal(r.status, 200); assert.ok(seen); ok("a sloppy saved secret matches the plain words");

// Nothing loose about short or symbol-only secrets: exact match or nothing.
seen = null;
r = await call("/os/api/ws/accounts", { headers: { Origin: ORIGIN, "X-Relay-Key": "---" } }, { C360_TOKEN: "t", RELAY_KEY: "!!!" });
assert.equal(r.status, 401); assert.equal(seen, null);
r = await call("/os/api/ws/accounts", { headers: { Origin: ORIGIN, "X-Relay-Key": "AB" } }, { C360_TOKEN: "t", RELAY_KEY: "ab" });
assert.equal(r.status, 401); assert.equal(seen, null); ok("short or symbol-only secrets never match loosely");

r = await call("/os/profile/access-tokens", { headers: { Origin: ORIGIN, "X-Relay-Key": env.RELAY_KEY } });
assert.equal(r.status, 404); assert.equal(seen, null); ok("non-API path refused");

r = await call("/os/api/ws/accounts?limit=5", { headers: { Origin: ORIGIN, "X-Relay-Key": env.RELAY_KEY, Authorization: "Bearer attacker" } });
j = await r.json();
assert.equal(r.status, 200); assert.equal(seen.url, "https://app.content360.io/os/api/ws/accounts?limit=5");
assert.equal(seen.auth, "Bearer tok-secret-123"); assert.equal(seen.hasBody, false);
assert.equal(r.headers.get("Access-Control-Allow-Origin"), ORIGIN); assert.equal(j.data[0].name, "baxstarfishing");
assert.ok(![...r.headers].some(([k, v]) => v.includes("tok-secret"))); ok("GET forwarded with the server-side token; caller's own Authorization ignored");

seen = null;
r = await call("/os/api/ws/media/chunked/abc/upload", { method: "POST", duplex: "half", headers: { Origin: ORIGIN, "X-Relay-Key": env.RELAY_KEY, "Content-Type": "multipart/form-data; boundary=x" }, body: "--x--" });
assert.equal(r.status, 200); assert.equal(seen.method, "POST"); assert.equal(seen.hasBody, true); assert.match(seen.ct, /multipart/); ok("POST body and content type pass through");

r = await call("/os/api/ws/posts", { method: "PATCH", headers: { Origin: ORIGIN, "X-Relay-Key": env.RELAY_KEY } });
assert.equal(r.status, 405); ok("unsupported method refused");

globalThis.fetch = async () => { throw new Error("down"); };
r = await call("/os/api/ws/accounts", { headers: { Origin: ORIGIN, "X-Relay-Key": env.RELAY_KEY } });
assert.equal(r.status, 502); assert.equal(r.headers.get("Access-Control-Allow-Origin"), ORIGIN); ok("upstream failure answers 502 with CORS so the app can show it");

console.log(`\nPASS ${n}/${n}`);
