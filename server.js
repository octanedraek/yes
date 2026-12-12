// 67 AI - live chat server (plain JavaScript).
//
// Visitors chat at "/". The team answers from "/admin" (code in ADMIN_CODE).
// Replies show at once over WebSocket. Chats are kept in memory and saved to data/chats.json.
// Locked devices and the maintenance switch are saved to data/state.json.
// Uploaded files are saved to data/uploads/. On Render free plan those files are cleared on restart.
//
// Run: bun server.js
// Env: PORT (Render sets it), ADMIN_CODE (default admin67)

const PORT = Number(process.env.APP_PORT ?? process.env.PORT ?? 4173);
const ADMIN_CODE = process.env.ADMIN_CODE ?? "admin67";
const ROOT = new URL("./public/", import.meta.url);
const DATA_FILE = new URL("./data/chats.json", import.meta.url);
const STATE_FILE = new URL("./data/state.json", import.meta.url);
const UPLOAD_DIR = new URL("./data/uploads/", import.meta.url);

const MAX_FILE = 8 * 1024 * 1024;

/** File types a visitor or the team may attach. */
const FILE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  mov: "video/quicktime",
};

/** @type {Map<string, any>} */
const sessions = new Map();
/** @type {Set<any>} */
const admins = new Set();
/** @type {Set<any>} */
const visitors = new Set();
/** @type {Set<string>} Device ids that may not send messages. */
const blockedDevices = new Set();

let maintenance = false;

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

/** Writes chats and settings to disk. Writes run one after another, so they never overlap. */
function save() {
  saveChain = saveChain.then(async () => {
    try {
      await Bun.write(DATA_FILE, JSON.stringify([...sessions.values()]));
      await Bun.write(
        STATE_FILE,
        JSON.stringify({ maintenance, blockedDevices: [...blockedDevices] }),
      );
    } catch (error) {
      console.error("Could not save:", error);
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
  try {
    const state = JSON.parse(await Bun.file(STATE_FILE).text());
    maintenance = !!state.maintenance;
    for (const d of state.blockedDevices ?? []) blockedDevices.add(d);
  } catch {
    // No saved settings yet.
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
  for (const ws of visitors) if (ws.data.sid === sid) sendTo(ws, data);
}

function pushToDevice(deviceId, data) {
  if (!deviceId) return;
  for (const ws of visitors) if (ws.data.deviceId === deviceId) sendTo(ws, data);
}

function visitorState(deviceId) {
  return { type: "state", locked: blockedDevices.has(deviceId), maintenance };
}

/** Newest chat first. This is the "Recent chats" list. */
function recentChats() {
  return [...sessions.values()]
    .sort((a, b) => b.updated - a.updated)
    .map((s) => ({ ...s, locked: blockedDevices.has(s.deviceId) }));
}

function broadcastAdmins() {
  const payload = { type: "sessions", sessions: recentChats(), meta: { maintenance } };
  for (const ws of admins) sendTo(ws, payload);
}

function getSession(sid) {
  let s = sessions.get(sid);
  if (!s) {
    s = {
      id: sid,
      deviceId: "",
      name: "",
      created: now(),
      updated: now(),
      waiting: false,
      messages: [],
      ip: "",
      agent: "",
      lang: "",
    };
    sessions.set(sid, s);
  }
  return s;
}

/** Keeps the network info of a chat up to date. */
function applyVisitorMeta(s, ws) {
  if (ws.data.deviceId) s.deviceId = ws.data.deviceId;
  if (ws.data.ip) s.ip = ws.data.ip;
  if (ws.data.agent) s.agent = ws.data.agent;
  if (ws.data.lang) s.lang = ws.data.lang;
}

function addMessage(s, from, text, file) {
  const msg = { id: newId(), from, text, at: now() };
  if (file) msg.file = file;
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

function cleanFileName(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
}

/** Only links that point to our own uploads folder are accepted. */
function cleanFile(value) {
  if (!value || typeof value !== "object") return null;
  const url = typeof value.url === "string" ? value.url : "";
  if (!/^\/uploads\/[a-f0-9]{16,64}\.[a-z0-9]{1,5}$/.test(url)) return null;
  const name = cleanFileName(value.name) || "file";
  const type = typeof value.type === "string" ? value.type.slice(0, 100) : "application/octet-stream";
  const size = Number(value.size) > 0 ? Number(value.size) : 0;
  return { url, name, type, size };
}

function validId(value) {
  return typeof value === "string" && /^[a-z0-9]{6,32}$/.test(value) ? value : "";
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
  const s = getSession(ws.data.sid);
  applyVisitorMeta(s, ws);
  if (blockedDevices.has(ws.data.deviceId)) {
    sendTo(ws, { type: "state", locked: true, maintenance });
    return;
  }
  if (maintenance) {
    sendTo(ws, { type: "state", locked: false, maintenance: true });
    return;
  }
  const text = cleanText(data.text);
  const file = cleanFile(data.file);
  if (!text && !file) return;
  if (ws.data.name) s.name = ws.data.name;
  const msg = addMessage(s, "visitor", text, file);
  s.waiting = true;
  pushToVisitors(s.id, { type: "message", message: msg });
  broadcastAdmins();
  void save();
}

function handleAdminMessage(data) {
  if (data.type !== "reply") return;
  const sid = typeof data.sid === "string" ? data.sid : "";
  const text = cleanText(data.text);
  const file = cleanFile(data.file);
  const s = sessions.get(sid);
  if (!s || (!text && !file)) return;
  const msg = addMessage(s, "admin", text, file);
  s.waiting = false;
  pushToVisitors(s.id, { type: "message", message: msg });
  broadcastAdmins();
  void save();
}

function handleAdminAction(data) {
  if (data.type !== "action") return;
  const action = data.action;

  if (action === "maintenance") {
    maintenance = !!data.on;
    for (const ws of visitors) sendTo(ws, visitorState(ws.data.deviceId));
    broadcastAdmins();
    void save();
    return;
  }

  const sid = typeof data.sid === "string" ? data.sid : "";
  const s = sessions.get(sid);
  if (!s) return;

  if (action === "lock" || action === "unlock") {
    if (!s.deviceId) return;
    if (action === "lock") blockedDevices.add(s.deviceId);
    else blockedDevices.delete(s.deviceId);
    for (const ws of visitors) {
      if (ws.data.deviceId === s.deviceId) sendTo(ws, visitorState(s.deviceId));
    }
    broadcastAdmins();
    void save();
    return;
  }

  if (action === "delete") {
    sessions.delete(sid);
    for (const ws of [...visitors]) {
      if (ws.data.sid === sid) {
        sendTo(ws, { type: "deleted" });
      }
    }
    broadcastAdmins();
    void save();
  }
}

function extOf(name) {
  const m = /\.([a-zA-Z0-9]{1,5})$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

/** Saves one uploaded file and returns the details for a message. */
async function saveUpload(request) {
  const raw = cleanFileName(request.headers.get("x-file-name") || "file");
  const ext = extOf(raw);
  if (!FILE_TYPES[ext]) return { error: "That file type is not allowed." };
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_FILE) return { error: "That file is larger than 8 MB." };
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length) return { error: "The file is empty." };
  if (bytes.length > MAX_FILE) return { error: "That file is larger than 8 MB." };
  const name = crypto.randomUUID().replace(/-/g, "").slice(0, 32) + "." + ext;
  await Bun.write(new URL(name, UPLOAD_DIR), bytes);
  return {
    url: "/uploads/" + name,
    name: raw,
    type: FILE_TYPES[ext],
    size: bytes.length,
  };
}

async function handleStatic(pathname) {
  if (pathname.startsWith("/uploads/")) {
    const name = pathname.slice("/uploads/".length);
    if (!/^[a-f0-9]{16,64}\.[a-z0-9]{1,5}$/.test(name)) return new Response("Not found", { status: 404 });
    const file = Bun.file(new URL(name, UPLOAD_DIR));
    if (!(await file.exists())) return new Response("Not found", { status: 404 });
    return new Response(file, {
      headers: {
        "cache-control": "no-store",
        "content-disposition": "inline; filename=\"" + name + "\"",
      },
    });
  }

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

    if (url.pathname === "/api/upload") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      const isAdmin = url.searchParams.get("role") === "admin";
      if (isAdmin && url.searchParams.get("token") !== ADMIN_TOKEN) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      if (maintenance && !isAdmin) {
        return Response.json({ error: "The site is locked for maintenance." }, { status: 423 });
      }
      const result = await saveUpload(request).catch(() => ({ error: "Upload failed." }));
      if (result.error) return Response.json({ error: result.error }, { status: 400 });
      return Response.json(result);
    }

    if (url.pathname === "/ws") {
      const role = url.searchParams.get("role") === "admin" ? "admin" : "visitor";
      if (role === "admin" && url.searchParams.get("token") !== ADMIN_TOKEN) {
        return new Response("Unauthorized", { status: 401 });
      }
      let ip = "";
      try {
        ip = srv.requestIP(request)?.address ?? "";
      } catch {
        ip = "";
      }
      if (!ip) ip = (request.headers.get("x-forwarded-for") || "").split(",")[0].trim();

      const sid = validId(url.searchParams.get("sid")) || newId();
      let deviceId = validId(url.searchParams.get("device"));
      if (!deviceId) deviceId = newId();

      const data = {
        role,
        sid,
        deviceId,
        ip: ip.slice(0, 60),
        agent: (request.headers.get("user-agent") || "").slice(0, 300),
        lang: (request.headers.get("accept-language") || "").slice(0, 60),
        name: "",
      };
      const ok = srv.upgrade(request, { data });
      return ok ? undefined : new Response("Upgrade failed", { status: 400 });
    }

    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    return handleStatic(url.pathname);
  },
  websocket: {
    open(ws) {
      if (ws.data.role === "admin") {
        admins.add(ws);
        sendTo(ws, { type: "sessions", sessions: recentChats(), meta: { maintenance } });
        return;
      }
      // A chat is only created when the visitor writes something.
      visitors.add(ws);
      const sid = ws.data.sid;
      const s = sessions.get(sid);
      if (s) applyVisitorMeta(s, ws);
      sendTo(ws, {
        type: "welcome",
        sid,
        deviceId: ws.data.deviceId,
        name: s ? s.name : "",
        messages: s ? s.messages : [],
        locked: blockedDevices.has(ws.data.deviceId),
        maintenance,
      });
      if (s) broadcastAdmins();
    },
    message(ws, raw) {
      let data;
      try {
        data = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (ws.data.role === "admin") {
        if (data.type === "action") handleAdminAction(data);
        else handleAdminMessage(data);
      } else if (data.type === "name") handleVisitorName(ws, data);
      else handleVisitorMessage(ws, data);
    },
    close(ws) {
      if (ws.data.role === "admin") {
        admins.delete(ws);
        return;
      }
      visitors.delete(ws);
    },
  },
});

console.log(`67 AI on port ${server.port}`);
