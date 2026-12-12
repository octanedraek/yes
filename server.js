// 67 AI - live chat server (plain JavaScript).
//
// Visitors chat at "/". The team answers from "/admin" (code in ADMIN_CODE).
// Replies show at once over WebSocket. Chats are kept in memory and saved to data/chats.json.
//
// Run: bun server.js
// Env: PORT (Render sets it), ADMIN_CODE (default admin67)

const PORT = Number(process.env.APP_PORT ?? process.env.PORT ?? 4173);
const ADMIN_CODE = process.env.ADMIN_CODE ?? "admin67";
const ROOT = new URL("./public/", import.meta.url);
const DATA_FILE = new URL("./data/chats.json", import.meta.url);

/** @type {Map<string, any>} */
const sessions = new Map();
/** @type {Set<any>} */
const admins = new Set();
/** @type {Map<string, Set<any>>} */
const visitorSockets = new Map();

function newId() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

function now() {
  return Date.now();
}

/** One stable admin token per code, so a server restart does not log you out. */
async function makeAdminToken() {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(ADMIN_CODE + "::67ai"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("admin"));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const ADMIN_TOKEN = await makeAdminToken();

let saveChain = Promise.resolve();

/** Writes the chats to disk. Writes run one after another, so they never overlap. */
function save() {
  saveChain = saveChain.then(async () => {
    try {
      await Bun.write(DATA_FILE, JSON.stringify([...sessions.values()]));
    } catch (error) {
      console.error("Could not save chats:", error);
    }
  });
  return saveChain;
}

async function load() {
  try {
    const list = JSON.parse(await Bun.file(DATA_FILE).text());
    for (const s of list) {
      if (s && typeof s.id === "string" && Array.isArray(s.messages)) sessions.set(s.id, s);
    }
  } catch {
    // No saved chats yet.
  }
}

function sendTo(ws, data) {
  try {
    ws.send(JSON.stringify(data));
  } catch {
    // The socket closed. Drop it.
  }
}

function pushToVisitors(sid, data) {
  const set = visitorSockets.get(sid);
  if (!set) return;
  for (const ws of set) sendTo(ws, data);
}

/** Newest chat first. This is the "Recent chats" list. */
function recentChats() {
  return [...sessions.values()].sort((a, b) => b.updated - a.updated);
}

function broadcastAdmins() {
  const list = recentChats();
  for (const ws of admins) sendTo(ws, { type: "sessions", sessions: list });
}

function getSession(sid) {
  let s = sessions.get(sid);
  if (!s) {
    s = { id: sid, name: "", created: now(), updated: now(), waiting: false, messages: [] };
    sessions.set(sid, s);
  }
  return s;
}

function addMessage(s, from, text) {
  const msg = { id: newId(), from, text, at: now() };
  s.messages.push(msg);
  s.updated = msg.at;
  return msg;
}

function cleanText(value) {
  return typeof value === "string" ? value.trim().slice(0, 4000) : "";
}

function cleanName(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 24);
}

function validSid(value) {
  return typeof value === "string" && /^[a-z0-9]{6,32}$/.test(value) ? value : newId();
}

function handleVisitorName(ws, data) {
  const name = cleanName(data.name);
  if (!name) return;
  ws.data.name = name;
  const s = sessions.get(ws.data.sid);
  if (s) {
    s.name = name;
    broadcastAdmins();
    void save();
  }
}

function handleVisitorMessage(ws, data) {
  if (data.type !== "send") return;
  const text = cleanText(data.text);
  if (!text) return;
  const s = getSession(ws.data.sid);
  if (ws.data.name) s.name = ws.data.name;
  const msg = addMessage(s, "visitor", text);
  s.waiting = true;
  pushToVisitors(s.id, { type: "message", message: msg });
  broadcastAdmins();
  void save();
}

function handleAdminMessage(data) {
  if (data.type !== "reply") return;
  const sid = typeof data.sid === "string" ? data.sid : "";
  const text = cleanText(data.text);
  const s = sessions.get(sid);
  if (!s || !text) return;
  const msg = addMessage(s, "admin", text);
  s.waiting = false;
  pushToVisitors(s.id, { type: "message", message: msg });
  broadcastAdmins();
  void save();
}

async function handleStatic(pathname) {
  const name =
    pathname === "/" || pathname === "/index.html"
      ? "index.html"
      : pathname === "/admin" || pathname === "/admin/"
        ? "admin.html"
        : pathname.slice(1);

  if (!/^[a-zA-Z0-9._-]+$/.test(name)) return new Response("Not found", { status: 404 });

  const file = Bun.file(new URL(name, ROOT));
  if (!(await file.exists())) return new Response("Not found", { status: 404 });
  return new Response(file, { headers: { "cache-control": "no-store" } });
}

await load();
void save();

const server = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  async fetch(request, srv) {
    const url = new URL(request.url);

    if (url.pathname === "/api/admin/login") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      const body = await request.json().catch(() => null);
      if (!body || body.code !== ADMIN_CODE) {
        return Response.json({ error: "Wrong code." }, { status: 401 });
      }
      return Response.json({ token: ADMIN_TOKEN });
    }

    if (url.pathname === "/ws") {
      const role = url.searchParams.get("role") === "admin" ? "admin" : "visitor";
      if (role === "admin" && url.searchParams.get("token") !== ADMIN_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }
      const sid = validSid(url.searchParams.get("sid"));
      const ok = srv.upgrade(request, { data: { role, sid, name: "" } });
      return ok ? undefined : new Response("Upgrade failed", { status: 400 });
    }

    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    return handleStatic(url.pathname);
  },
  websocket: {
    open(ws) {
      if (ws.data.role === "admin") {
        admins.add(ws);
        sendTo(ws, { type: "sessions", sessions: recentChats() });
        return;
      }
      // A chat is only created when the visitor writes something.
      const sid = ws.data.sid;
      const s = sessions.get(sid);
      let set = visitorSockets.get(sid);
      if (!set) {
        set = new Set();
        visitorSockets.set(sid, set);
      }
      set.add(ws);
      sendTo(ws, { type: "welcome", sid, name: s ? s.name : "", messages: s ? s.messages : [] });
      if (s) broadcastAdmins();
    },
    message(ws, raw) {
      let data;
      try {
        data = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (ws.data.role === "admin") handleAdminMessage(data);
      else if (data.type === "name") handleVisitorName(ws, data);
      else handleVisitorMessage(ws, data);
    },
    close(ws) {
      if (ws.data.role === "admin") {
        admins.delete(ws);
        return;
      }
      const set = visitorSockets.get(ws.data.sid);
      if (set) set.delete(ws);
      if (set && set.size === 0) visitorSockets.delete(ws.data.sid);
    },
  },
});

console.log(`67 AI on port ${server.port}`);
