import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { Socket } from "node:net";

const database = process.env.BW_FAKE_DB;
if (!database) throw new Error("BW_FAKE_DB 未配置");

function load() {
  return JSON.parse(readFileSync(database, "utf8"));
}

function save(value) {
  writeFileSync(database, `${JSON.stringify(value, null, 2)}\n`);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

// BW_FAKE_FAIL=1：一律拒绝保存；=echo：拒绝时把请求里的登录信息回显到 stderr（真 bw 解析失败时也可能带出请求内容），用来看服务端会不会把密码和两步验证密钥从错误信息里抹掉
function rejectReason(item) {
  if (process.env.BW_FAKE_FAIL === "1") return "假 Bitwarden 拒绝保存";
  if (process.env.BW_FAKE_FAIL === "echo") return `假 Bitwarden 拒绝保存：${JSON.stringify(item.login)}`;
  return null;
}

function generatePassword(params) {
  const length = Number(params.get("length")) || 20;
  const flags = [
    ["lowercase", "abcdefghijkmnpqrstuvwxyz"],
    ["uppercase", "ABCDEFGHJKLMNPQRSTUVWXYZ"],
    ["number", "23456789"],
    ["special", "!@#$%^&*-"],
  ];
  let pools = flags
    .filter(([key]) => {
      const v = params.get(key);
      return v === "" || v === "true";
    })
    .map(([, pool]) => pool);
  if (!pools.length) pools = flags.slice(0, 3).map(([, pool]) => pool);
  const chars = pools.map((pool) => pool[Math.floor(Math.random() * pool.length)]);
  const all = pools.join("");
  while (chars.length < length) chars.push(all[Math.floor(Math.random() * all.length)]);
  return chars.sort(() => Math.random() - 0.5).join("");
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("error", reject);
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error("Invalid JSON")); }
    });
  });
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function allowedHosts(hostname, port) {
  const entries = [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, `${hostname}:${port}`];
  if (port === 80 || port === 443) entries.push("localhost", "127.0.0.1", "[::1]", hostname);
  return new Set(entries.map((entry) => entry.toLowerCase()));
}

function startFakeServe(args) {
  if (process.env.BW_FAKE_SERVE_FAIL === "startup") {
    fail("假 Bitwarden serve 启动失败：模拟启动错误");
  }
  if (process.env.BW_FAKE_SERVE_PID_FILE) {
    writeFileSync(process.env.BW_FAKE_SERVE_PID_FILE, String(process.pid));
  }
  const hostIdx = args.indexOf("--hostname");
  const hostname = hostIdx >= 0 ? args[hostIdx + 1] : "localhost";
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) || 8087 : 8087;
  const hosts = allowedHosts(hostname, port);

  const httpServer = http.createServer(async (req, res) => {
    const host = String(req.headers.host || "").toLowerCase();
    if (!hosts.has(host) || req.headers.origin !== undefined) {
      res.statusCode = 403;
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${host}`);
    const pathname = url.pathname;
    if (process.env.BW_FAKE_SERVE_CRASH_ON && pathname === process.env.BW_FAKE_SERVE_CRASH_ON) {
      fail("假 Bitwarden serve 中途崩溃");
    }

    if (req.method === "GET" && pathname === "/status") {
      sendJson(res, 200, {
        success: true,
        data: {
          object: "template",
          template: {
            serverUrl: null,
            lastSync: null,
            status: process.env.BW_SESSION ? "unlocked" : "locked",
          },
        },
      });
      return;
    }

    if (!process.env.BW_SESSION) {
      sendJson(res, 400, { success: false, message: "Vault is locked." });
      return;
    }

    const db = load();
    if (req.method === "GET" && pathname === "/list/object/folders") {
      sendJson(res, 200, { success: true, data: { object: "list", data: db.folders } });
      return;
    }
    if (req.method === "GET" && pathname === "/list/object/items") {
      const search = url.searchParams.get("search") || "";
      const items = db.items.filter((item) => {
        if (!search) return true;
        const haystack = [item.name, item.login?.username, ...(item.login?.uris || []).map((uri) => typeof uri === "string" ? uri : uri.uri)].join(" ").toLowerCase();
        return haystack.includes(search.toLowerCase());
      });
      sendJson(res, 200, { success: true, data: { object: "list", data: items } });
      return;
    }
    if (req.method === "GET" && pathname.startsWith("/object/item/")) {
      const id = decodeURIComponent(pathname.slice("/object/item/".length));
      const item = db.items.find((entry) => entry.id === id);
      if (!item) { sendJson(res, 400, { success: false, message: "没有这个登录" }); return; }
      sendJson(res, 200, { success: true, data: item });
      return;
    }
    if (req.method === "POST" && pathname === "/object/folder") {
      const folder = await readJsonBody(req);
      const id = `folder-${db.folders.length + 1}`;
      const created = { id, name: folder.name };
      db.folders.push(created);
      save(db);
      sendJson(res, 200, { success: true, data: created });
      return;
    }
    if (req.method === "POST" && pathname === "/object/item") {
      const item = await readJsonBody(req);
      const reason = rejectReason(item);
      if (reason) { sendJson(res, 400, { success: false, message: reason }); return; }
      const created = { ...item, id: `login-${db.items.length + 1}` };
      db.items.push(created);
      save(db);
      sendJson(res, 200, { success: true, data: created });
      return;
    }
    if (req.method === "PUT" && pathname.startsWith("/object/item/")) {
      const id = decodeURIComponent(pathname.slice("/object/item/".length));
      const replacement = await readJsonBody(req);
      const reason = rejectReason(replacement);
      if (reason) { sendJson(res, 400, { success: false, message: reason }); return; }
      const index = db.items.findIndex((entry) => entry.id === id);
      if (index < 0) { sendJson(res, 400, { success: false, message: "没有这个登录" }); return; }
      db.items[index] = { ...replacement, id };
      save(db);
      sendJson(res, 200, { success: true, data: db.items[index] });
      return;
    }
    if (req.method === "DELETE" && pathname.startsWith("/object/item/")) {
      const id = decodeURIComponent(pathname.slice("/object/item/".length));
      const index = db.items.findIndex((entry) => entry.id === id);
      if (index < 0) { sendJson(res, 400, { success: false, message: "没有这个登录" }); return; }
      db.items.splice(index, 1);
      save(db);
      sendJson(res, 200, { success: true, data: null });
      return;
    }
    if (req.method === "POST" && pathname === "/sync") {
      sendJson(res, 200, { success: true, data: { object: "message", title: "Syncing complete.", message: null } });
      return;
    }
    if (req.method === "GET" && pathname === "/generate") {
      sendJson(res, 200, { success: true, data: { object: "string", data: generatePassword(url.searchParams) } });
      return;
    }
    sendJson(res, 404, { success: false, message: `Not found: ${req.method} ${pathname}` });
  });

  if (hostname.startsWith("fd+connected://")) {
    const fd = Number.parseInt(hostname.slice("fd+connected://".length), 10);
    const socket = new Socket({ fd, readable: true, writable: true });
    httpServer.keepAliveTimeout = 0;
    httpServer.headersTimeout = 0;
    httpServer.timeout = 0;
    socket.pause();
    httpServer.emit("connection", socket);
    socket.resume();
    socket.once("close", () => process.exit(0));
    socket.once("error", () => process.exit(1));
    return;
  }
  if (hostname.startsWith("unix://")) {
    const socketPath = hostname.slice("unix://".length);
    rmSync(socketPath, { force: true });
    httpServer.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
    });
    const stop = () => httpServer.close(() => process.exit(0));
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    return;
  }
  fail(`假 Bitwarden serve 不支持监听方式：${hostname}`);
}

const input = process.argv.slice(2);
const [command, subcommand, ...rest] = input;
// 真 bw 按 BITWARDENCLI_APPDATA_DIR 找登录状态：启动器给的数据目录没传到，就和真 bw 一样答「没登录」
if (process.env.BW_FAKE_APPDATA && process.env.BITWARDENCLI_APPDATA_DIR !== process.env.BW_FAKE_APPDATA) fail("You are not logged in.");

// launch.mjs 的登录解锁和常驻 serve 流程：只提供 status / config server / login --apikey / unlock / logout / serve
if (command === "status") {
  process.stdout.write(`${JSON.stringify({ status: "unauthenticated", serverUrl: null, lastSync: null })}\n`);
} else if (command === "logout") {
  process.stdout.write("\n");
} else if (command === "config" && subcommand === "server") {
  process.stdout.write("\n");
} else if (command === "login" && subcommand === "--apikey") {
  if (!process.env.BW_CLIENTID || !process.env.BW_CLIENTSECRET) fail("缺少 API 密钥");
} else if (command === "unlock" && subcommand === "--passwordenv") {
  if (!process.env[rest[0]]) fail("缺少主密码");
  process.stdout.write("fake-session\n");
} else if (command === "serve") {
  startFakeServe([subcommand, ...rest].filter(Boolean));
} else {
  fail(`不支持的假 bw 命令：${input.join(" ")}`);
}
