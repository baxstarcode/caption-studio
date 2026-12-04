// End-to-end check of video intake + Send to Content360, in headless Chromium.
// The Apps Script proxy and the relay Worker are both mocked: no key, no billed call,
// nothing reaches Content360. Run: node .devtest/content360-send.mjs
// Needs ffmpeg (builds a JPEG and a WebM fixture) and playwright.
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "cs-c360-"));
const PHOTO = path.join(TMP, "bass.jpg"), VIDEO = path.join(TMP, "clip.webm");
execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1600x1200:rate=1", "-frames:v", "1", "-y", PHOTO]);
execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24", "-t", "6", "-c:v", "libvpx", "-b:v", "900k", "-y", VIDEO]);
const VIDEO_BYTES = fs.statSync(VIDEO).size;

const MIME = { ".html":"text/html", ".js":"text/javascript", ".json":"application/json", ".webmanifest":"application/manifest+json", ".png":"image/png", ".svg":"image/svg+xml" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname); if (p.endsWith("/")) p += "index.html";
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": MIME[path.extname(f)] || "application/octet-stream" }); res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, r));
// CS_APP_URL=https://baxstarcode.github.io/caption-studio/app/index.html runs the same checks against the live page.
const APP_URL = process.env.CS_APP_URL || `http://127.0.0.1:${server.address().port}/app/index.html`;
const ORIGIN = new URL(APP_URL).origin;

let n = 0, failed = 0;
const check = (name, cond, detail = "") => { n++; if (cond) console.log(`ok ${n} ${name}`); else { failed++; console.log(`FAIL ${n} ${name} ${detail}`); } };

const KEY = "four random lake words";
const ACCOUNTS = [
  { id: 11, uuid: "a-11", name: "Baxstar Fishing (Detroit Lakes)", username: "baxstar", provider: "facebook_page" },
  { id: 12, uuid: "a-12", name: "baxstarfishing", username: "baxstarfishing", provider: "instagram" },
  { id: 13, uuid: "a-13", name: "baxstarfishing", username: "baxstarfishing", provider: "tiktok" },
  { id: 14, uuid: "a-14", name: "Baxstar Fishing", username: "baxstar", provider: "youtube" },
];
const ANALYSIS = { species: ["largemouth bass"], isBassPost: true, vexusBoat: true, mercuryMotor: true, powerPole: false, vexusLogo: false, striker: false, eternalLithium: false, sunglasses: false, summit: false, detroitLake: false, lakeGuess: "Pelican Lake", captionDraft: "A heavy largemouth off the weed edge to start the morning.", notes: "", seenIn: { species: [4], vexusBoat: [2, 5], mercuryMotor: [3, 99] }, textSeen: ["VEXUS", "Mercury"] };
const relay = { mediaSeq: 500, chunkFailOnce: true, sessions: {}, hits: [] };
const CORS = { "Access-Control-Allow-Origin": ORIGIN, "Access-Control-Allow-Headers": "content-type,x-relay-key", "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS" };

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
const page = await ctx.newPage();
const pageErrors = []; page.on("pageerror", (e) => pageErrors.push(String(e)));

// Record what the page actually sends (FormData with a Blob is invisible to route handlers).
await page.addInitScript(() => {
  window.__calls = [];
  const real = window.fetch.bind(window);
  window.fetch = async (url, opt = {}) => {
    const rec = { url: String(url), method: opt.method || "GET", key: opt.headers && opt.headers["X-Relay-Key"] };
    if (opt.body instanceof FormData) { rec.fields = {}; for (const [k, v] of opt.body.entries()) rec.fields[k] = v instanceof Blob ? { size: v.size, type: v.type, name: v.name } : v; }
    else if (typeof opt.body === "string") rec.body = opt.body;
    window.__calls.push(rec);
    return real(url, opt);
  };
});
await page.route("https://script.google.com/**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ content: [{ type: "text", text: JSON.stringify(ANALYSIS) }] }) }));
await page.route("https://caption-studio-relay.brady-9d1.workers.dev/**", async (route) => {
  const req = route.request(), u = new URL(req.url()), m = req.method();
  const p = u.pathname.replace(/^\/os\/api\/[^/]+/, "");
  const send = (status, obj) => route.fulfill({ status, headers: { ...CORS, "Content-Type": "application/json" }, body: JSON.stringify(obj) });
  if (m === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
  relay.hits.push(m + " " + p);
  if ((await req.headerValue("x-relay-key")) !== KEY) return send(401, { error: "bad_relay_key" });
  if (m === "GET" && p === "/accounts") return send(200, { data: ACCOUNTS });
  if (m === "POST" && p === "/media") return send(200, { id: ++relay.mediaSeq, uuid: "m-" + relay.mediaSeq, name: "x" });
  if (m === "POST" && p === "/media/chunked/initiate") {
    const b = JSON.parse(req.postData() || "{}"), chunk = 100 * 1024;
    relay.sessions["up-1"] = b;
    return send(200, { upload_uuid: "up-1", chunk_size: chunk, total_chunks: Math.ceil(b.total_size / chunk) });
  }
  if (m === "POST" && p === "/media/chunked/up-1/upload") {
    if (relay.chunkFailOnce) { relay.chunkFailOnce = false; return send(500, { message: "Server Error" }); }
    return send(200, { chunk_index: 0, size: 1 });
  }
  if (m === "POST" && p === "/media/chunked/up-1/complete") return send(200, { id: 900, uuid: "m-900", name: "clip.webm" });
  if (m === "POST" && p === "/posts") return send(201, { uuid: "post-abc", id: 77, status: "draft" });
  if (m === "GET" && p === "/posts/post-abc") return send(200, { uuid: "post-abc", id: 77 });
  return send(404, { message: "The route could not be found." });
});

await page.goto(APP_URL, { waitUntil: "load" });
await page.evaluate(() => { C360.retryBaseMs = 5; });
const calls = (re) => page.evaluate((src) => window.__calls.filter((c) => new RegExp(src).test(c.method + " " + c.url)), re.source);
const text = (sel) => page.locator(sel).innerText();
const label = (sel) => page.locator(sel).evaluate((e) => e.textContent);   // buttons are uppercased by CSS; compare the real text

// ---- 1. photo: read, connect, draft ----
check("file picker accepts video as well as images", (await page.locator("#file").getAttribute("accept")) === "image/*,video/*");
await page.setInputFiles("#file", PHOTO);
await page.waitForSelector("#thumbs .thumb");
await page.click("#analyze");
await page.waitForSelector("#results:not(.hidden)");
check("photo read still fills the caption", (await page.inputValue("#caption")).includes("largemouth"));
check("single photo shows no frame tags on chips", !(await text("#chips")).includes("photo 1"));
check("text the model read is shown", (await text("#seenNote")).includes("Text read: VEXUS, Mercury"));
check("Content360 starts unconnected, Zap button visible", (await page.isVisible("#c360Setup")) && !(await page.isVisible("#c360Live")) && (await page.isVisible("#publish")));

await page.fill("#c360Key", "wrong words"); await page.click("#c360Save");
await page.waitForFunction(() => /passphrase/i.test(document.getElementById("c360SetupMsg").innerText));
check("wrong passphrase is refused with a plain message", !(await page.isVisible("#c360Live")));
{
  const gap = await page.evaluate(() => document.getElementById("c360SetupMsg").getBoundingClientRect().top - document.getElementById("c360Save").getBoundingClientRect().bottom);
  check("the refusal shows right under the Connect button", (await page.isVisible("#c360SetupMsg")) && gap >= 0 && gap < 40, "gap " + gap);
  check("the typed words stay in the box after a refusal, and are visible", (await page.inputValue("#c360Key")) === "wrong words" && (await page.getAttribute("#c360Key", "type")) === "text");
}
await page.fill("#c360Key", KEY); await page.click("#c360Save");
await page.waitForSelector("#c360Live:not(.hidden)");
check("connect lists the 4 accounts by platform", (await page.locator("#c360Accounts .chip").count()) === 4 && (await text("#c360Accounts")).includes("Instagram · baxstarfishing"));
check("passphrase is stored on the device and cleared from the field", (await page.evaluate(() => localStorage.getItem("cs-relay-key"))) === KEY && (await page.inputValue("#c360Key")) === "");
check("Zap Publish button hides while Content360 is connected", !(await page.isVisible("#publish")));

await page.click("#c360Draft");
await page.waitForFunction(() => /Tap at least one account/.test(document.getElementById("c360Status").innerText));
check("refuses to send with no account picked", (await calls(/POST .*\/media$/)).length === 0);
await page.locator("#c360Accounts .chip", { hasText: "YouTube" }).click();
await page.click("#c360Draft");
await page.waitForFunction(() => /YouTube takes video only/.test(document.getElementById("c360Status").innerText));
check("photos are not sent to YouTube", (await calls(/POST .*\/media$/)).length === 0);
await page.locator("#c360Accounts .chip", { hasText: "YouTube" }).click();
{
  const titles = await page.evaluate(() => [
    c360Title("Late-ice northern pike are biting, and this clip says it all — a beautiful fish pulled through the hole.\nMore"),
    c360Title("Walleye #walleye @mercurymarine on the rocks tonight with a very long sentence that keeps going and going past the limit that YouTube allows for a title which is one hundred characters"),
    c360Title(""),
  ]);
  check("YouTube title is the caption's first sentence, 100 characters at most, never empty", titles[0] === "Late-ice northern pike are biting, and this clip says it all" && titles[1].length <= 100 && !/[#@]/.test(titles[1]) && titles[2].length > 3, JSON.stringify(titles));
}
await page.locator("#c360Accounts .chip", { hasText: "Instagram" }).click();
await page.click("#c360Draft");
await page.waitForFunction(() => /Draft saved/.test(document.getElementById("c360Status").innerText));
let media = await calls(/POST .*\/media$/), posts = await calls(/POST .*\/posts$/);
let body = JSON.parse(posts[0].body);
check("photo uploads once as a JPEG in the 'file' field", media.length === 1 && media[0].fields.file.type === "image/jpeg" && media[0].fields.file.name === "baxstar-1.jpg" && media[0].fields.file.size > 10000);
check("photo is sent as the 1440px render, not the 1280px read copy", await page.evaluate(async () => { const b = await outboxJpeg(images[0]); const im = new Image(); im.src = "data:image/jpeg;base64," + b; await im.decode(); return im.width === 1440; }));
check("draft post carries the account, the media id and no schedule flags", JSON.stringify(body.accounts) === "[12]" && JSON.stringify(body.versions[0].content[0].media) === "[501]" && !("schedule" in body) && !("date" in body) && body.versions[0].is_original === true && body.versions[0].account_id === 0);
check("a photo goes to Instagram as a post", body.versions[0].options.instagram.type === "post" && Object.keys(body.versions[0].options).length === 1);
check("caption keeps the brand block and adds confirmed sponsors as @mentions", body.versions[0].content[0].body.includes("#getyourbassingear") && body.versions[0].content[0].body.trimEnd().endsWith("@therealvexusboats @mercurymarine"));
check("post is read back before it says done, with a link to it", (await text("#c360Status")).includes("read back") && (await page.locator("#c360Status a").getAttribute("href")) === "https://app.content360.io/os/b6428c4a-dd4a-4c1e-9e89-b22622111f7a/posts/post-abc" && relay.hits.includes("GET /posts/post-abc"));
check("every relay call carried the passphrase header", (await calls(/caption-studio-relay/)).filter((c) => c.key).length === (await calls(/caption-studio-relay/)).length);

// ---- 2. video: frames, read, chunked upload, schedule ----
await page.setInputFiles("#file", VIDEO);
await page.waitForFunction(() => /already has photos/.test(document.getElementById("errBox").innerText));
check("a video cannot be mixed into a photo post", await page.evaluate(() => video === null && images.length === 1));
await page.locator("#thumbs .thumb button").first().click();
await page.evaluate(() => { window.__calls.length = 0; C360.chunkThreshold = 150 * 1024; });
await page.setInputFiles("#file", VIDEO);
await page.waitForFunction(() => typeof video === "object" && video && images.length > 0, null, { timeout: 60000 });
const v = await page.evaluate(() => ({ n: images.length, dur: video.duration, times: images.map((i) => i.t), fromVideo: images.every((i) => i.fromVideo), blank: images.filter((i) => i.score <= 0.3).length, w: images[0].dataUrl.length }));
check("8 frames sampled across the clip, in time order", v.n === 8 && v.fromVideo && v.times.every((t, i) => i === 0 || t > v.times[i - 1]) && v.times[0] < 1 && v.times[7] > 4.5, JSON.stringify(v.times));
check("sampled frames are real pictures, not blank", v.blank === 0 && v.w > 5000);
check("video line shows length, size and frame count", /Video · 0:06 · .* MB · 8 frames read/.test(await text("#videoInfo")), await text("#videoInfo"));
check("frame thumbnails are numbered with their time", (await text("#thumbs")).includes("1 · 0:00") && (await page.locator("#thumbs .thumb .t").count()) === 8);
await page.setInputFiles("#file", PHOTO);
await page.waitForFunction(() => /already has a video/.test(document.getElementById("errBox").innerText));
check("photos cannot be mixed into a video post", await page.evaluate(() => images.length === 8));

await page.click("#analyze");
await page.waitForFunction(() => /frame 2, 5/.test(document.getElementById("chips").innerText));
const read = JSON.parse((await calls(/POST https:\/\/script\.google\.com/))[0].body);
const blocks = read.messages[0].content;
check("the read sends all 8 frames in one call", blocks.filter((b) => b.type === "image").length === 8 && blocks.filter((b) => b.type === "text").length === 1);
check("the prompt says they are frames of one video and asks where things were seen", /frames from ONE short video/.test(blocks[8].text) && /"seenIn"/.test(blocks[8].text) && /"textSeen"/.test(blocks[8].text) && /Baxstar Fishing Guide Service/.test(blocks[8].text));
check("each sponsor shows the frames it was seen in; out-of-range numbers are dropped", /Vexus boat → @therealvexusboats\s+frame 2, 5\n/.test(await text("#chips")) && /Mercury motor → @mercurymarine\s+frame 3\n/.test(await text("#chips")) && !(await text("#chips")).includes("99"));
check("species shows its frame", (await text("#seenNote")).includes("Species: largemouth bass (frame 4)"));

await page.locator("#c360Accounts .chip", { hasText: "TikTok" }).click();
await page.click("#c360Schedule");
check("schedule needs a second tap and says how many accounts and when", (await label("#c360Schedule")) === "Confirm — schedules 2 accounts for 4 PM CT" && (await calls(/POST .*\/posts$/)).length === 0);
await page.click("#c360Schedule");
await page.waitForFunction(() => /Scheduled in Content360/.test(document.getElementById("c360Status").innerText), null, { timeout: 60000 });
const init = JSON.parse((await calls(/POST .*chunked\/initiate$/))[0].body);
const chunks = await calls(/POST .*chunked\/up-1\/upload$/);
const idx = chunks.map((c) => +c.fields.chunk_index), uniq = [...new Set(idx)].sort((a, b) => a - b);
const sizeByIdx = {}; chunks.forEach((c) => { sizeByIdx[c.fields.chunk_index] = c.fields.chunk.size; });
const total = Math.ceil(VIDEO_BYTES / (100 * 1024));
check("upload opens with the file name, type and exact size", init.filename === "clip.webm" && init.mime_type === "video/webm" && init.total_size === VIDEO_BYTES);
check("every chunk index is sent, in the server's chunk size", uniq.length === total && uniq[0] === 0 && uniq[total - 1] === total - 1 && sizeByIdx[0] === 100 * 1024 && chunks.every((c) => c.fields.upload_session === "up-1" && /clip\.webm\.part\d+/.test(c.fields.chunk.name)));
check("the chunks add up to the original file, byte for byte", Object.values(sizeByIdx).reduce((a, b) => a + b, 0) === VIDEO_BYTES, `${VIDEO_BYTES}`);
check("a failed chunk is retried, not dropped", chunks.length === total + 1);
check("upload is completed once and no photo upload is used for video", (await calls(/POST .*chunked\/up-1\/complete$/)).length === 1 && (await calls(/POST .*\/media$/)).length === 0);
posts = await calls(/POST .*\/posts$/); body = JSON.parse(posts[0].body);
check("scheduled post: both accounts, the video's media id, date + 16:00 Chicago", JSON.stringify(body.accounts) === "[12,13]" && JSON.stringify(body.versions[0].content[0].media) === "[900]" && body.schedule === true && !body.schedule_now && /^\d{4}-\d{2}-\d{2}$/.test(body.date) && body.time === "16:00" && body.timezone === "America/Chicago");
{
  const o = body.versions[0].options || {};
  check("scheduled video: Instagram goes as a Reel", o.instagram && o.instagram.type === "reel");
  check("scheduled video: TikTok privacy and comments are keyed to the TikTok account", o.tiktok && o.tiktok.privacy_level["account-13"] === "PUBLIC_TO_EVERYONE" && o.tiktok.allow_comments["account-13"] === true && o.tiktok.allow_duet["account-13"] === false);
  check("no settings are sent for accounts that are not ticked", !("youtube" in o) && !("facebook_page" in o));
}
check("scheduled date is the next 4 PM in Chicago", body.date === await page.evaluate(() => c360WallDate(nextChicagoISO(16))) && new Date(await page.evaluate(() => nextChicagoISO(16))) > new Date());
check("progress bar is hidden again when done", !(await page.isVisible("#c360Bar")));

// ---- 3. post now, 7 PM label, small video, disconnect ----
await page.evaluate(() => { window.__calls.length = 0; C360.chunkThreshold = 8 * 1024 * 1024; });
await page.locator("#timeSeg button", { hasText: "7 PM" }).click();
await page.waitForFunction(() => document.getElementById("c360Schedule").textContent === "Schedule for 7 PM CT");
check("schedule button follows the 4 PM / 7 PM picker", true);
await page.click("#c360Now");
check("post now needs a second tap", (await label("#c360Now")) === "Confirm — posts to 2 accounts right now" && (await calls(/POST .*\/posts$/)).length === 0);
await page.click("#c360Now");
await page.waitForFunction(() => /post now/.test(document.getElementById("c360Status").innerText));
body = JSON.parse((await calls(/POST .*\/posts$/))[0].body);
media = await calls(/POST .*\/media$/);
check("post now sets schedule + schedule_now and no date", body.schedule === true && body.schedule_now === true && !("date" in body));
check("a video under the threshold goes up in one request as the original file", media.length === 1 && media[0].fields.file.size === VIDEO_BYTES && media[0].fields.file.name === "clip.webm" && (await calls(/chunked/)).length === 0);
await page.click("#c360Forget");
check("disconnect forgets the passphrase and brings the Zap button back", (await page.evaluate(() => localStorage.getItem("cs-relay-key"))) === null && (await page.isVisible("#c360Setup")) && (await page.isVisible("#publish")));
check("no uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));

await browser.close(); server.close(); fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
