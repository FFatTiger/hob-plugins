import http from "node:http";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

class BwError extends Error {
  constructor(message) {
    super(message);
    this.name = "BwError";
  }
}

function reasonFrom(error, hidden = []) {
  const raw = String(error?.stderr || error?.message || error);
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("at ") && !line.startsWith("node:"));
  let reason = lines.slice(-2).join(" ") || "Bitwarden 请求失败";
  for (const value of hidden) {
    if (value) reason = reason.split(String(value)).join("[已隐藏]");
  }
  return reason;
}

/**
 * 创建面向常驻 `bw serve` 的 HTTP 客户端，仅通过已连接 socket fd 或受限 unix socket 通信。
 */
export function createServeClient({ clientSocket, socketPath, serveFd, secrets = [] } = {}) {
  let agent;
  let fixedSocket;
  if (clientSocket || serveFd !== undefined) {
    fixedSocket = clientSocket || new Socket({ fd: Number(serveFd), readable: true, writable: true });
    fixedSocket.on("error", () => {});
    agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    agent.createConnection = () => {
      if (fixedSocket.destroyed) throw new BwError("Bitwarden serve 连接已断开");
      return fixedSocket;
    };
  } else if (socketPath) {
    agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  } else {
    throw new Error("Bitwarden serve 连接未配置");
  }

  function request(method, path, body, hidden = [], what = "响应") {
    return new Promise((resolveReq, rejectReq) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const headers = { Host: "localhost:8087" };
      if (payload !== undefined) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = Buffer.byteLength(payload);
      }
      const options = {
        method,
        path,
        agent,
        headers,
        ...(socketPath && !fixedSocket ? { socketPath } : {}),
      };
      const req = http.request(options, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", (err) => rejectReq(new BwError(reasonFrom(err, [...secrets, ...hidden]))));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8").trim();
          let parsed;
          try {
            parsed = JSON.parse(raw || "null");
          } catch {
            rejectReq(new BwError(reasonFrom(`Bitwarden 返回的${what}不是有效 JSON`, [...secrets, ...hidden])));
            return;
          }
          if ((res.statusCode && res.statusCode >= 400) || parsed?.success === false) {
            const message = parsed?.message || raw || `HTTP ${res.statusCode}`;
            rejectReq(new BwError(reasonFrom(message, [...secrets, ...hidden])));
            return;
          }
          resolveReq(parsed?.data);
        });
      });
      req.on("error", (err) => rejectReq(new BwError(reasonFrom(err, [...secrets, ...hidden]))));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  return { request, close: () => { if (fixedSocket) fixedSocket.destroy(); agent.destroy(); } };
}

const DEFAULT_MATCH_MODES = new Map([
  ["基础域名", 0], ["0", 0],
  ["主机", 1], ["1", 1],
  ["开始于", 2], ["2", 2],
  ["精确", 3], ["3", 3],
  ["从不", 5], ["5", 5],
]);

function defaultUriMatch() {
  const raw = String(process.env.BW_DEFAULT_URI_MATCH ?? "").trim();
  return DEFAULT_MATCH_MODES.get(raw) ?? 0;
}

function uriText(entry) {
  return typeof entry === "string" ? entry : (typeof entry?.uri === "string" ? entry.uri : "");
}

function itemUri(item) {
  if (!Array.isArray(item?.login?.uris)) return [];
  const fallback = defaultUriMatch();
  return item.login.uris.flatMap((entry) => {
    if (typeof entry === "string") return entry ? [{ uri: entry, match: fallback }] : [];
    if (!entry || typeof entry !== "object" || typeof entry.uri !== "string" || !entry.uri) return [];
    const match = Number.isInteger(entry.match) && entry.match >= 0 && entry.match <= 5 ? entry.match : fallback;
    return [{ uri: entry.uri, match }];
  });
}

function isLogin(item) {
  return item && (item.type === undefined || item.type === 1) && item.login && typeof item.login === "object";
}

// 通行密钥存在 Bitwarden 登录条目的 login.fido2Credentials 里（@bitwarden/cli 2026.11.0，bw get item、GET /object/item/:id、
// bw list items 返回的形状一样）：credentialId、rpId、keyValue（PKCS#8 的 ECDSA P-256 私钥，base64）、userHandle、userName、
// rpName、userDisplayName 是字符串，没有的字段不出现；counter 和 discoverable 读出来是字符串（"0"、"true"），
// creationDate 是 ISO 时间，keyType / keyAlgorithm / keyCurve 固定是 "public-key" / "ECDSA" / "P-256"。
function rawPasskeys(item) {
  return Array.isArray(item?.login?.fido2Credentials)
    ? item.login.fido2Credentials.filter((entry) => entry && typeof entry === "object" && typeof entry.credentialId === "string" && entry.credentialId)
    : [];
}

// 凭据协议里的通行密钥（PasskeyCredential，字段名和 Bitwarden 的一致）：只算形状完整、Hob 能装进虚拟认证器的那些
function passkeyOf(entry) {
  if (!entry || typeof entry.credentialId !== "string" || !entry.credentialId || typeof entry.rpId !== "string" || !entry.rpId || typeof entry.keyValue !== "string" || !entry.keyValue) return undefined;
  const counter = Number(entry.counter);
  if ((typeof entry.userHandle !== "string" && entry.userHandle !== undefined) || !Number.isInteger(counter) || counter < 0) return undefined;
  return {
    credentialId: entry.credentialId,
    rpId: entry.rpId,
    userHandle: entry.userHandle || "",
    keyValue: entry.keyValue,
    counter,
    discoverable: entry.discoverable === true || entry.discoverable === "true",
    ...(entry.userName ? { userName: String(entry.userName) } : {}),
  };
}

function passkeysOf(item) {
  return rawPasskeys(item).map(passkeyOf).filter(Boolean);
}

// 协议里的通行密钥 → 写回 Bitwarden 的形状。bw edit item 和 PUT /object/item/:id 都走 CipherExport.toView（2026.11.0 实测）：
// counter 数字、字符串都收（parseInt）；discoverable 只认字符串 "true"，布尔 true 会被存成 false；creationDate 缺了或不是合法时间，
// 加密时报 Invalid time value、整次保存失败。所以 counter、discoverable 写成字符串，新登记的钥匙补上 creationDate 和
// Bitwarden 客户端写死的 keyType / keyAlgorithm / keyCurve；已有的钥匙以库里那一条为底，rpName、userDisplayName 这些原样留着。
function passkeyToStore(entry, base = {}) {
  const { credentialId, rpId, userHandle, keyValue, counter, discoverable, userName } = entry;
  return {
    creationDate: new Date().toISOString(),
    keyType: "public-key",
    keyAlgorithm: "ECDSA",
    keyCurve: "P-256",
    ...base,
    credentialId,
    rpId,
    userHandle,
    keyValue,
    counter: String(counter),
    discoverable: discoverable ? "true" : "false",
    ...(userName ? { userName } : {}),
  };
}

function credentialLogin(item, folders) {
  const folder = folders.find((entry) => entry.id === item.folderId)?.name;
  const uris = itemUri(item);
  const passkeys = passkeysOf(item);
  return {
    id: String(item.id),
    name: String(item.name || ""),
    username: String(item.login?.username || ""),
    uris,
    ...(folder ? { folder } : {}),
    hasPassword: typeof item.login?.password === "string" && item.login.password.length > 0,
    hasTotp: typeof item.login?.totp === "string" && item.login.totp.length > 0,
    hasPasskey: passkeys.length > 0,
    ...(passkeys.length ? { rpIds: [...new Set(passkeys.map((entry) => entry.rpId))].sort() } : {}),
  };
}

function loginLabel(login, separator = "、") {
  const contents = [];
  if (login.hasPassword) contents.push("密码");
  if (login.hasTotp) contents.push("两步验证");
  if (login.hasPasskey) contents.push("通行密钥");
  return contents.length ? contents.join(separator) : "无";
}

function textResult(text, meta) {
  return { content: [{ type: "text", text }], ...(meta ? { _meta: meta } : {}) };
}

function emptyResult(structuredContent) {
  return { content: [], structuredContent };
}

function formValue(action) {
  return action?.form_value && typeof action.form_value === "object" ? action.form_value : {};
}

function valueOf(values, name) {
  const value = values[name];
  return value === undefined || value === null ? "" : String(value);
}

// 文件夹下拉里「不放进文件夹」那一项的 value：Hob 要求选项的 value 非空，回调时再换回空
const NO_FOLDER = "__none__";

/** 卡片里选的文件夹；选的是「不放进文件夹」就是空。 */
function folderOf(values) {
  const folder = valueOf(values, "folder");
  return folder === NO_FOLDER ? "" : folder;
}

// 结果行：标签栏窄、值栏宽（Hob 按 weight 分栏）；最后一句用 Hob 的结果行（勾 + 灰字）
// 密码和两步验证密钥只说填没填，绝不写进卡片
function savedCard(values, folder, status) {
  const name = valueOf(values, "name");
  const url = valueOf(values, "url");
  const username = valueOf(values, "username");
  const password = valueOf(values, "password");
  const totp = valueOf(values, "totp");
  const row = (label, value) => ({ tag: "column_set", background_style: "light", columns: [{ weight: 1, elements: [{ tag: "div", text: label }] }, { weight: 5, elements: [{ tag: "div", text: value }] }] });
  const notes = valueOf(values, "notes");
  const elements = [row("名称", name), row("网址", url || "（没填）"), row("用户名", username || "（没填）"), row("密码", password ? "已填写" : "未填写"), ...(totp ? [row("两步验证", "已填写")] : []), ...(notes ? [row("备注", notes)] : [])];
  elements.push({ tag: "div", icon: "check", text: status || (folder ? `已保存到「${folder}」` : "已保存") });
  return { header: { title: "保存登录信息" }, body: { elements } };
}

export async function startServer({ client, clientSocket, socketPath, serveFd, sdkRoot: explicitSdkRoot } = {}) {
  const sdkRoot = explicitSdkRoot || process.env.BW_MCP_SDK_ROOT || process.env.BW_NODE_ROOT;
  if (!sdkRoot) throw new Error("BW_MCP_SDK_ROOT 未配置");
  const requireFromSdk = createRequire(join(sdkRoot, "package.json"));
  const { McpServer } = requireFromSdk("@modelcontextprotocol/sdk/server/mcp.js");
  const { StdioServerTransport } = requireFromSdk("@modelcontextprotocol/sdk/server/stdio.js");
  const { z } = requireFromSdk("zod");

  const api = client || createServeClient({ clientSocket, socketPath, serveFd });

  async function listFolders() {
    const data = await api.request("GET", "/list/object/folders", undefined, [], "文件夹列表");
    return Array.isArray(data?.data) ? data.data : [];
  }

  async function folderByName(name) {
    return (await listFolders()).find((folder) => folder && folder.name === name);
  }

  async function ensureFolder(name) {
    if (!name) return undefined;
    const found = await folderByName(name);
    if (found?.id) return found;
    const created = await api.request("POST", "/object/folder", { name }, [name], "新文件夹");
    if (!created?.id) throw new BwError("Bitwarden 没有返回新文件夹的 id");
    return created;
  }

  async function listItems(search) {
    const path = search ? `/list/object/items?search=${encodeURIComponent(search)}` : "/list/object/items";
    const data = await api.request("GET", path, undefined, [], "登录列表");
    return (Array.isArray(data?.data) ? data.data : []).filter(isLogin);
  }

  async function getLogins({ search, folder }) {
    const folders = await listFolders();
    if (folder && !folders.some((entry) => entry.name === folder)) return [];
    const folderId = folder ? folders.find((entry) => entry.name === folder).id : undefined;
    return (await listItems(search))
      .filter((item) => folderId === undefined || item.folderId === folderId)
      .map((item) => credentialLogin(item, folders));
  }

  async function saveLoginCard({ name, url, username, folder, notes } = {}) {
    const folders = await listFolders();
    const options = [
      ...folders.filter((entry) => entry && typeof entry.name === "string").map((entry) => ({ text: entry.name, value: entry.name })),
      { text: "不放进文件夹", value: NO_FOLDER },
    ];
    const folderInitial = folder && folders.some((entry) => entry.name === folder) ? { initial_option: folder } : {};
    return {
      config: { callback_tool: "save_login_submit" },
      header: { title: "保存登录信息" },
      body: {
        elements: [{
          tag: "form",
          name: "login",
          elements: [
            { tag: "column_set", columns: [
              { weight: 1, elements: [{ tag: "input", name: "name", label: "名称", default_value: name || "", required: true }] },
              { weight: 1, elements: [{ tag: "select_static", name: "folder", label: "文件夹", options, placeholder: "不放进文件夹", display: "dropdown", ...folderInitial }] },
            ] },
            { tag: "input", name: "url", label: "网址", default_value: url || "", input_type: "text" },
            { tag: "input", name: "username", label: "用户名", default_value: username || "", input_type: "text" },
            { tag: "input", name: "password", label: "密码", required: true, input_type: "password", generate: true },
            { tag: "input", name: "totp", label: "两步验证密钥", input_type: "password", placeholder: "选填" },
            { tag: "input", name: "notes", label: "备注", default_value: notes || "", input_type: "multiline_text", placeholder: "选填" },
            { tag: "button", name: "cancel", text: "取消", type: "default" },
            { tag: "button", name: "save", text: "保存", type: "primary_filled", form_action_type: "submit" },
          ],
        }],
      },
    };
  }

  async function existingLogin(values) {
    const name = valueOf(values, "name");
    const username = valueOf(values, "username");
    const url = valueOf(values, "url");
    return (await getLogins({})).some((login) => login.name === name && login.username === username && login.uris.some((entry) => uriText(entry) === url));
  }

  async function getItem(id) {
    const item = await api.request("GET", `/object/item/${encodeURIComponent(id)}`, undefined, [id], "登录");
    if (!isLogin(item)) throw new BwError("Bitwarden 里没有这个登录");
    return item;
  }

  async function saveCredential({ id, name, uris, username, password, folder, totp, notes, passkeys } = {}) {
    const existing = id ? await getItem(id) : undefined;
    let folderId = existing?.folderId;
    let folderName = folder;
    if (folder !== undefined) {
      const selected = folder ? await ensureFolder(folder) : undefined;
      folderId = selected?.id;
      folderName = selected?.name || undefined;
    } else if (existing?.folderId) {
      const current = (await listFolders()).find((entry) => entry.id === existing.folderId);
      folderName = current?.name;
    }
    // 网址：Hob 存回通行密钥计数、改密码、改两步验证时只给网址字符串，原样带回来的那一项沿用库里设过的匹配方式
    // （只改个计数不该把用户单独设的「从不」之类冲成默认）；新写的网址只写 uri，和原来一样
    const storedUris = Array.isArray(existing?.login?.uris) ? existing.login.uris : [];
    const login = {
      ...(existing?.login || {}),
      username: username || "",
      password,
      uris: (Array.isArray(uris) ? uris : []).map((uri) => {
        const match = storedUris.find((entry) => uriText(entry) === uri)?.match;
        return Number.isInteger(match) && match >= 0 && match <= 5 ? { uri, match } : { uri };
      }),
    };
    // 两步验证密钥没给（undefined）就沿用上面带过来的原值；给了非空值就覆盖，给了空字符串就删掉 login.totp
    // （PUT /object/item/:id 是整份替换，login 里没有 totp 就等于清空）
    if (totp !== undefined) {
      const value = String(totp);
      if (value) login.totp = value;
      else delete login.totp;
    }
    // 通行密钥没给也沿用原值；给了就按 credentialId 合并：同一把钥匙用给出的字段更新（出示以后 Hob 只改 counter），
    // 新的加到后面，没提到的保留；空数组什么都不改（协议里没有删通行密钥的办法，和自带密码库一致）。密码、两步验证密钥、备注都不动。
    if (passkeys !== undefined) {
      const merged = rawPasskeys(existing || {}).map((entry) => ({ ...entry }));
      for (const entry of passkeys) {
        const index = merged.findIndex((candidate) => candidate.credentialId === entry.credentialId);
        const stored = passkeyToStore(entry, merged[index]);
        if (index >= 0) merged[index] = stored;
        else merged.push(stored);
      }
      if (merged.length) login.fido2Credentials = merged;
      else delete login.fido2Credentials;
    }
    // 备注没给就保留原来的（改密码、改网址不该把备注冲掉）
    const note = notes === undefined ? existing?.notes : notes || null;
    const payload = existing
      ? { ...existing, name, folderId, login, notes: note ?? null }
      : { type: 1, name, ...(folderId ? { folderId } : {}), login, ...(note ? { notes: note } : {}) };
    if (!folderId) delete payload.folderId;
    // bw 的报错里要是带出了请求内容，密码、两步验证密钥和通行密钥的私钥都要抹掉（存着的私钥也会跟着 PUT 回去）
    const secrets = [password, totp];
    const hidden = [...secrets, name, username, ...[...(passkeys || []), ...rawPasskeys(existing || {})].map((entry) => entry.keyValue)];
    const result = existing
      ? await api.request("PUT", `/object/item/${encodeURIComponent(id)}`, payload, hidden, "保存结果")
      : await api.request("POST", "/object/item", payload, hidden, "保存结果");
    if (!result?.id && !existing?.id) throw new BwError("Bitwarden 没有返回登录的 id");
    await api.request("POST", "/sync", undefined, secrets, "同步结果");
    return { id: String(result?.id || existing.id), ...(folderName ? { folder: folderName } : {}) };
  }

  // 和 Hob 内置密码库一致：totp 返回库里存的两步验证原始密钥（或 otpauth:// 地址），设置页编辑时原样读出来、再原样存回去。
  // 不用当前 6 位验证码——那不是密钥，存回去会把真正的密钥冲掉。要当前验证码得另设字段。
  // passkeys 是这条登录的通行密钥（含私钥），只给 Hob 出示通行密钥那一次用，不进界面和对话；一把都没有就不带这个字段。
  async function getSecret(id) {
    const item = await getItem(id);
    const passkeys = passkeysOf(item);
    return {
      username: String(item.login.username || ""),
      password: String(item.login.password || ""),
      ...(typeof item.login.totp === "string" && item.login.totp ? { totp: item.login.totp } : {}),
      ...(item.notes ? { notes: String(item.notes) } : {}),
      ...(passkeys.length ? { passkeys } : {}),
    };
  }

  async function deleteCredential(id) {
    await getItem(id);
    await api.request("DELETE", `/object/item/${encodeURIComponent(id)}?permanent=true`, undefined, [id], "删除结果");
    await api.request("POST", "/sync", undefined, [], "同步结果");
    return {};
  }

  // 只给界面用的角色工具；list、secret、save 三个角色都声明了 passkeys: true（凭据协议），Hob 才显示「使用通行密钥」的开关
  const appOnly = (role) => ({ ui: { visibility: ["app"] }, "hob/credentials": ["list", "secret", "save"].includes(role) ? { role, passkeys: true } : role });
  const emptyObject = z.object({});
  const loginInput = z.object({ search: z.string().optional(), folder: z.string().optional() });
  const saveFormInput = z.object({ card_id: z.string(), action: z.any() });
  const secretInput = z.object({ id: z.string() });
  const generateInput = z.object({ length: z.number(), lowercase: z.boolean(), uppercase: z.boolean(), numbers: z.boolean(), symbols: z.boolean() });
  // 通行密钥：字段名对齐 Bitwarden 的 fido2Credentials；私钥是 PKCS#8 的 ECDSA P-256（base64），和 Chrome 调试协议 addCredential 要的一样
  const passkeyInput = z.object({ credentialId: z.string().min(1), rpId: z.string().min(1), userHandle: z.string(), keyValue: z.string().min(1), counter: z.number().int().nonnegative(), discoverable: z.boolean(), userName: z.string().optional() });
  const saveInput = z.object({ id: z.string().optional(), name: z.string(), uris: z.array(z.string()), username: z.string(), password: z.string(), folder: z.string().optional(), totp: z.string().optional(), notes: z.string().optional(), passkeys: z.array(passkeyInput).optional() });

  const server = new McpServer({ name: "bitwarden", version: "2.4.0" }, { capabilities: { tools: {} } });

  server.registerTool("list_logins", {
    description: "列出 Bitwarden 里存的登录：名称、用户名、网址、所在文件夹、存了哪些内容（密码、两步验证、通行密钥）。不返回密码。参数 search 按名称、用户名或网址筛选，folder 只看某个文件夹，都可以不填。",
    inputSchema: loginInput,
  }, async ({ search, folder }) => {
    const logins = await getLogins({ search, folder });
    if (!logins.length) {
      return textResult(search ? `Bitwarden 里没有匹配「${search}」的登录。` : "Bitwarden 里没有登录。");
    }
    const shown = logins.slice(0, 50);
    const lines = [`共 ${logins.length} 条`, ...shown.map((login) => `${login.name} · ${login.username} · ${uriText(login.uris[0])} · ${login.folder || "无文件夹"} · 存了：${loginLabel(login)}`)];
    if (logins.length > 50) lines.push(`还有 ${logins.length - 50} 条，用 search 缩小范围`);
    return textResult(lines.join("\n"));
  });

  server.registerTool("save_login", {
    description: "出一张卡片，让用户把一个登录存进 Bitwarden：名称、文件夹、网址、用户名、密码、两步验证密钥和备注。密码和两步验证密钥只能由用户在卡片里填，直接交给 Bitwarden，不经过你，也不能由你预填；密码也可以点「生成」。参数都是预填到卡片上的值，可以不填：notes 写这个账号是做什么用的这类说明，用户可以在卡片上改。用户保存或取消后会告诉你结果，结果里只说两步验证填没填，不含密钥。",
    inputSchema: z.object({ name: z.string().optional(), url: z.string().optional(), username: z.string().optional(), folder: z.string().optional(), notes: z.string().optional() }),
  }, async (values) => textResult("保存登录的卡片已显示给用户，用户填好保存后会告诉你结果。", { "hob/card": await saveLoginCard(values) }));

  server.registerTool("save_login_submit", {
    description: "保存登录卡片的回调。",
    inputSchema: saveFormInput,
    _meta: { ui: { visibility: ["app"] } },
  }, async ({ action }) => {
    const values = formValue(action);
    const button = action?.name || action?.value?.name || action?.value?.action;
    if (button === "cancel") {
      return textResult("用户取消了保存登录。", { "hob/card": savedCard(values, undefined, "已取消") });
    }
    const password = valueOf(values, "password");
    const totp = valueOf(values, "totp");
    try {
      if (await existingLogin(values)) {
        return { content: [], _meta: { "hob/errors": { name: "Bitwarden 里已经有这一条了" } } };
      }
      const result = await saveCredential({
        name: valueOf(values, "name"),
        uris: valueOf(values, "url") ? [valueOf(values, "url")] : [],
        username: valueOf(values, "username"),
        password,
        folder: folderOf(values),
        // 没填就不传，和 Hob 内置密码库一致（这张卡只用来新建，不传和传空字符串效果一样）
        ...(totp ? { totp } : {}),
        notes: valueOf(values, "notes"),
      });
      const folderText = result.folder;
      return textResult(`用户在 Bitwarden 存好了登录：${valueOf(values, "name")}（${valueOf(values, "username")}），文件夹「${folderText || ""}」。`, { "hob/card": savedCard(values, folderText) });
    } catch (error) {
      return { content: [], _meta: { "hob/toast": { type: "error", content: reasonFrom(error, [password, totp]) } } };
    }
  });

  server.registerTool("credentials_list", { inputSchema: emptyObject, _meta: appOnly("list") }, async () => emptyResult({ logins: await getLogins({}) }));
  server.registerTool("credentials_secret", { description: "返回一条登录的用户名、密码、备注、两步验证密钥和通行密钥（含私钥）。两步验证密钥是库里存的那串原始密钥（或 otpauth:// 地址），不是当前的 6 位验证码：设置页编辑时原样读出来、再原样存回去。只给 Hob 自己用（填充登录、设置页编辑、出示通行密钥），不进助手的对话。", inputSchema: secretInput, _meta: appOnly("secret") }, async ({ id }) => emptyResult(await getSecret(id)));
  server.registerTool("credentials_generate", { inputSchema: generateInput, _meta: appOnly("generate") }, async ({ length, lowercase, uppercase, numbers, symbols }) => {
    const params = new URLSearchParams({ length: String(length) });
    if (lowercase) params.set("lowercase", "true");
    if (uppercase) params.set("uppercase", "true");
    if (numbers) params.set("number", "true");
    if (symbols) params.set("special", "true");
    const generated = await api.request("GET", `/generate?${params.toString()}`, undefined, [], "生成密码");
    const password = typeof generated === "string" ? generated : String(generated?.data || "");
    if (!password) throw new BwError("Bitwarden 没有返回生成的密码");
    return emptyResult({ password });
  });
  server.registerTool("credentials_save", { inputSchema: saveInput, _meta: appOnly("save") }, async (values) => emptyResult(await saveCredential(values)));
  server.registerTool("credentials_delete", { inputSchema: secretInput, _meta: appOnly("delete") }, async ({ id }) => emptyResult(await deleteCredential(id)));

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await startServer({
    socketPath: process.env.BW_SERVE_SOCKET,
    serveFd: process.env.BW_SERVE_FD ? Number(process.env.BW_SERVE_FD) : undefined,
  });
}
