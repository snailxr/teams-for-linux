/**
 * Teams Bridge (custom feature)
 *
 * Optional localhost HTTP bridge so an external process — Claude Code in a
 * terminal — can read the open Teams conversation and drop a draft into the
 * compose box (and, if explicitly enabled, post it).
 *
 * OFF by default. Enable with `TFL_BRIDGE=1`. Even then, POST /send is refused
 * unless `TFL_BRIDGE_ALLOW_SEND=1` — posting a message is an outward, hard-to-
 * undo action, so the default is draft-for-review (you press Post yourself).
 *
 * Security:
 *  - binds 127.0.0.1 only (never a public interface);
 *  - every request must carry the token written to
 *    <userData>/teams-bridge.token (mode 0600). No token → 401.
 *
 * Reads/writes run inside the Teams page via webContents.executeJavaScript,
 * reusing the same DOM-scrape selectors as conversationSummary.js and the same
 * CKEditor synthetic-paste as _composeReplace.js — inlined here as page-context
 * strings because those browser-tool modules aren't reachable from
 * executeJavaScript. Keep the selectors in sync if Teams changes its markup.
 *
 * Diagnostics are shape-only (method, route, status, counts) — never message
 * content, per the project's PII logging rules.
 */

const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");

const LOG_PREFIX = "[TEAMS_BRIDGE]";
const DEFAULT_PORT = 8790;
const MAX_BODY = 64 * 1024; // a draft is small; cap to avoid unbounded buffering

// --- page-context scripts (run in the Teams renderer via executeJavaScript) ---

// Scrape the latest `limit` messages, oldest-first, grouped by thread in a
// channel. With `all`, scroll the pane to the top until no new messages load:
// the list is virtualised, so messages are collected by id on every pass.
// `div[id^="message-body-"]` is one message (post or reply, never nested); the
// cascades after it are the chat-view fallbacks from conversationSummary.
// Returns a JSON string.
function scrapeScript(limit, all = false) {
  return `(async () => {
    const MSG = 'div[id^="message-body-"]';
    const ITEM = ['[data-tid="chat-pane-item"]','div[data-tid="chat-pane-message"]','div[role="listitem"]'];
    const AUTH = ['span[id^="author-"]','[data-tid="message-author-name"]','[data-tid="messageAuthorName"]','span[itemprop="name"]'];
    const BODY = ['[data-tid="message-body"]','[data-tid="message-body-content"]','[id^="content-"]','.message-body-content','div[dir="auto"]'];
    const pick = (it, sels) => { for (const s of sels) { let el; try { el = it.querySelector(s); } catch {} const t = (el?.innerText ?? el?.textContent ?? '').trim(); if (t) return t; } return ''; };
    const idOf = (el) => (el.id.match(/\\d+$/) || [])[0] || '';
    const seen = new Map();
    const lastAuthor = new Map();
    let seq = 0;
    const collect = () => {
      let items = [...document.querySelectorAll(MSG)].filter((el) => idOf(el));
      if (!items.length) for (const s of ITEM) { const f = document.querySelectorAll(s); if (f.length) { items = [...f]; break; } }
      let added = 0;
      for (const it of items) {
        const post = it.closest('[data-tid="channel-pane-message"]');
        const id = idOf(it);
        const root = (post && idOf(post.querySelector(MSG) || post)) || id;
        // Teams omits the name on consecutive messages from the same sender.
        const a = pick(it, AUTH) || lastAuthor.get(root) || '';
        if (a) lastAuthor.set(root, a);
        let text = pick(it, BODY);
        if (!text) { const raw = (it.innerText ?? it.textContent ?? '').trim(); text = a && raw.startsWith(a) ? raw.slice(a.length).trim() : raw; }
        if (!text) continue;
        const key = id || a + '\\u0000' + text;
        if (seen.has(key)) continue;
        // Channel message ids are epoch milliseconds; grouped rows have no <time>.
        const time = it.querySelector('time');
        const at = id ? new Date(Number(id)).toISOString() : time?.getAttribute('datetime') || time?.getAttribute('aria-label') || '';
        seen.set(key, { id, root, seq: seq++, author: a || 'Unknown', at, reply: root !== id, text });
        added++;
      }
      return items[0];
    };
    const scroller = (el) => { for (let n = el?.parentElement; n; n = n.parentElement) { const oy = getComputedStyle(n).overflowY; if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n; } return null; };
    const LIMIT = ${Math.max(1, Math.floor(Number(limit))) || 20};
    const sc = ${all ? "scroller(collect())" : "(collect(), null)"};
    if (sc) {
      const atBottom = sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 50;
      const back = sc.scrollTop;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      // Step one screen at a time and wait for rows to render in the viewport:
      // only rows near it are rendered, and they appear a few hundred ms late.
      // ponytail: 3s render timeout per step; raise it if slow networks leave gaps.
      const rendered = () => { const v = sc.getBoundingClientRect(); return [...sc.querySelectorAll(MSG)].some((e) => { const r = e.getBoundingClientRect(); return r.bottom > v.top && r.top < v.bottom; }); };
      for (let idle = 0, i = 0; idle < 3 && i < 5000 && seen.size < LIMIT; i++) {
        const h = sc.scrollHeight;
        sc.scrollTop = Math.max(0, sc.scrollTop - sc.clientHeight);
        const atTop = sc.scrollTop === 0;
        for (let t = 0; t < 30 && !rendered(); t++) await sleep(100);
        await sleep(atTop ? 800 : 200);
        collect();
        idle = atTop && sc.scrollHeight === h ? idle + 1 : 0;
      }
      sc.scrollTop = atBottom ? sc.scrollHeight : back;
    }
    // Ids are millisecond timestamps, so compare numerically as strings.
    const num = (x, y) => (x.length - y.length) || (x < y ? -1 : x > y ? 1 : 0);
    const out = [...seen.values()].sort((x, y) => (x.id && y.id) ? (num(x.root, y.root) || num(x.id, y.id)) : x.seq - y.seq);
    return JSON.stringify(out.slice(-LIMIT).map(({ seq, root, ...m }) => m));
  })()`;
}

// Replace the compose-box draft with plain text via the CKEditor-compatible
// synthetic paste (select-all then paste). Mirrors _composeReplace.composeReplace.
function draftScript(text) {
  return `(async () => {
    const SEL = ['div[id^="new-message-"]','div[contenteditable="true"][role="textbox"][aria-label*="message" i]','div[contenteditable="true"][role="textbox"]','[contenteditable="true"][aria-label*="message" i]'];
    let box = null; for (const s of SEL) { box = document.querySelector(s); if (box) break; }
    if (!box) return JSON.stringify({ ok: false, error: 'compose box not found' });
    box.focus(); await new Promise(r => setTimeout(r, 30));
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', keyCode: 65, which: 65, ctrlKey: true, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 10));
    const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(String(text))});
    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return JSON.stringify({ ok: true });
  })()`;
}

// Click the Send/Post button. Mirrors _composeReplace.findSendAnchor: fast-path
// send selectors, then a Send/Post button scoped to the compose box's ancestors.
function sendScript() {
  return `(() => {
    const isSP = (b) => /^(send|post)\\b/i.test(((b.getAttribute('aria-label') || b.title || b.textContent || '')).trim());
    const SEND = ['button[data-tid="newMessageCommandBar-send"]','button[name="send"]','button[data-tid="sendMessageCommandButton"]','button[aria-label*="Send" i]','button[title*="Send" i]'];
    let btn = null; for (const s of SEND) { btn = document.querySelector(s); if (btn) break; }
    if (!btn) {
      const box = document.querySelector('div[id^="new-message-"],div[contenteditable="true"][role="textbox"]');
      let node = box?.parentElement;
      for (let i = 0; node && i < 8; i++, node = node.parentElement) { const c = [...node.querySelectorAll('button')].find(isSP); if (c) { btn = c; break; } }
    }
    if (!btn) return JSON.stringify({ ok: false, error: 'send button not found' });
    btn.click();
    return JSON.stringify({ ok: true });
  })()`;
}

// Send a message to the signed-in user's own self-chat ("Notes to self").
// `userId` is the current user's oid GUID — resolved in the route by REUSING
// GraphApiClient.getUserProfile() (same source as /whoami), not re-derived here.
// Opens the self-chat via Teams' internal chatWithUsers (the same call
// resolveConversation uses), then drafts + sends. Three guards prevent a misfire
// onto the wrong conversation if navigation silently fails:
//   - abort if the navigation API is missing / throws;
//   - abort if the conversation signature (url + first message) did NOT change
//     after chatWithUsers — a silent no-op leaves us in the previous chat, and
//     sending there could hit a colleague;
//   - abort if the opened view has a subject field, i.e. a channel composer —
//     the exact shape behind the earlier accidental channel post.
function selfScript(userId, text) {
  return `(async () => {
    // 1. signature of the CURRENT conversation, to prove navigation moved us
    const sig = () => location.href + '|' + ((document.querySelector('[data-tid="chat-pane-item"], div[data-tid="chat-pane-message"], div[role="listitem"]') || {}).textContent || '').slice(0, 160);
    const before = sig();

    // 2. open the self-chat via Teams' internal navigation
    const cs = window.teamsForLinuxReactHandler && window.teamsForLinuxReactHandler._getTeams2CoreServices && window.teamsForLinuxReactHandler._getTeams2CoreServices();
    const chat = cs && cs.entityCommanding && cs.entityCommanding.chat;
    if (!chat || !chat.chatWithUsers) return JSON.stringify({ ok: false, error: 'Teams navigation API unavailable' });
    try { await chat.chatWithUsers([${JSON.stringify("8:orgid:" + userId)}]); } catch (e) { return JSON.stringify({ ok: false, error: 'chatWithUsers failed: ' + (e && e.message) }); }
    await new Promise(r => setTimeout(r, 2000));

    // 3. GUARD: refuse if the conversation didn't change (chatWithUsers no-op) —
    //    prevents sending into whatever chat was open before.
    if (sig() === before) return JSON.stringify({ ok: false, error: 'conversation did not change after chatWithUsers (no-op); refusing to send' });

    // 4. locate compose box; refuse to send if it's a channel composer (subject field)
    const SEL = ['div[id^="new-message-"]','div[contenteditable="true"][role="textbox"][aria-label*="message" i]','div[contenteditable="true"][role="textbox"]'];
    let box = null; for (const s of SEL) { box = document.querySelector(s); if (box) break; }
    if (!box) return JSON.stringify({ ok: false, error: 'self-chat opened but no compose box found' });
    if (document.querySelector('input[placeholder*="subject" i], [aria-label*="subject" i]')) {
      return JSON.stringify({ ok: false, error: 'open view looks like a channel (subject field); refusing to send' });
    }

    // 5. draft
    box.focus(); await new Promise(r => setTimeout(r, 50));
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', keyCode: 65, which: 65, ctrlKey: true, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 10));
    const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(String(text))});
    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 120));

    // 6. send
    const isSP = (b) => /^(send|post)\\b/i.test(((b.getAttribute('aria-label') || b.title || b.textContent || '')).trim());
    const SEND = ['button[data-tid="newMessageCommandBar-send"]','button[name="send"]','button[data-tid="sendMessageCommandButton"]','button[aria-label*="Send" i]','button[title*="Send" i]'];
    let btn = null; for (const s of SEND) { btn = document.querySelector(s); if (btn) break; }
    if (!btn) { let node = box.parentElement; for (let i = 0; node && i < 8; i++, node = node.parentElement) { const c = [...node.querySelectorAll('button')].find(isSP); if (c) { btn = c; break; } } }
    if (!btn) return JSON.stringify({ ok: false, drafted: true, error: 'drafted to self but send button not found' });
    btn.click();
    return JSON.stringify({ ok: true, sent: true });
  })()`;
}

// Given Graph /me/chats?$expand=lastMessagePreview values, return the unread
// ones as {id, topic, from, preview, at}. A chat is unread when its last message
// is newer than the user's read viewpoint (or there's no viewpoint yet). Pure —
// exported for unit testing. Note: covers 1:1/group chats, not channel posts.
function unreadFromChats(chats) {
  const out = [];
  for (const c of chats || []) {
    const preview = c.lastMessagePreview;
    const at = preview?.createdDateTime;
    if (!at) continue;
    const readAt = c.viewpoint?.lastMessageReadDateTime;
    if (readAt && new Date(readAt) >= new Date(at)) continue;
    out.push({
      id: c.id,
      topic: c.topic || null,
      from: preview?.from?.user?.displayName || null,
      preview: String(preview?.body?.content || "").replace(/<[^>]+>/g, "").slice(0, 200),
      at,
    });
  }
  return out;
}

// Scrape the Teams Activity feed (the bell — @mentions, replies, reactions about
// you) from whatever view is open. First-pass selector cascade; if nothing
// matches it returns a `debug` block (url + data-tids that look activity-related)
// so the selectors can be refined against the live DOM.
function activityScript() {
  return `(() => {
    const CONTAINERS = ['[data-tid="activityFeed"]','[data-tid="activity-feed"]','[role="feed"]','[aria-label*="Activity" i]'];
    const ITEMS = ['[data-tid="activityFeedItem"]','[data-tid^="activity"]','[role="feed"] [role="listitem"]','div[role="listitem"]'];
    let container = null, cSel = '';
    for (const s of CONTAINERS) { const el = document.querySelector(s); if (el) { container = el; cSel = s; break; } }
    let items = [], iSel = '';
    for (const s of ITEMS) { const f = (container || document).querySelectorAll(s); if (f.length) { items = [...f]; iSel = s; break; } }
    const list = items.slice(0, 30).map(it => (it.innerText || it.textContent || '').trim().replace(/\\n{2,}/g, '\\n').slice(0, 300)).filter(Boolean);
    const debug = list.length ? undefined : {
      url: location.href,
      containerFound: cSel || null,
      candidates: [...document.querySelectorAll('[data-tid]')].map(e => e.getAttribute('data-tid')).filter(t => /activ|feed|notif|mention/i.test(t)).slice(0, 20),
    };
    return JSON.stringify({ containerSelector: cSel, itemSelector: iSel, count: list.length, items: list, debug });
  })()`;
}

// The app's shared Microsoft Graph client (app/graphApi), injected by index.js
// via setGraphClient() when config `graphApi.enabled` is true; null otherwise.
// /whoami reuses its getUserProfile() (GET /me) rather than reinvent identity
// detection.
let graphClient = null;
function setGraphClient(client) {
  graphClient = client;
}

// --- token ---

function tokenPath() {
  return path.join(app.getPath("userData"), "teams-bridge.token");
}

// Generate a fresh token each start and write it 0600 so only this user can read
// it. Returned to the caller so the request handler can compare in constant time.
function writeToken() {
  const token = crypto.randomBytes(24).toString("hex");
  const p = tokenPath();
  fs.writeFileSync(p, token, { mode: 0o600 });
  fs.chmodSync(p, 0o600); // enforce mode even if the file pre-existed
  return token;
}

function tokenOk(req, token) {
  const got = req.headers["x-bridge-token"];
  if (typeof got !== "string" || got.length !== token.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(token));
}

// --- server ---

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

async function handle(req, res, webContents, token) {
  const url = new URL(req.url, "http://127.0.0.1");
  const route = `${req.method} ${url.pathname}`;
  if (!tokenOk(req, token)) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    console.warn(`${LOG_PREFIX} 401`, { route });
    return;
  }
  try {
    if (req.method === "GET" && url.pathname === "/whoami") {
      if (!graphClient) {
        sendJson(res, 503, {
          ok: false,
          error: "Graph API not enabled — set config graphApi.enabled=true and restart",
        });
        return;
      }
      // Reuse the app's Graph client (GET /me) — don't reinvent identity.
      const profile = await graphClient.getUserProfile();
      if (!profile?.success) {
        sendJson(res, 502, { ok: false, error: profile?.error || "getUserProfile failed" });
        return;
      }
      const d = profile.data || {};
      sendJson(res, 200, {
        ok: true,
        user: {
          id: d.id ?? null,
          displayName: d.displayName ?? null,
          mail: d.mail ?? null,
          userPrincipalName: d.userPrincipalName ?? null,
        },
      });
      console.info(`${LOG_PREFIX} ok`, { route }); // no PII (name/mail) in logs
      return;
    }
    if (req.method === "GET" && url.pathname === "/unread") {
      if (!graphClient) {
        sendJson(res, 503, {
          ok: false,
          error: "Graph API not enabled — set config graphApi.enabled=true and restart",
        });
        return;
      }
      const chats = await graphClient.getChatsWithPreview(50);
      if (!chats?.success) {
        sendJson(res, 502, { ok: false, error: chats?.error || "listing chats failed" });
        return;
      }
      const unread = unreadFromChats(chats.data?.value);
      sendJson(res, 200, { ok: true, unread });
      console.info(`${LOG_PREFIX} ok`, { route, unread: unread.length }); // count only, no content
      return;
    }
    if (req.method === "GET" && url.pathname === "/mentions") {
      // Scrapes the OPEN Activity feed. Open the bell/Activity view first.
      const result = JSON.parse(await webContents.executeJavaScript(activityScript()));
      sendJson(res, 200, { ok: true, ...result });
      console.info(`${LOG_PREFIX} ok`, { route, count: result.count });
      return;
    }
    if (req.method === "GET" && url.pathname === "/messages") {
      const all = url.searchParams.get("all") === "1";
      const limit = Math.min(Number(url.searchParams.get("limit")) || (all ? 2000 : 20), 2000);
      const json = await webContents.executeJavaScript(scrapeScript(limit, all));
      const messages = JSON.parse(json);
      sendJson(res, 200, { ok: true, messages });
      console.info(`${LOG_PREFIX} ok`, { route, count: messages.length });
      return;
    }
    if (req.method === "POST" && url.pathname === "/draft") {
      const raw = await readBody(req);
      const text = String(JSON.parse(raw || "{}").text ?? "");
      if (!text.trim()) {
        sendJson(res, 400, { ok: false, error: "empty text" });
        return;
      }
      const json = await webContents.executeJavaScript(draftScript(text));
      const result = JSON.parse(json);
      sendJson(res, result.ok ? 200 : 502, result);
      console.info(`${LOG_PREFIX} ok`, { route, chars: text.length, wrote: result.ok });
      return;
    }
    if (req.method === "POST" && url.pathname === "/send") {
      if (process.env.TFL_BRIDGE_ALLOW_SEND !== "1") {
        sendJson(res, 403, { ok: false, error: "send disabled; set TFL_BRIDGE_ALLOW_SEND=1" });
        console.warn(`${LOG_PREFIX} send refused (disabled)`, { route });
        return;
      }
      const json = await webContents.executeJavaScript(sendScript());
      const result = JSON.parse(json);
      sendJson(res, result.ok ? 200 : 502, result);
      console.info(`${LOG_PREFIX} ok`, { route, sent: result.ok });
      return;
    }
    if (req.method === "POST" && url.pathname === "/self") {
      // Send to the user's own self-chat. Not gated by TFL_BRIDGE_ALLOW_SEND:
      // it navigates to the self-chat first and refuses on a channel view, so it
      // can only ever post to yourself.
      if (!graphClient) {
        sendJson(res, 503, {
          ok: false,
          error: "Graph API not enabled — set config graphApi.enabled=true and restart",
        });
        return;
      }
      const raw = await readBody(req);
      const text = String(JSON.parse(raw || "{}").text ?? "");
      if (!text.trim()) {
        sendJson(res, 400, { ok: false, error: "empty text" });
        return;
      }
      // Reuse getUserProfile() for the id (same source as /whoami).
      const profile = await graphClient.getUserProfile();
      const uid = profile?.data?.id;
      if (!profile?.success || !uid) {
        sendJson(res, 502, { ok: false, error: profile?.error || "getUserProfile failed" });
        return;
      }
      const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!GUID.test(uid)) {
        sendJson(res, 502, { ok: false, error: "unexpected user id format" });
        return;
      }
      const result = JSON.parse(await webContents.executeJavaScript(selfScript(uid, text)));
      sendJson(res, result.ok ? 200 : 502, result);
      console.info(`${LOG_PREFIX} ok`, { route, chars: text.length, sent: !!result.sent });
      return;
    }
    sendJson(res, 404, { ok: false, error: "not found" });
  } catch (err) {
    // Mechanics only — never message content.
    console.error(`${LOG_PREFIX} handler error`, { route, message: err.message });
    sendJson(res, 500, { ok: false, error: "internal error" });
  }
}

// Start the bridge. No-op unless TFL_BRIDGE=1. `webContents` is the main Teams
// window's webContents (mainAppWindow's `window.webContents`).
function start(webContents) {
  if (process.env.TFL_BRIDGE !== "1") return null;
  if (!webContents) {
    console.warn(`${LOG_PREFIX} no webContents; not starting`);
    return null;
  }
  const port = Number(process.env.TFL_BRIDGE_PORT) || DEFAULT_PORT;
  let token;
  try {
    token = writeToken();
  } catch (err) {
    console.error(`${LOG_PREFIX} could not write token; not starting`, { message: err.message });
    return null;
  }
  const server = http.createServer((req, res) => handle(req, res, webContents, token));
  server.on("error", (err) => console.error(`${LOG_PREFIX} server error`, { message: err.message }));
  server.listen(port, "127.0.0.1", () => {
    console.info(`${LOG_PREFIX} listening on 127.0.0.1:${port}`, {
      sendEnabled: process.env.TFL_BRIDGE_ALLOW_SEND === "1",
      tokenFile: tokenPath(),
    });
  });
  return server;
}

module.exports = {
  start,
  setGraphClient,
  scrapeScript,
  draftScript,
  sendScript,
  selfScript,
  activityScript,
  unreadFromChats,
};
