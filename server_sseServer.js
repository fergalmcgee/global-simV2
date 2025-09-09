// server_sse.js
// Simple SSE backend with multi-room support (30+ games).
// Features:
// - Rooms: /api/rooms/:roomId/* and /sse/:roomId (roomId can be 1..30 or any string)
// - Admin auth: POST /api/rooms/:roomId/admin/login  (password set via /setup)
//   Bootstrap: /setup accepts header x-admin-code: admin when no admin password exists
// - Player auth: POST /api/rooms/:roomId/player/login  (by PIN; returns country token)
// - State: GET /api/rooms/:roomId/state (viewer-filtered; hides values as configured)
// - Commands: POST /api/rooms/:roomId/command
//     {type:'transferWealth'|'transferInfluence', fromId, toId, amount} (1..5)
// - Admin setup: POST /api/rooms/:roomId/setup with countries + hide flags, etc.
// - SSE: GET /sse/:roomId  (send x-admin-token or x-country-token headers to get a
//        filtered stream for that viewer; observers get public view)

"use strict";

const http = require("http");
const url = require("url");
const fs = require("fs").promises;
const fss = require("fs");
const path = require("path");
const crypto = require("crypto");

const PUBLIC_DIR = path.join(__dirname, "public");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};
async function serveStatic(pathname, res) {
  try {
    let filePath = pathname;
    if (!filePath || filePath === "/") filePath = "/index.html";
    // sanitize
    filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, "");
    const abs = path.join(PUBLIC_DIR, filePath);
    if (!fss.existsSync(abs)) return false;
    const stat = fss.statSync(abs);
    const target = stat.isDirectory() ? path.join(abs, "index.html") : abs;
    const ext = path.extname(target).toLowerCase();
    const type = MIME[ext] || "application/octet-stream";
    const buf = await fs.readFile(target);
    res.writeHead(200, { "Content-Type": type });
    res.end(buf);
    return true;
  } catch {
    return false;
  }
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "Content-Type,x-admin-token,x-admin-code,x-country-token",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
};
function cors(res) {
  for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
}
function sendJSON(res, code, obj) {
  cors(res);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

const PORT = process.env.PORT ? Number(process.env.PORT) : 8080;
const DATA_DIR = path.join(__dirname, "data");

function uid() {
  return crypto.randomBytes(12).toString("hex");
}
function genSalt() {
  return crypto.randomBytes(16).toString("hex");
}
function hashPw(pw, salt) {
  return crypto
    .createHash("sha256")
    .update(String(pw) + ":" + String(salt))
    .digest("hex");
}
function sendJSON(res, code, obj) {
  cors(res);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}
async function readJSON(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8") || "{}";
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
function apiError(code, msg) {
  const err = new Error(msg);
  err.statusCode = code;
  return err;
}

// -------------------- Room store --------------------
/** room = {
 *   state: { title, countries:[{id,name,wealth,influence,hideWealth,hideInfluence,token,pinHash,pinSalt}], admin:{salt,hash}, log:[] },
 *   clients: Set<{res, viewer:{role:'admin'|'player'|'observer', countryId?:string}}>
 *   adminTokens: Set<string>,
 *   countryTokens: Map<string, string> // token -> countryId
 * }
 */
const rooms = new Map();

async function ensureDataDir() {
  if (!fss.existsSync(DATA_DIR)) fss.mkdirSync(DATA_DIR, { recursive: true });
}
function roomPath(roomId) {
  return path.join(DATA_DIR, String(roomId), "state.json");
}

async function loadRoom(roomId) {
  await ensureDataDir();
  const dir = path.dirname(roomPath(roomId));
  if (!fss.existsSync(dir)) fss.mkdirSync(dir, { recursive: true });
  let state;
  try {
    const raw = await fs.readFile(roomPath(roomId), "utf8");
    state = JSON.parse(raw);
  } catch {
    state = {
      title: `Game ${roomId}`,
      countries: [],
      admin: { salt: genSalt(), hash: null },
      log: [],
    };
  }

  // NEW: self-heal old schemas
  if (!state || typeof state !== "object") state = {};
  if (!state.admin || typeof state.admin !== "object") {
    state.admin = { salt: genSalt(), hash: null };
  }
  if (!Array.isArray(state.countries)) state.countries = [];
  if (!Array.isArray(state.log)) state.log = [];

  const r = {
    state,
    clients: new Set(),
    adminTokens: new Set(),
    countryTokens: new Map(),
  };
  rooms.set(roomId, r);
  return r;
}

async function getRoom(roomId) {
  return rooms.get(roomId) || loadRoom(roomId);
}
async function persistRoom(roomId) {
  const r = rooms.get(roomId);
  if (!r) return;
  await fs.writeFile(
    roomPath(roomId),
    JSON.stringify(r.state, null, 2),
    "utf8"
  );
}

// -------------------- Viewing & privacy --------------------
function computeView(state, viewer) {
  // Defensive defaults so we never throw
  const st = state && typeof state === "object" ? state : {};
  const isAdmin = viewer?.role === "admin";
  const myId = viewer?.role === "player" ? viewer.countryId : null;
  const list = Array.isArray(st.countries) ? st.countries : [];
  const log = Array.isArray(st.log) ? st.log : [];

  return {
    title: st.title || "",
    countries: list.map((c) => {
      const showInf = isAdmin || c.id === myId || !c.hideInfluence;
      const showWea = isAdmin || c.id === myId || !c.hideWealth;
      return {
        id: c.id,
        name: String(c.name || ""),
        influence: showInf ? Number(c.influence || 0) : null,
        wealth: showWea ? Number(c.wealth || 0) : null,
        ...(isAdmin
          ? {
              hideInfluence: !!c.hideInfluence,
              hideWealth: !!c.hideWealth,
            }
          : {}),
      };
    }),
    log: log.slice(0, 100),
  };
}

function pushToRoom(roomId) {
  const r = rooms.get(roomId);
  if (!r) return;
  for (const client of r.clients) {
    const view = computeView(r.state, client.viewer);
    try {
      client.res.write(
        `data: ${JSON.stringify({ type: "state", state: view })}\n\n`
      );
    } catch {
      // client likely disconnected; will be cleaned up on 'close'
    }
  }
}

// -------------------- Auth helpers --------------------
function getAdminFromHeader(req, r) {
  const tok = req.headers["x-admin-token"];
  if (tok && r.adminTokens.has(String(tok))) return true;

  // Ensure admin object exists (self-heal)
  const admin =
    r.state.admin || (r.state.admin = { salt: genSalt(), hash: null });

  // Bootstrap path: allow x-admin-code: admin ONLY if password not set yet
  const code = req.headers["x-admin-code"];
  if (!admin.hash && code === "admin") return true;

  return false;
}

function requireAdmin(req, r) {
  if (!getAdminFromHeader(req, r)) throw apiError(401, "Admin auth required");
}
function getPlayerCountryId(req, r) {
  const tok = req.headers["x-country-token"];
  if (!tok) return null;
  return r.countryTokens.get(String(tok)) || null;
}
function requirePlayer(req, r) {
  const cid = getPlayerCountryId(req, r);
  if (!cid) throw apiError(401, "Player auth required");
  return cid;
}

// -------------------- Core actions --------------------
function applyWealthTransfer(state, { fromId, toId, amount }) {
  const from = state.countries.find((c) => c.id === fromId);
  const to = state.countries.find((c) => c.id === toId);
  if (!from || !to) throw apiError(400, "Invalid country id");

  amount = Math.floor(Number(amount) || 0);
  if (amount <= 0 || amount > 5)
    throw apiError(400, "Wealth transfer must be 1–5 points");
  if ((from.wealth | 0) < amount) throw apiError(400, "Insufficient wealth");

  from.wealth -= amount;
  to.wealth += amount;

  const evt = {
    id: uid(),
    t: Date.now(),
    type: "transferWealth",
    fromId,
    toId,
    amount,
  };
  state.log.unshift(evt);
  state.log = state.log.slice(0, 100);
  return evt;
}
function applyInfluenceTransfer(state, { fromId, toId, amount }) {
  const from = state.countries.find((c) => c.id === fromId);
  const to = state.countries.find((c) => c.id === toId);
  if (!from || !to) throw apiError(400, "Invalid country id");

  amount = Math.floor(Number(amount) || 0);
  if (amount <= 0 || amount > 5)
    throw apiError(400, "Influence transfer must be 1–5 points");
  if ((from.influence | 0) < amount)
    throw apiError(400, "Insufficient influence");

  from.influence -= amount;
  to.influence += amount;

  const evt = {
    id: uid(),
    t: Date.now(),
    type: "transferInfluence",
    fromId,
    toId,
    amount,
  };
  state.log.unshift(evt);
  state.log = state.log.slice(0, 100);
  return evt;
}

// -------------------- HTTP server --------------------
const server = http.createServer(async (req, res) => {
  try {
    cors(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      return res.end();
    }

    const { pathname, query } = url.parse(req.url, true);

    // SSE endpoint: /sse/:roomId
    const sseMatch = pathname.match(/^\/sse\/([^/]+)$/);
    if (req.method === "GET" && sseMatch) {
      const roomId = sseMatch[1];
      const r = await getRoom(roomId);

      // Who is the viewer? (EventSource can't send headers; accept tokens in query)
      let viewer = { role: "observer" };
      const admTok =
        (query.adminToken ? String(query.adminToken) : null) ||
        req.headers["x-admin-token"];
      const plyTok =
        (query.countryToken ? String(query.countryToken) : null) ||
        req.headers["x-country-token"];
      if (admTok && r.adminTokens.has(admTok)) viewer = { role: "admin" };
      else if (plyTok && r.countryTokens.has(plyTok))
        viewer = { role: "player", countryId: r.countryTokens.get(plyTok) };

      // CORS + SSE headers
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write("\n");

      const client = { res, viewer };
      r.clients.add(client);

      // initial push
      const view = computeView(r.state, viewer);
      res.write(`data: ${JSON.stringify({ type: "state", state: view })}\n\n`);

      // keepalive
      const iv = setInterval(() => {
        try {
          res.write("event: ping\ndata: {}\n\n");
        } catch {}
      }, 25000);

      req.on("close", () => {
        clearInterval(iv);
        r.clients.delete(client);
      });
      return;
    }

    // API: /api/rooms/:roomId/*
    const apiMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/(.+)$/);
    if (apiMatch) {
      const roomId = apiMatch[1];
      const tail = apiMatch[2];
      const r = await getRoom(roomId);
      const st = r.state;

      // GET state (viewer-filtered)
      if (req.method === "GET" && tail === "state") {
        try {
          let viewer = { role: "observer" };
          if (getAdminFromHeader(req, r)) viewer = { role: "admin" };
          else {
            const cid = getPlayerCountryId(req, r);
            if (cid) viewer = { role: "player", countryId: cid };
          }
          const view = computeView(st, viewer);
          return sendJSON(res, 200, { ok: true, state: view });
        } catch (e) {
          console.error("STATE_ERROR", roomId, e?.message || e);
          throw e; // will be caught by the outer try/catch and returned as 500 JSON
        }
      }

      // POST admin login
      if (req.method === "POST" && tail === "admin/login") {
        const body = await readJSON(req);
        if (!st.admin.hash)
          return sendJSON(res, 400, {
            ok: false,
            error: "Admin password not set",
          });
        const hash = hashPw(body.password || "", st.admin.salt);
        if (hash !== st.admin.hash)
          return sendJSON(res, 401, { ok: false, error: "Invalid password" });
        const token = uid();
        r.adminTokens.add(token);
        return sendJSON(res, 200, { ok: true, token });
      }

      // POST player login (by PIN)
      if (req.method === "POST" && tail === "player/login") {
        const body = await readJSON(req);
        const pin = String(body.pin || "");
        for (const c of st.countries) {
          if (c.pinHash && hashPw(pin, c.pinSalt) === c.pinHash) {
            const token = c.token || (c.token = uid());
            r.countryTokens.set(token, c.id);
            await persistRoom(roomId);
            return sendJSON(res, 200, { ok: true, token, countryId: c.id });
          }
        }
        return sendJSON(res, 401, { ok: false, error: "Invalid PIN" });
      }

      // POST setup (admin)
      if (req.method === "POST" && tail === "setup") {
        requireAdmin(req, r);
        const body = await readJSON(req);
        if (body.title) st.title = String(body.title);

        // Set admin password if provided
        if (body.adminPassword) {
          st.admin.salt = genSalt();
          st.admin.hash = hashPw(String(body.adminPassword), st.admin.salt);
        }

        // Normalize countries
        const input = Array.isArray(body.countries) ? body.countries : [];
        const prevById = new Map(st.countries.map((x) => [x.id, x]));
        const prevByName = new Map(
          st.countries.map((x) => [x.name.toLowerCase(), x])
        );
        const mapped = input.map((c) => {
          const id = c.id || uid();
          const name = String(c.name || "");
          const wealth = Math.max(0, Number(c.wealth ?? c.funds ?? 0) | 0);
          const influence = Math.max(0, Number(c.influence ?? 0) | 0);
          const hideWealth = !!c.hideWealth;
          const hideInfluence = !!c.hideInfluence;

          const prev = prevById.get(c.id) || prevByName.get(name.toLowerCase());
          let token = c.token || prev?.token || uid();

          // PIN handling (hash on setup if provided)
          let pinSalt = prev?.pinSalt || null;
          let pinHash = prev?.pinHash || null;
          if (c.pin != null && c.pin !== "") {
            pinSalt = genSalt();
            pinHash = hashPw(String(c.pin), pinSalt);
          }

          return {
            id,
            name,
            wealth,
            influence,
            hideWealth,
            hideInfluence,
            token,
            pinSalt,
            pinHash,
          };
        });
        st.countries = mapped;

        await persistRoom(roomId);
        pushToRoom(roomId);
        return sendJSON(res, 200, {
          ok: true,
          state: computeView(st, { role: "admin" }),
        });
      }

      // POST command (player)
      if (req.method === "POST" && tail === "command") {
        const body = await readJSON(req);
        const meId = requirePlayer(req, r);

        if (body.type === "transferWealth") {
          if (body.fromId !== meId) throw apiError(403, "Not your country");
          const evt = applyWealthTransfer(st, {
            fromId: meId,
            toId: body.toId,
            amount: body.amount,
          });
          await persistRoom(roomId);
          // broadcast viewer-filtered states
          pushToRoom(roomId);
          return sendJSON(res, 200, { ok: true, event: evt });
        }
        if (body.type === "transferInfluence") {
          if (body.fromId !== meId) throw apiError(403, "Not your country");
          const evt = applyInfluenceTransfer(st, {
            fromId: meId,
            toId: body.toId,
            amount: body.amount,
          });
          await persistRoom(roomId);
          pushToRoom(roomId);
          return sendJSON(res, 200, { ok: true, event: evt });
        }
        throw apiError(400, "Unknown command");
      }

      return sendJSON(res, 404, { ok: false, error: "Not found" });
    }

    // Root page
    // Serve static files (last resort if no API/SSE matched)
    if (req.method === "GET") {
      const ok = await serveStatic(pathname, res);
      if (ok) return;

      // Optional SPA fallback (serve index.html for unknown routes)
      const spa = await serveStatic("/", res);
      if (spa) return;
    }

    sendJSON(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    const code = err.statusCode || 500;
    sendJSON(res, code, { ok: false, error: err.message || "Server error" });
  }
});

server.listen(PORT, () => {
  console.log("Server listening on http://localhost:" + PORT);
});
