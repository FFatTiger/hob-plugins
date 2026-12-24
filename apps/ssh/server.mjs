import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

const port = Number(process.env.PORT || 3000);
// 数据放在 Hob 给的 HOB_APP_DATA 目录里；手动运行时退到用户主目录下的数据目录，不写进代码目录
const dataDir = process.env.HOB_APP_DATA?.trim() || join(homedir(), ".hob-ssh-hosts");
const title = process.env.APP_TITLE?.trim() || "SSH 主机簿";
const defaultTask = process.env.DEFAULT_TASK?.trim() || "登录并确认能连上，看看基本情况";
const hostsFile = join(dataDir, "hosts.json");
mkdirSync(dataDir, { recursive: true });

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function readHosts() {
  if (!existsSync(hostsFile)) return [];
  try {
    const data = JSON.parse(readFileSync(hostsFile, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function writeHosts(hosts) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(hostsFile, `${JSON.stringify(hosts, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(hostsFile, 0o600); } catch {}
}

function publicHost(h) {
  return {
    id: h.id, name: h.name, host: h.host, port: h.port, username: h.username,
    note: h.note || "", hasPassword: Boolean(h.password), createdAt: h.createdAt,
  };
}

async function handoff(text) {
  if (globalThis.tools?.$handoff) return await globalThis.tools.$handoff({ text });
  const url = process.env.HOB_TOOLS_URL;
  const token = process.env.HOB_TOOLS_TOKEN;
  if (!url || !token) throw new Error("Hob 工具桥不可用");
  const r = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "$handoff", args: { text } }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `handoff failed: ${r.status}`);
  return data.value;
}

function json(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => { chunks.push(c); if (Buffer.concat(chunks).length > 1e6) reject(new Error("too large")); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --bg:#f8f7f4; --card:#fff; --text:#1c1917; --muted:#78716c; --line:#e7e5e4; --accent:#2563eb; --danger:#dc2626; --ok:#16a34a; }
  @media (prefers-color-scheme: dark) { :root { --bg:#191817; --card:#272522; --text:#f5f5f4; --muted:#a8a29e; --line:#44403c; --accent:#60a5fa; --danger:#f87171; --ok:#4ade80; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
  main { max-width:620px; margin:0 auto; padding:28px 16px 56px; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:var(--muted); font-size:13px; margin:0 0 20px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:16px; margin-bottom:16px; }
  .card h2 { font-size:15px; margin:0 0 12px; }
  .grid { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
  .grid .full { grid-column:1 / -1; }
  label { display:block; font-size:12px; color:var(--muted); margin-bottom:4px; }
  input, textarea { width:100%; padding:9px 11px; border:1px solid var(--line); border-radius:9px; background:var(--bg); color:var(--text); font:inherit; }
  textarea { min-height:56px; resize:vertical; }
  button { font:inherit; cursor:pointer; border:0; border-radius:9px; padding:9px 14px; font-weight:600; background:var(--accent); color:#fff; }
  button.ghost { background:transparent; color:var(--muted); border:1px solid var(--line); font-weight:400; padding:6px 10px; }
  button.danger { background:transparent; color:var(--danger); border:1px solid var(--line); font-weight:400; padding:6px 10px; }
  button:disabled { opacity:.55; cursor:default; }
  .row { display:flex; gap:8px; align-items:center; }
  .host { display:flex; gap:12px; justify-content:space-between; align-items:flex-start; padding:12px 0; border-top:1px solid var(--line); }
  .host:first-child { border-top:0; padding-top:0; }
  .host:last-child { padding-bottom:0; }
  .host-main { min-width:0; }
  .host-name { font-weight:600; }
  .host-addr { color:var(--muted); font-size:13px; word-break:break-all; }
  .host-note { color:var(--muted); font-size:12px; margin-top:2px; white-space:pre-wrap; }
  .host-actions { display:flex; flex-direction:column; gap:6px; flex-shrink:0; align-items:flex-end; }
  .task { display:flex; gap:8px; width:100%; margin-top:8px; }
  .task input { flex:1; }
  .empty { color:var(--muted); text-align:center; padding:18px 0; }
  .msg { font-size:13px; margin-top:8px; }
  .msg.ok { color:var(--ok); }
  .msg.err { color:var(--danger); }
  @media (max-width:520px) { .grid { grid-template-columns:1fr; } .host { flex-direction:column; } .host-actions { align-items:stretch; flex-direction:row; flex-wrap:wrap; } }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(title)}</h1>
  <p class="sub">把主机地址、用户名和密码记在这里；要点哪台，点一下「让 Hob 连接」。</p>

  <div class="card">
    <h2>添加主机</h2>
    <form id="add-form">
      <div class="grid">
        <div><label>名称</label><input name="name" placeholder="例如：宿主机" /></div>
        <div><label>地址</label><input name="host" placeholder="IP 或域名" required /></div>
        <div><label>端口</label><input name="port" type="number" min="1" max="65535" value="22" /></div>
        <div><label>用户名</label><input name="username" placeholder="例如：root" required autocomplete="off" /></div>
        <div class="full"><label>密码</label><input name="password" type="password" autocomplete="new-password" /></div>
        <div class="full"><label>备注（可选）</label><textarea name="note" placeholder="例如：这台用来做什么"></textarea></div>
      </div>
      <div class="row" style="margin-top:12px;justify-content:flex-end;"><button type="submit" id="save-btn">保存主机</button></div>
      <div id="form-msg" class="msg"></div>
    </form>
  </div>

  <div class="card">
    <h2>已保存的主机</h2>
    <div id="list"></div>
  </div>
</main>
<script>
const listEl = document.getElementById("list");
const form = document.getElementById("add-form");
const formMsg = document.getElementById("form-msg");
const saveBtn = document.getElementById("save-btn");

async function api(path, opts) {
  const r = await fetch(path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.status);
  return data;
}

function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }

async function load() {
  const { hosts } = await api("api/hosts");
  listEl.innerHTML = "";
  if (!hosts.length) {
    const p = document.createElement("div"); p.className = "empty"; p.textContent = "还没有主机。"; listEl.append(p); return;
  }
  for (const h of hosts) {
    const wrap = document.createElement("div"); wrap.className = "host";
    const main = document.createElement("div"); main.className = "host-main";
    main.innerHTML = '<div class="host-name">' + esc(h.name || h.host) + '</div>' +
      '<div class="host-addr">' + esc(h.username) + '@' + esc(h.host) + ':' + esc(h.port) + (h.hasPassword ? ' · 已存密码' : ' · 未存密码') + '</div>' +
      (h.note ? '<div class="host-note">' + esc(h.note) + '</div>' : '');
    const actions = document.createElement("div"); actions.className = "host-actions";
    const taskRow = document.createElement("div"); taskRow.className = "task";
    const task = document.createElement("input"); task.placeholder = "要 Hob 做什么（可不填）"; task.autocomplete = "off";
    const btn = document.createElement("button"); btn.type = "button"; btn.textContent = "让 Hob 连接";
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api("api/connect/" + encodeURIComponent(h.id), { method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify({ task: task.value.trim() }) });
        btn.textContent = "已交给 Hob";
        setTimeout(() => { btn.textContent = "让 Hob 连接"; btn.disabled = false; }, 2500);
      } catch (e) { alert("提交失败：" + e.message); btn.disabled = false; }
    };
    taskRow.append(task, btn);
    const del = document.createElement("button"); del.type = "button"; del.className = "danger"; del.textContent = "删除";
    del.onclick = async () => {
      if (!confirm("删除主机「" + (h.name || h.host) + "」和保存的密码？")) return;
      await api("api/hosts/" + encodeURIComponent(h.id), { method: "DELETE" });
      load();
    };
    actions.append(taskRow, del);
    wrap.append(main, actions);
    listEl.append(wrap);
  }
}

form.onsubmit = async (e) => {
  e.preventDefault();
  formMsg.textContent = ""; formMsg.className = "msg";
  const fd = new FormData(form);
  const body = {
    name: String(fd.get("name") || "").trim(),
    host: String(fd.get("host") || "").trim(),
    port: Number(fd.get("port") || 22),
    username: String(fd.get("username") || "").trim(),
    password: String(fd.get("password") || ""),
    note: String(fd.get("note") || "").trim(),
  };
  saveBtn.disabled = true;
  try {
    await api("api/hosts", { method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify(body) });
    form.reset(); form.querySelector('[name="port"]').value = "22";
    formMsg.textContent = "已保存"; formMsg.className = "msg ok";
    load();
  } catch (err) { formMsg.textContent = err.message; formMsg.className = "msg err"; }
  saveBtn.disabled = false;
};
load();
</script>
</body>
</html>`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
  const pathname = url.pathname;
  try {
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (req.method === "GET" && pathname === "/api/hosts") {
      json(res, 200, { hosts: readHosts().map(publicHost) });
      return;
    }
    if (req.method === "POST" && pathname === "/api/hosts") {
      const body = await readBody(req);
      const host = String(body.host || "").trim();
      const username = String(body.username || "").trim();
      const port = Number(body.port || 22);
      if (!host || !username) return json(res, 400, { error: "地址和用户名必填" });
      if (!Number.isInteger(port) || port < 1 || port > 65535) return json(res, 400, { error: "端口无效" });
      const hosts = readHosts();
      const entry = {
        id: randomUUID(), name: String(body.name || "").trim() || host, host, port, username,
        password: String(body.password || ""), note: String(body.note || "").trim(),
        createdAt: new Date().toISOString(),
      };
      hosts.unshift(entry);
      writeHosts(hosts);
      json(res, 201, { host: publicHost(entry) });
      return;
    }
    if (req.method === "DELETE" && pathname.startsWith("/api/hosts/")) {
      const id = decodeURIComponent(pathname.slice("/api/hosts/".length));
      const hosts = readHosts();
      writeHosts(hosts.filter((h) => h.id !== id));
      json(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && pathname.startsWith("/api/connect/")) {
      const id = decodeURIComponent(pathname.slice("/api/connect/".length));
      const body = await readBody(req);
      const h = readHosts().find((x) => x.id === id);
      if (!h) return json(res, 404, { error: "没有这台主机" });
      const task = String(body.task || "").trim() || defaultTask;
      const text = `请连接 SSH 主机「${h.name || h.host}」（主机簿 id：${h.id}，${h.username}@${h.host}:${h.port}）。要做的事：${task}。连接凭据在 Hob 应用数据目录里本应用（${title}）的 hosts.json 中该 id 条目。`;
      await handoff(text);
      json(res, 200, { ok: true });
      return;
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    json(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`ssh-hosts listening on http://127.0.0.1:${port} (data: ${dataDir})`);
});
