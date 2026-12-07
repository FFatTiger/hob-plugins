import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const port = Number(process.env.PORT || 3000);
const dataDir = process.env.HOB_APP_DATA || process.cwd();
const title = process.env.NOTE_TITLE || "便签本";
const notesFile = join(dataDir, "notes.json");

mkdirSync(dataDir, { recursive: true });

function readNotes() {
  if (!existsSync(notesFile)) return [];
  try {
    const parsed = JSON.parse(readFileSync(notesFile, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeNotes(notes) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(notesFile, `${JSON.stringify(notes, null, 2)}\n`, "utf8");
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light dark; --bg: #faf9f6; --card: #ffffff; --text: #1c1917; --muted: #78716c; --line: #e7e5e4; --accent: #d97706; }
    @media (prefers-color-scheme: dark) {
      :root { --bg: #1c1917; --card: #292524; --text: #fafaf9; --muted: #a8a29e; --line: #44403c; --accent: #f59e0b; }
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    main { max-width: 560px; margin: 0 auto; padding: 32px 20px 48px; }
    h1 { margin: 0 0 18px; font-size: 22px; }
    form { display: flex; gap: 8px; margin-bottom: 20px; }
    input { flex: 1; min-width: 0; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); color: inherit; font: inherit; }
    button { padding: 10px 16px; border: 0; border-radius: 10px; background: var(--accent); color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
    ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
    li { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 12px; background: var(--card); }
    .text { white-space: pre-wrap; word-break: break-word; }
    .del { background: transparent; color: var(--muted); padding: 2px 8px; font-weight: 400; }
    .empty { color: var(--muted); padding: 16px 0; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <form id="add-form">
      <input id="note-input" placeholder="记一条便签..." autocomplete="off" />
      <button type="submit">添加</button>
    </form>
    <ul id="list"></ul>
    <p id="empty" class="empty" hidden>还没有便签。</p>
  </main>
  <script>
    const list = document.getElementById("list");
    const empty = document.getElementById("empty");
    const form = document.getElementById("add-form");
    const input = document.getElementById("note-input");
    async function load() {
      const res = await fetch("api/notes");
      const data = await res.json();
      render(data.notes || []);
    }
    function render(notes) {
      list.innerHTML = "";
      empty.hidden = notes.length > 0;
      for (const note of notes) {
        const li = document.createElement("li");
        const span = document.createElement("span");
        span.className = "text";
        span.textContent = note.text;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "del";
        btn.textContent = "删除";
        btn.onclick = async () => {
          await fetch("api/notes/" + encodeURIComponent(note.id), { method: "DELETE" });
          load();
        };
        li.append(span, btn);
        list.append(li);
      }
    }
    form.onsubmit = async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      input.value = "";
      await fetch("api/notes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      load();
    };
    load();
  </script>
</body>
</html>
`;

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/notes") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ title, notes: readNotes() }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/notes") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const text = typeof body?.text === "string" ? body.text.trim() : "";
        if (!text) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "text is required" }));
          return;
        }
        const notes = readNotes();
        const note = { id: randomUUID(), text, createdAt: new Date().toISOString() };
        notes.unshift(note);
        writeNotes(notes);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ note }));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid json" }));
      }
    });
    return;
  }
  if (req.method === "DELETE" && url.pathname.startsWith("/api/notes/")) {
    const id = decodeURIComponent(url.pathname.slice("/api/notes/".length));
    const notes = readNotes().filter((item) => item.id !== id);
    writeNotes(notes);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(port, "127.0.0.1", () => {
  console.log(`example-notes listening on http://127.0.0.1:${port} (data: ${dataDir})`);
});
