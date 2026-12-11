import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServeConnection } from "../launch.mjs";

const bitwardenRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(bitwardenRoot, "test", "fixtures", "fake-bw.mjs");
const server = join(bitwardenRoot, "server.mjs");
const candidates = [
  process.env.BW_TEST_SDK_ROOT,
  join(process.cwd(), "../hob/.worktrees/lane2"),
  join(bitwardenRoot, "../../../../../hob/.worktrees/lane2"),
].filter(Boolean).map((root) => resolve(root));
const sdkRoot = candidates.find((root) => {
  try { return Boolean(readFileSync(join(root, "node_modules/@modelcontextprotocol/sdk/package.json"))); } catch { return false; }
});
if (!sdkRoot) throw new Error("测试需要 BW_TEST_SDK_ROOT 指向已安装 Hob 依赖的目录");
const requireFromHob = createRequire(join(sdkRoot, "package.json"));
const { Client } = requireFromHob("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = requireFromHob("@modelcontextprotocol/sdk/client/stdio.js");

const LIST_SECRET = "unique-list-password-must-never-leak";
// 初始密码库里那一条的两步验证密钥。假 bw 的 get totp 对它会答当前验证码 123456：secret 必须返回前者，不是验证码
const FORUM_TOTP = "otpauth://totp/example";
const NEW_TOTP = "JBSWY3DPEHPK3PXPNEVERLEAK";
// 两把测试用的 P-256 私钥（PKCS#8，base64，和 Bitwarden 客户端、Chrome 调试协议存的一样），只为这个测试现生成
const PASSKEY_KEY = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgD1wEXUzH1zEsfS4bqqN4U7pvRXjQhPrM7wv+L1pwYWyhRANCAAQLEg7xw+qCIhN2GhmBCeUeOyq7ahPyPHBD0mdjzdbqlTFf8/PLUbXd/RZF+v+8PTBwjjzrn1RyPPTjoKlBzVY9";
const PASSKEY_KEY_2 = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgjGq9CiQ7MN9obpTbRuDcuzxfLO8kCiaJX2gOkqIwYDWhRANCAAT0htiO/dj0+QFlryD7e8Q+o7qv9+4JSyBxRPkEnJPCymSY/TuYdqH4P8QDiKXnZVDPe2nmWJE7KgYSwdEwSWeW";

function initialDatabase() {
  return {
    folders: [{ id: "folder-forum", name: "论坛账号" }],
    items: [
      {
        id: "login-forum",
        type: 1,
        name: "Example 论坛",
        notes: "原来的备注",
        folderId: "folder-forum",
        login: {
          username: "lin@example.com",
          password: LIST_SECRET,
          totp: "otpauth://totp/example",
          uris: [{ uri: "https://forum.example.net/login", match: 1 }],
          extraField: "preserve me",
        },
      },
      { id: "login-photo", type: 1, name: "摄影社区", login: { username: "linphoto", password: "photo-secret", uris: [{ uri: "https://photo.example.org", match: null }] } },
      // 真 bw 对没设两步验证的登录返回 totp: null
      { id: "login-book", type: 1, name: "二手书市", login: { username: "lin@example.com", password: "book-secret", totp: null, uris: [{ uri: "https://books.example.com" }, { uri: "https://books.example.com/admin", match: 0 }] } },
      // 存了通行密钥的登录。fido2Credentials 照真实 bw（@bitwarden/cli 2026.11.0）读出来的形状：counter、discoverable 是字符串，带 creationDate
      {
        id: "login-passkey", type: 1, name: "Example 钥匙站", notes: "钥匙站的备注",
        login: {
          username: "lin@example.com", password: "passkey-secret", totp: "otpauth://totp/keysite",
          uris: [{ uri: "https://passkey.example.org", match: 1 }],
          fido2Credentials: [
            { credentialId: "a2V5LTE", keyType: "public-key", keyAlgorithm: "ECDSA", keyCurve: "P-256", keyValue: PASSKEY_KEY, rpId: "passkey.example.org", counter: "7", discoverable: "true", creationDate: "2026-11-01T00:00:00.000Z", userHandle: "bGlu", userName: "lin@example.com", rpName: "Example 钥匙站", userDisplayName: "Lin" },
            // 不可发现的钥匙可以没有 userHandle（Bitwarden 的 JSON 里不带这个字段）
            { credentialId: "a2V5LTI", keyType: "public-key", keyAlgorithm: "ECDSA", keyCurve: "P-256", keyValue: PASSKEY_KEY_2, rpId: "example.org", counter: "0", discoverable: "false", creationDate: "2026-11-02T00:00:00.000Z" },
            // 形状不对的（没有私钥、计数不是数字）不算通行密钥，也不交给 Hob
            { credentialId: "broken-no-key", rpId: "passkey.example.org", keyValue: "" },
            { credentialId: "bad-counter", rpId: "passkey.example.org", keyValue: PASSKEY_KEY, counter: "NaN", discoverable: "true" },
          ],
        },
      },
    ],
  };
}

async function startFakeServeUnix(sockPath, env) {
  const child = spawn(process.execPath, [fixture, "serve", "--hostname", `unix://${sockPath}`], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`假 serve 启动失败：${stderr}`);
    // 假 serve 在 listen 的回调里才把 socket 文件改成 0600：等它改完再试连，不然偶尔会在文件刚建好、还没 chmod 时就连上
    const mode = () => { try { return statSync(sockPath).mode & 0o777; } catch { return 0; } };
    if (mode() === 0o600) {
      const ok = await new Promise((resolveConn) => {
        const sock = connect(sockPath, () => { sock.destroy(); resolveConn(true); });
        sock.once("error", () => { sock.destroy(); resolveConn(false); });
      });
      if (ok) return child;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  child.kill("SIGKILL");
  throw new Error(`假 serve 超时未就绪：${stderr}`);
}

async function withClient(options, callback) {
  const root = mkdtempSync(join(process.env.TMPDIR || "/tmp", "bitwarden-plugin-test-"));
  const db = join(root, "vault.json");
  // database 可以换一份初始密码库（比如几百条登录），默认用 initialDatabase()
  writeFileSync(db, `${JSON.stringify((options?.database ?? initialDatabase)(), null, 2)}\n`);
  const baseEnv = {
    ...process.env,
    BW_CLI_PATH: fixture,
    BW_FAKE_DB: db,
    BW_MCP_SDK_ROOT: sdkRoot,
    ...(options?.defaultUriMatch !== undefined ? { BW_DEFAULT_URI_MATCH: options.defaultUriMatch } : {}),
    BW_SESSION: "fake-session",
    // fail: true 或 "1" 一律拒绝保存；"echo" 拒绝时把请求里的登录信息回显到 stderr
    ...(options?.fail ? { BW_FAKE_FAIL: options.fail === true ? "1" : String(options.fail) } : {}),
    ...(options?.env || {}),
  };

  let sockDir;
  let sockPath;
  let serveChild;
  let serverEnv = baseEnv;
  if (options?.launcher) {
    serverEnv = {
      ...baseEnv,
      BW_DATA: root,
      BW_FAKE_APPDATA: join(root, "bw"),
      BW_CLIENTID: "fake-client",
      BW_CLIENTSECRET: "fake-secret",
      BW_PASSWORD: "fake-password",
    };
  } else {
    sockDir = mkdtempSync("/tmp/bw-test-sock-");
    chmodSync(sockDir, 0o700);
    sockPath = join(sockDir, "bw.sock");
    serveChild = await startFakeServeUnix(sockPath, baseEnv);
    serverEnv = { ...baseEnv, BW_SERVE_SOCKET: sockPath };
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [options?.launcher ? join(bitwardenRoot, "launch.mjs") : server],
    env: serverEnv,
    stderr: "pipe",
  });
  const client = new Client({ name: "bitwarden-plugin-test", version: "1.0.0" });
  let childPid = null;
  try {
    // socket 模式下核对假 serve 的握手目录是 0700、socket 文件是 0600；放在 try 里，核对不过也会走下面的清理，不留下 serve 进程
    if (sockDir) {
      assert.equal(statSync(sockDir).mode & 0o777, 0o700);
      assert.equal(statSync(sockPath).mode & 0o777, 0o600);
    }
    await client.connect(transport);
    childPid = transport.pid;
    await callback(client, db, root);
  } finally {
    childPid = childPid ?? transport.pid;
    await client.close();
    if (childPid && isAlive(childPid)) {
      try { process.kill(childPid, "SIGKILL"); } catch {}
      await waitForPidExit(childPid);
    }
    if (serveChild && serveChild.exitCode === null && serveChild.signalCode === null) {
      serveChild.kill("SIGTERM");
      await new Promise((resolveExit) => {
        const timer = setTimeout(() => { try { serveChild.kill("SIGKILL"); } catch {} resolveExit(); }, 1000);
        serveChild.once("exit", () => { clearTimeout(timer); resolveExit(); });
      });
    }
    if (sockDir) rmSync(sockDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

function resultJson(result) {
  return JSON.stringify(result);
}

test("启动器在同一进程内运行 MCP 服务，之后的命令行调用仍用插件自己的数据目录", async () => {
  await withClient({ launcher: true }, async (client) => {
    const tools = (await client.listTools()).tools;
    assert.ok(tools.some((tool) => tool.name === "list_logins"));
    const result = await client.callTool({ name: "list_logins", arguments: {} });
    assert.match(result.content[0].text, /共 4 条/);
  });
});
test("暴露的工具、app-only visibility 和凭据角色正确", async () => {
  await withClient({}, async (client) => {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "credentials_delete", "credentials_generate", "credentials_list", "credentials_save", "credentials_secret",
      "list_logins", "save_login", "save_login_submit",
    ].sort());
    // 角色是字符串（"generate"），声明了通行密钥的写成对象 { role, passkeys: true }
    const roleOf = (tool) => { const value = tool._meta?.["hob/credentials"]; return value && typeof value === "object" ? value.role : value; };
    for (const role of ["list", "secret", "generate", "save", "delete"]) {
      const tool = tools.find((entry) => roleOf(entry) === role);
      assert.ok(tool);
      assert.deepEqual(tool._meta.ui.visibility, ["app"]);
    }
    assert.deepEqual(tools.find((entry) => entry.name === "save_login_submit")._meta.ui.visibility, ["app"]);
  });
});

test("list_logins 只返回登录概况，不出卡片、不泄露密码", async () => {
  await withClient({}, async (client) => {
    const result = await client.callTool({ name: "list_logins", arguments: {} });
    assert.match(result.content[0].text, /共 4 条/);
    assert.match(result.content[0].text, /Example 论坛 · lin@example.com · https:\/\/forum.example.net\/login · 论坛账号 · 存了：密码、两步验证/);
    assert.equal(result._meta, undefined);
    assert.ok(!resultJson(result).includes(LIST_SECRET));
    const empty = await client.callTool({ name: "list_logins", arguments: { search: "不存在的站点" } });
    assert.equal(empty._meta, undefined);
    assert.equal(empty.content[0].text, "Bitwarden 里没有匹配「不存在的站点」的登录。");
  });
});

test("credentials_list 标出存了通行密钥的登录（hasPasskey、rpIds），credentials_secret 返回通行密钥", async () => {
  await withClient({}, async (client) => {
    const tools = (await client.listTools()).tools;
    const tool = (name) => tools.find((entry) => entry.name === name);
    // 能力声明写在凭据工具的 _meta["hob/credentials"] 上：声明了通行密钥的角色是对象 { role, passkeys: true }
    assert.deepEqual(tool("credentials_list")._meta["hob/credentials"], { role: "list", passkeys: true });
    assert.deepEqual(tool("credentials_secret")._meta["hob/credentials"], { role: "secret", passkeys: true });
    assert.deepEqual(tool("credentials_secret")._meta.ui.visibility, ["app"]);

    // list：存了通行密钥的登录带 hasPasskey 和去重、排好序的 rpIds（这把钥匙属于哪些网站）；别的登录只有 hasPasskey: false
    const listed = await client.callTool({ name: "credentials_list", arguments: {} });
    const byId = Object.fromEntries(listed.structuredContent.logins.map((entry) => [entry.id, entry]));
    assert.equal(byId["login-passkey"].hasPasskey, true);
    assert.deepEqual(byId["login-passkey"].rpIds, ["example.org", "passkey.example.org"]);
    for (const id of ["login-forum", "login-photo", "login-book"]) {
      assert.equal(byId[id].hasPasskey, false);
      assert.equal("rpIds" in byId[id], false);
    }
    assert.ok(!resultJson(listed).includes(PASSKEY_KEY));
    assert.ok(!resultJson(listed).includes("passkey-secret"));
    assert.ok(!resultJson(listed).includes("钥匙站的备注"));
    // 给模型的那份只说存了通行密钥，不给私钥
    const text = await client.callTool({ name: "list_logins", arguments: { search: "passkey.example.org" } });
    assert.match(text.content[0].text, /^Example 钥匙站 · lin@example\.com · https:\/\/passkey\.example\.org · 无文件夹 · 存了：密码、两步验证、通行密钥$/m);
    assert.ok(!resultJson(text).includes(PASSKEY_KEY));

    // secret：passkeys 是凭据协议的形状（字段名和 Bitwarden 的一致）：counter 是数字、discoverable 是布尔，
    // userHandle 没有就给空串，userName 没有就不带；形状不对的条目不返回
    const secret = await client.callTool({ name: "credentials_secret", arguments: { id: "login-passkey" } });
    assert.deepEqual(secret.structuredContent, {
      username: "lin@example.com",
      password: "passkey-secret",
      totp: "otpauth://totp/keysite",
      notes: "钥匙站的备注",
      passkeys: [
        { credentialId: "a2V5LTE", rpId: "passkey.example.org", userHandle: "bGlu", keyValue: PASSKEY_KEY, counter: 7, discoverable: true, userName: "lin@example.com" },
        { credentialId: "a2V5LTI", rpId: "example.org", userHandle: "", keyValue: PASSKEY_KEY_2, counter: 0, discoverable: false },
      ],
    });
    // 一把都没有的登录不带 passkeys 字段
    assert.equal("passkeys" in (await client.callTool({ name: "credentials_secret", arguments: { id: "login-forum" } })).structuredContent, false);
  });
});

test("credentials_save 接受可选 passkeys：按 credentialId 合并，更新计数不动密码、两步验证密钥、备注和别的钥匙", async () => {
  await withClient({}, async (client, db) => {
    const read = (id) => JSON.parse(readFileSync(db, "utf8")).items.find((item) => item.id === id);
    const saveTool = (await client.listTools()).tools.find((tool) => tool.name === "credentials_save");
    assert.deepEqual(saveTool._meta["hob/credentials"], { role: "save", passkeys: true });
    assert.equal(saveTool.inputSchema.properties.passkeys.type, "array");
    assert.ok(!saveTool.inputSchema.required.includes("passkeys"));
    const base = { id: "login-passkey", name: "Example 钥匙站", uris: ["https://passkey.example.org"], username: "lin@example.com", password: "passkey-secret" };

    // Hob 出示通行密钥以后（login.ts 的 savePasskeys）：密码和备注先从 secret 取回来原样带上，两步验证密钥不带；只改这把钥匙的 counter
    const before = read("login-passkey").login;
    const saved = await client.callTool({ name: "credentials_save", arguments: { ...base, notes: "钥匙站的备注", passkeys: [{ credentialId: "a2V5LTE", rpId: "passkey.example.org", userHandle: "bGlu", keyValue: PASSKEY_KEY, counter: 8, discoverable: true }] } });
    assert.equal(saved.structuredContent.id, "login-passkey");
    const after = read("login-passkey").login;
    const first = after.fido2Credentials.find((entry) => entry.credentialId === "a2V5LTE");
    // 存回 Bitwarden 的形状：counter、discoverable 是字符串
    assert.equal(first.counter, "8");
    assert.equal(first.discoverable, "true");
    // 没给的字段（creationDate、userName、rpName、userDisplayName、keyType…）原样留着
    for (const key of ["creationDate", "userName", "rpName", "userDisplayName", "keyType", "keyAlgorithm", "keyCurve", "keyValue", "userHandle"]) assert.equal(first[key], before.fido2Credentials[0][key]);
    // 没提到的钥匙和形状不对的条目都在，密码、两步验证密钥、备注不动；网址原样带回来，单独设过的匹配方式（主机）也留着
    assert.deepEqual(after.fido2Credentials.slice(1), before.fido2Credentials.slice(1));
    assert.equal(after.password, before.password);
    assert.equal(after.totp, before.totp);
    assert.deepEqual(after.uris, before.uris);
    assert.equal(read("login-passkey").notes, "钥匙站的备注");

    // add_passkey 注册的新钥匙：加到后面，补上 creationDate 和 Bitwarden 客户端写死的 keyType / keyAlgorithm / keyCurve
    await client.callTool({ name: "credentials_save", arguments: { ...base, passkeys: [{ credentialId: "bmV3LWtleQ", rpId: "passkey.example.org", userHandle: "bGlu", keyValue: PASSKEY_KEY_2, counter: 0, discoverable: true }] } });
    const added = read("login-passkey").login.fido2Credentials.at(-1);
    assert.deepEqual(Object.keys(added).sort(), ["credentialId", "creationDate", "discoverable", "keyAlgorithm", "keyCurve", "keyType", "keyValue", "rpId", "userHandle", "counter"].sort());
    assert.ok(Math.abs(Date.parse(added.creationDate) - Date.now()) < 60_000);
    assert.equal(`${added.credentialId} ${added.rpId} ${added.userHandle} ${added.keyValue} ${added.counter} ${added.discoverable} ${added.keyType} ${added.keyAlgorithm} ${added.keyCurve}`, `bmV3LWtleQ passkey.example.org bGlu ${PASSKEY_KEY_2} 0 true public-key ECDSA P-256`);
    assert.equal(read("login-passkey").login.fido2Credentials.length, before.fido2Credentials.length + 1);
    // 这次没带 notes、没带 totp：都还是原来的
    assert.equal(read("login-passkey").notes, "钥匙站的备注");
    assert.equal(read("login-passkey").login.totp, before.totp);

    // 不给 passkeys：原样保留（改密码不该把通行密钥冲掉）；secret 读回来的还是能用的形状
    await client.callTool({ name: "credentials_save", arguments: { ...base, name: "Example 钥匙站（改名）", password: "new-passkey-secret" } });
    assert.equal(read("login-passkey").login.fido2Credentials.length, before.fido2Credentials.length + 1);
    assert.equal(read("login-passkey").login.totp, before.totp);
    const secret = (await client.callTool({ name: "credentials_secret", arguments: { id: "login-passkey" } })).structuredContent;
    assert.equal(secret.password, "new-passkey-secret");
    assert.deepEqual(secret.passkeys.find((entry) => entry.credentialId === "a2V5LTE"), { credentialId: "a2V5LTE", rpId: "passkey.example.org", userHandle: "bGlu", keyValue: PASSKEY_KEY, counter: 8, discoverable: true, userName: "lin@example.com" });

    // 空数组：什么都不改（协议里没有删通行密钥的办法）
    const kept = read("login-passkey").login.fido2Credentials;
    await client.callTool({ name: "credentials_save", arguments: { ...base, name: "Example 钥匙站（改名）", password: "new-passkey-secret", passkeys: [] } });
    assert.deepEqual(read("login-passkey").login.fido2Credentials, kept);
    const listed = (await client.callTool({ name: "credentials_list", arguments: {} })).structuredContent.logins.find((login) => login.id === "login-passkey");
    assert.equal(listed.hasPasskey, true);
    assert.deepEqual(listed.rpIds, ["example.org", "passkey.example.org"]);

    // 新建时也能带上通行密钥
    const created = await client.callTool({ name: "credentials_save", arguments: { name: "新的钥匙站", uris: ["https://new-pass.example"], username: "new@example.com", password: "created-secret", passkeys: [{ credentialId: "a2V3", rpId: "new-pass.example", userHandle: "", keyValue: PASSKEY_KEY, counter: 0, discoverable: false, userName: "new@example.com" }] } });
    const stored = read(created.structuredContent.id).login.fido2Credentials;
    assert.equal(stored.length, 1);
    assert.equal(`${stored[0].credentialId} ${stored[0].rpId} ${stored[0].userHandle} ${stored[0].counter} ${stored[0].discoverable} ${stored[0].userName}`, "a2V3 new-pass.example  0 false new@example.com");

    // 网址原样带回来（只给字符串）时沿用库里设过的匹配方式；新写的网址只写 uri
    await client.callTool({ name: "credentials_save", arguments: { ...base, uris: ["https://passkey.example.org", "https://extra.example"], password: "new-passkey-secret" } });
    assert.deepEqual(read("login-passkey").login.uris, [{ uri: "https://passkey.example.org", match: 1 }, { uri: "https://extra.example" }]);
    assert.equal(read("login-passkey").login.fido2Credentials.length, before.fido2Credentials.length + 1);

    // 形状不对的直接拒绝（空 credentialId、负数和小数计数、字符串当布尔），不会悄悄写进库
    const count = JSON.parse(readFileSync(db, "utf8")).items.length;
    const good = { credentialId: "a2V5LTE", rpId: "passkey.example.org", userHandle: "bGlu", keyValue: PASSKEY_KEY, counter: 1, discoverable: true };
    for (const passkeys of [[{ ...good, credentialId: ""}], [{ ...good, counter: -1 }], [{ ...good, counter: 1.5 }], [{ ...good, discoverable: "true" }], [{ ...good, keyValue: "" }]]) {
      const rejected = await client.callTool({ name: "credentials_save", arguments: { ...base, passkeys } });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /Invalid arguments for tool credentials_save: .* at passkeys/);
    }
    assert.equal(JSON.parse(readFileSync(db, "utf8")).items.length, count);
  });

  // 假 bw 把整份请求回显到 stderr：密码、两步验证密钥要抹掉，私钥也一样——这次改的那把和没提到、原样跟着 PUT 回去的都要抹
  await withClient({ fail: "echo" }, async (client) => {
    const failed = await client.callTool({ name: "credentials_save", arguments: { id: "login-passkey", name: "Example 钥匙站", uris: ["https://passkey.example.org"], username: "lin@example.com", password: "save-password-secret", passkeys: [{ credentialId: "a2V5LTE", rpId: "passkey.example.org", userHandle: "bGlu", keyValue: PASSKEY_KEY, counter: 9, discoverable: true }] } });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /拒绝保存/);
    assert.equal(failed.content[0].text.match(/"keyValue":"\[已隐藏\]"/g).length, 3);
    assert.ok(!resultJson(failed).includes(PASSKEY_KEY));
    assert.ok(!resultJson(failed).includes(PASSKEY_KEY_2));
    assert.ok(!resultJson(failed).includes("save-password-secret"));
  });
});

test("save_login 出表单，回调支持取消、保存、重复和错误", async () => {
  await withClient({}, async (client, db) => {
    const shown = await client.callTool({ name: "save_login", arguments: { name: "新论坛", url: "https://new.example", username: "new@example.com", folder: "论坛账号" } });
    const card = shown._meta["hob/card"];
    assert.equal(card.config.callback_tool, "save_login_submit");
    const inputs = JSON.stringify(card);
    assert.match(inputs, /"input_type":"password"/);
    assert.doesNotMatch(inputs, /min_length/);
    assert.match(inputs, /"generate":true/);
    assert.match(inputs, /"论坛账号"/);
    assert.ok(!inputs.includes(LIST_SECRET));

    const cancelled = await client.callTool({ name: "save_login_submit", arguments: {
      card_id: "card-cancel", action: { tag: "button", name: "cancel", form_value: { name: "新论坛", password: "cancel-secret" } },
    } });
    assert.equal(cancelled.content[0].text, "用户取消了保存登录。");
    assert.ok(!resultJson(cancelled).includes("cancel-secret"));

    const saved = await client.callTool({ name: "save_login_submit", arguments: {
      card_id: "card-save", action: { tag: "button", name: "save", form_value: { name: "新论坛", folder: "新文件夹", url: "https://new.example", username: "new@example.com", password: "new-password-secret", notes: "申诉用的账号" } },
    } });
    assert.equal(saved.content[0].text, "用户在 Bitwarden 存好了登录：新论坛（new@example.com），文件夹「新文件夹」。");
    assert.match(saved._meta["hob/card"].body.elements.at(-1).text, /新文件夹/);
    assert.ok(!resultJson(saved).includes("new-password-secret"));
    const database = JSON.parse(readFileSync(db, "utf8"));
    const created = database.items.find((item) => item.name === "新论坛");
    assert.equal(created.login.password, "new-password-secret");
    assert.deepEqual(created.login.uris, [{ uri: "https://new.example" }]);
    assert.equal("match" in created.login.uris[0], false);
    assert.equal(database.folders.at(-1).name, "新文件夹");
    assert.equal(created.notes, "申诉用的账号");

    const duplicate = await client.callTool({ name: "save_login_submit", arguments: {
      card_id: "card-duplicate", action: { tag: "button", name: "save", form_value: { name: "Example 论坛", url: "https://forum.example.net/login", username: "lin@example.com", password: "another-secret" } },
    } });
    assert.equal(duplicate.content.length, 0);
    assert.equal(duplicate._meta["hob/errors"].name, "Bitwarden 里已经有这一条了");
    assert.ok(!resultJson(duplicate).includes("another-secret"));
  });

  await withClient({ fail: true }, async (client) => {
    const failed = await client.callTool({ name: "save_login_submit", arguments: {
      card_id: "card-error", action: { tag: "button", name: "save", form_value: { name: "失败登录", url: "https://fail.example", username: "fail@example.com", password: "error-secret" } },
    } });
    assert.equal(failed.content.length, 0);
    assert.equal(failed._meta["hob/toast"].type, "error");
    assert.match(failed._meta["hob/toast"].content, /拒绝保存/);
    assert.ok(!resultJson(failed).includes("error-secret"));
  });
});

test("五个凭据工具返回 structuredContent，支持取秘密、生成、更新和删除", async () => {
  await withClient({}, async (client, db) => {
    const listed = await client.callTool({ name: "credentials_list", arguments: {} });
    assert.deepEqual(listed.content, []);
    assert.equal(listed.structuredContent.logins.length, 4);
    const byId = Object.fromEntries(listed.structuredContent.logins.map((entry) => [entry.id, entry]));
    assert.deepEqual(byId["login-forum"].uris, [{ uri: "https://forum.example.net/login", match: 1 }]);
    assert.deepEqual(byId["login-photo"].uris, [{ uri: "https://photo.example.org", match: 0 }]);
    assert.deepEqual(byId["login-book"].uris, [{ uri: "https://books.example.com", match: 0 }, { uri: "https://books.example.com/admin", match: 0 }]);
    assert.ok(!resultJson(listed).includes(LIST_SECRET));

    // secret 里的 totp 是库里存的原始密钥，和内置密码库一致；不是假 bw 用 get totp 算的 123456
    const secret = await client.callTool({ name: "credentials_secret", arguments: { id: "login-forum" } });
    assert.deepEqual(secret.structuredContent, { username: "lin@example.com", password: LIST_SECRET, totp: FORUM_TOTP, notes: "原来的备注" });

    const generated = await client.callTool({ name: "credentials_generate", arguments: { length: 20, lowercase: true, uppercase: true, numbers: true, symbols: true } });
    assert.match(generated.structuredContent.password, /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*-])[A-Za-z\d!@#$%^&*-]{20}$/);
    const alnumOnly = await client.callTool({ name: "credentials_generate", arguments: { length: 12, lowercase: true, uppercase: true, numbers: true, symbols: false } });
    assert.match(alnumOnly.structuredContent.password, /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z\d]{12}$/);

    const saved = await client.callTool({ name: "credentials_save", arguments: {
      id: "login-forum", name: "Example 论坛", uris: ["https://forum.example.net/new-login"], username: "updated@example.com", password: "updated-secret", folder: "更新后的文件夹",
    } });
    assert.equal(saved.structuredContent.id, "login-forum");
    assert.equal(saved.structuredContent.folder, "更新后的文件夹");
    const database = JSON.parse(readFileSync(db, "utf8"));
    const updated = database.items.find((item) => item.id === "login-forum");
    assert.equal(updated.login.totp, "otpauth://totp/example");
    assert.equal(updated.login.extraField, "preserve me");
    assert.equal(updated.login.password, "updated-secret");
    assert.equal(updated.notes, "原来的备注");
    const listedAgain = await client.callTool({ name: "credentials_list", arguments: {} });
    assert.ok(!resultJson(listedAgain).includes("原来的备注"));

    const deleted = await client.callTool({ name: "credentials_delete", arguments: { id: "login-social" } });
    assert.deepEqual(deleted.structuredContent ?? {}, {});
    assert.ok(!JSON.parse(readFileSync(db, "utf8")).items.some((item) => item.id === "login-social"));
  });
});

test("credentials_save 接受可选 totp：新建写入，编辑时省略保留、非空覆盖、空字符串删除，列表不泄露密钥", async () => {
  await withClient({}, async (client, db) => {
    const read = (id) => JSON.parse(readFileSync(db, "utf8")).items.find((item) => item.id === id);
    const forum = { id: "login-forum", name: "Example 论坛", uris: ["https://forum.example.net/login"], username: "lin@example.com", password: LIST_SECRET };
    const saveTool = (await client.listTools()).tools.find((tool) => tool.name === "credentials_save");
    assert.equal(saveTool.inputSchema.properties.totp.type, "string");
    assert.ok(!saveTool.inputSchema.required.includes("totp"));

    // 新建：写入 login.totp
    const base = { name: "带两步验证的站", uris: ["https://totp.example"], username: "totp@example.com", password: "totp-password-secret" };
    const created = await client.callTool({ name: "credentials_save", arguments: { ...base, totp: NEW_TOTP, notes: "申诉用的账号" } });
    const id = created.structuredContent.id;
    assert.equal(read(id).login.totp, NEW_TOTP);

    // 列表只说存了两步验证，不带密钥；secret 里的 totp 是库里存的原始密钥
    const listed = await client.callTool({ name: "credentials_list", arguments: {} });
    const entry = listed.structuredContent.logins.find((login) => login.id === id);
    assert.equal(entry.hasTotp, true);
    assert.equal(entry.hasPassword, true);
    assert.ok(!resultJson(listed).includes(NEW_TOTP));
    const text = await client.callTool({ name: "list_logins", arguments: { search: "totp@example.com" } });
    assert.match(text.content[0].text, /共 1 条\n带两步验证的站 · totp@example\.com · https:\/\/totp\.example · 无文件夹 · 存了：密码、两步验证/);
    assert.ok(!resultJson(text).includes(NEW_TOTP));
    const secret = await client.callTool({ name: "credentials_secret", arguments: { id } });
    assert.deepEqual(secret.structuredContent, { username: "totp@example.com", password: "totp-password-secret", totp: NEW_TOTP, notes: "申诉用的账号" });

    // 编辑，没给 totp：原来的密钥不动
    await client.callTool({ name: "credentials_save", arguments: forum });
    assert.equal(read("login-forum").login.totp, FORUM_TOTP);

    // 编辑，给了非空 totp：覆盖；未知字段、备注、文件夹照旧
    await client.callTool({ name: "credentials_save", arguments: { ...forum, totp: NEW_TOTP } });
    const overwritten = read("login-forum");
    assert.equal(overwritten.login.totp, NEW_TOTP);
    assert.equal(overwritten.login.extraField, "preserve me");
    assert.equal(overwritten.notes, "原来的备注");
    assert.equal(overwritten.folderId, "folder-forum");
    // 网址原样带回来，库里设过的匹配方式（主机）留着
    assert.deepEqual(overwritten.login.uris, [{ uri: "https://forum.example.net/login", match: 1 }]);

    // 编辑，给了空字符串：删掉 login.totp；其余不动
    await client.callTool({ name: "credentials_save", arguments: { ...forum, totp: "" } });
    const cleared = read("login-forum");
    assert.equal("totp" in cleared.login, false);
    assert.equal(cleared.login.extraField, "preserve me");
    assert.equal(cleared.notes, "原来的备注");
    assert.equal(cleared.folderId, "folder-forum");
    const listedAfter = await client.callTool({ name: "credentials_list", arguments: {} });
    assert.equal(listedAfter.structuredContent.logins.find((login) => login.id === "login-forum").hasTotp, false);
    const textAfter = await client.callTool({ name: "list_logins", arguments: { search: "forum.example.net" } });
    assert.match(textAfter.content[0].text, /Example 论坛 · lin@example\.com · https:\/\/forum\.example\.net\/login · 论坛账号 · 存了：密码$/m);
    const secretAfter = await client.callTool({ name: "credentials_secret", arguments: { id: "login-forum" } });
    assert.deepEqual(secretAfter.structuredContent, { username: "lin@example.com", password: LIST_SECRET, notes: "原来的备注" });

    // 已经没有密钥的条目再清一次也不报错；totp 只认字符串（数字、null 都直接拒绝，不会被悄悄转成密钥存进去）
    const again = await client.callTool({ name: "credentials_save", arguments: { ...forum, totp: "" } });
    assert.equal(again.structuredContent.id, "login-forum");
    const countBefore = JSON.parse(readFileSync(db, "utf8")).items.length;
    for (const totp of [123456, null]) {
      const rejected = await client.callTool({ name: "credentials_save", arguments: { ...base, totp } });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /Invalid arguments for tool credentials_save: .* at totp/);
    }
    assert.equal(JSON.parse(readFileSync(db, "utf8")).items.length, countBefore);
    assert.equal(read("login-forum").login.totp, undefined);
  });
});

test("credentials_secret 返回库里存的两步验证原始密钥：设置页编辑把它原样存回，密钥不变", async () => {
  await withClient({}, async (client, db) => {
    const read = (id) => JSON.parse(readFileSync(db, "utf8")).items.find((item) => item.id === id);
    // Hob 设置页的编辑流程（web/src/components/PluginLogins.tsx）：打开时读 secret 预填表单，保存时把表单里的值原样发给 credentials_save
    const editAndSave = async (id, fields) => {
      const secret = (await client.callTool({ name: "credentials_secret", arguments: { id } })).structuredContent;
      const edit = { id, ...fields, password: secret.password, totp: secret.totp ?? "", notes: secret.notes ?? "" };
      const saved = await client.callTool({ name: "credentials_save", arguments: { id: edit.id, name: edit.name, uris: edit.uri ? [edit.uri] : [], username: edit.username, password: edit.password, folder: edit.folder, totp: edit.totp, notes: edit.notes } });
      assert.equal(saved.structuredContent.id, id);
      return secret;
    };
    const listed = (await client.callTool({ name: "credentials_list", arguments: {} })).structuredContent.logins;
    const view = (id) => listed.find((login) => login.id === id);

    // 存了密钥的条目：secret 给的是原始密钥（假 bw 的 get totp 会答 123456，不能是它），存回去还是它
    const forumSecret = await editAndSave("login-forum", { name: "Example 论坛（改名）", folder: "论坛账号", uri: "https://forum.example.net/login", username: "lin@example.com" });
    assert.equal(forumSecret.totp, FORUM_TOTP);
    assert.notEqual(forumSecret.totp, "123456");
    assert.deepEqual(Object.keys(forumSecret), ["username", "password", "totp", "notes"]);
    assert.equal(read("login-forum").login.totp, FORUM_TOTP);
    assert.equal(read("login-forum").login.extraField, "preserve me");
    assert.equal(read("login-forum").notes, "原来的备注");

    // 没存密钥的条目（一个没有 totp 字段，一个是真 bw 那样的 totp: null）：secret 不带 totp，表单发空字符串，存回去仍然没有
    for (const [id, name, folder, uri] of [["login-photo", "摄影社区（改名）", "", "https://photo.example.org"], ["login-book", "二手书市（改名）", "", "https://books.example.com"]]) {
      assert.equal(view(id).hasTotp, false);
      const secret = await editAndSave(id, { name, folder, uri, username: view(id).username });
      assert.equal("totp" in secret, false);
      const item = read(id);
      assert.equal("totp" in item.login, false);
      assert.equal(item.name, name);
    }

    // 库里存的是空字符串（等于没存）：列表说没有，secret 也不带，存回去还是没有
    const vault = JSON.parse(readFileSync(db, "utf8"));
    vault.items.find((item) => item.id === "login-photo").login.totp = "";
    writeFileSync(db, `${JSON.stringify(vault, null, 2)}\n`);
    const emptyListed = (await client.callTool({ name: "credentials_list", arguments: {} })).structuredContent.logins.find((login) => login.id === "login-photo");
    assert.equal(emptyListed.hasTotp, false);
    const emptySecret = await editAndSave("login-photo", { name: "摄影社区（再改名）", folder: "", uri: "https://photo.example.org", username: "linphoto" });
    assert.equal("totp" in emptySecret, false);
    assert.equal("totp" in read("login-photo").login, false);
  });
});

test("save_login 的卡片带可选两步验证密钥（schema 不声明、不预填），回调透传、结果卡片不回显，出错时密码和密钥都脱敏", async () => {
  await withClient({}, async (client, db) => {
    const saveLogin = (await client.listTools()).tools.find((tool) => tool.name === "save_login");
    // tools/list 的 schema 不声明 totp：密钥和密码一样，只能由用户在卡片里填，不经过助手
    assert.equal("totp" in saveLogin.inputSchema.properties, false);
    assert.ok(!(saveLogin.inputSchema.required ?? []).includes("totp"));
    assert.match(saveLogin.description, /两步验证密钥/);

    // 卡片：密码框后面多一个选填的密钥框，遮住显示，不用必填、不提供生成
    const shown = await client.callTool({ name: "save_login", arguments: { name: "新论坛", url: "https://new.example", username: "new@example.com", folder: "论坛账号" } });
    const form = shown._meta["hob/card"].body.elements[0].elements;
    const totpInput = form.find((element) => element.name === "totp");
    assert.deepEqual(totpInput, { tag: "input", name: "totp", label: "两步验证密钥", input_type: "password", placeholder: "选填" });
    assert.ok(form.indexOf(totpInput) > form.findIndex((element) => element.name === "password"));
    assert.ok(form.indexOf(totpInput) < form.findIndex((element) => element.name === "notes"));
    assert.ok(!resultJson(shown).includes(LIST_SECRET));

    // 调用方硬塞 totp 也不会被预填进卡片：密钥框照旧是空的，密钥不出现在返回里
    const notPrefilled = await client.callTool({ name: "save_login", arguments: { name: "硬塞", totp: NEW_TOTP } });
    assert.deepEqual(notPrefilled._meta["hob/card"].body.elements[0].elements.find((element) => element.name === "totp"), totpInput);
    assert.ok(!resultJson(notPrefilled).includes(NEW_TOTP));

    // 保存：密钥进了 Bitwarden，文字和结果卡片里都只有「已填写」
    const saved = await client.callTool({ name: "save_login_submit", arguments: {
      card_id: "card-totp", action: { tag: "button", name: "save", form_value: { name: "带两步验证的站", url: "https://totp.example", username: "totp@example.com", password: "totp-password-secret", totp: NEW_TOTP, notes: "申诉用的账号" } },
    } });
    assert.equal(saved.content[0].text, "用户在 Bitwarden 存好了登录：带两步验证的站（totp@example.com），文件夹「」。");
    const card = saved._meta["hob/card"];
    const rows = card.body.elements.filter((element) => element.tag === "column_set").map((element) => element.columns.map((column) => column.elements[0].text));
    assert.deepEqual(rows, [["名称", "带两步验证的站"], ["网址", "https://totp.example"], ["用户名", "totp@example.com"], ["密码", "已填写"], ["两步验证", "已填写"], ["备注", "申诉用的账号"]]);
    assert.match(card.body.elements.at(-1).text, /^已保存/);
    assert.ok(!resultJson(saved).includes(NEW_TOTP));
    assert.ok(!resultJson(saved).includes("totp-password-secret"));
    const created = JSON.parse(readFileSync(db, "utf8")).items.find((item) => item.name === "带两步验证的站");
    assert.equal(created.login.totp, NEW_TOTP);
    assert.equal(created.notes, "申诉用的账号");

    // 没填密钥：结果卡片没有「两步验证」这一行
    const plain = await client.callTool({ name: "save_login_submit", arguments: {
      card_id: "card-plain", action: { tag: "button", name: "save", form_value: { name: "没填密钥的站", url: "https://plain.example", username: "plain@example.com", password: "plain-password-secret", totp: "" } },
    } });
    const plainRows = plain._meta["hob/card"].body.elements.filter((element) => element.tag === "column_set").map((element) => element.columns[0].elements[0].text);
    assert.deepEqual(plainRows, ["名称", "网址", "用户名", "密码"]);
    assert.equal("totp" in JSON.parse(readFileSync(db, "utf8")).items.find((item) => item.name === "没填密钥的站").login, false);

    // 取消、重复：填过的密钥不跟着回来
    const cancelled = await client.callTool({ name: "save_login_submit", arguments: {
      card_id: "card-cancel-totp", action: { tag: "button", name: "cancel", form_value: { name: "取消的站", password: "cancel-password", totp: NEW_TOTP } },
    } });
    assert.match(resultJson(cancelled), /两步验证/);
    assert.ok(!resultJson(cancelled).includes(NEW_TOTP));
    assert.ok(!resultJson(cancelled).includes("cancel-password"));
    const duplicate = await client.callTool({ name: "save_login_submit", arguments: {
      card_id: "card-duplicate-totp", action: { tag: "button", name: "save", form_value: { name: "Example 论坛", url: "https://forum.example.net/login", username: "lin@example.com", password: "another-secret", totp: NEW_TOTP } },
    } });
    assert.equal(duplicate._meta["hob/errors"].name, "Bitwarden 里已经有这一条了");
    assert.ok(!resultJson(duplicate).includes(NEW_TOTP));
    assert.equal(JSON.parse(readFileSync(db, "utf8")).items.find((item) => item.id === "login-forum").login.totp, FORUM_TOTP);
  });

  // 假 bw 把整份请求回显到 stderr：密码和两步验证密钥都要被抹掉，卡片回调和 credentials_save 都一样
  await withClient({ fail: "echo" }, async (client) => {
    const failed = await client.callTool({ name: "save_login_submit", arguments: {
      card_id: "card-error-totp", action: { tag: "button", name: "save", form_value: { name: "失败登录", url: "https://fail.example", username: "fail@example.com", password: "error-password-secret", totp: "error-totp-secret" } },
    } });
    assert.equal(failed.content.length, 0);
    assert.equal(failed._meta["hob/toast"].type, "error");
    assert.match(failed._meta["hob/toast"].content, /拒绝保存.*"totp":"\[已隐藏\]"/);
    assert.ok(!resultJson(failed).includes("error-password-secret"));
    assert.ok(!resultJson(failed).includes("error-totp-secret"));
    const failedSave = await client.callTool({ name: "credentials_save", arguments: { name: "失败登录", uris: ["https://fail.example"], username: "fail@example.com", password: "save-password-secret", totp: "save-totp-secret" } });
    assert.equal(failedSave.isError, true);
    assert.match(failedSave.content[0].text, /拒绝保存.*"totp":"\[已隐藏\]"/);
    assert.ok(!resultJson(failedSave).includes("save-password-secret"));
    assert.ok(!resultJson(failedSave).includes("save-totp-secret"));
  });
});

test("默认匹配方式配置只作用于未单独设置 match 的网址，已设置的保留原值", async () => {
  await withClient({ launcher: true, defaultUriMatch: "主机" }, async (client) => {
    const listed = await client.callTool({ name: "credentials_list", arguments: {} });
    const byId = Object.fromEntries(listed.structuredContent.logins.map((entry) => [entry.id, entry]));
    // 已单独设了 match: 1 / match: 0 的保持不变，match: null 和没设 match 的填默认「主机」(1)
    assert.deepEqual(byId["login-forum"].uris, [{ uri: "https://forum.example.net/login", match: 1 }]);
    assert.deepEqual(byId["login-photo"].uris, [{ uri: "https://photo.example.org", match: 1 }]);
    assert.deepEqual(byId["login-book"].uris, [{ uri: "https://books.example.com", match: 1 }, { uri: "https://books.example.com/admin", match: 0 }]);
  });

  for (const [label, expected] of [["开始于", 2], ["精确", 3], ["从不", 5]]) {
    await withClient({ defaultUriMatch: label }, async (client) => {
      const listed = await client.callTool({ name: "credentials_list", arguments: {} });
      const photo = listed.structuredContent.logins.find((entry) => entry.id === "login-photo");
      assert.deepEqual(photo.uris, [{ uri: "https://photo.example.org", match: expected }]);
    });
  }
});

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code !== "ESRCH"; }
}

async function waitForPidExit(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.fail(`进程 ${pid} 在 ${timeoutMs}ms 后仍未退出`);
}

function launcherEnv(root, extra = {}) {
  const db = join(root, "vault.json");
  writeFileSync(db, `${JSON.stringify(initialDatabase(), null, 2)}\n`);
  return {
    ...process.env,
    BW_CLI_PATH: fixture,
    BW_FAKE_DB: db,
    BW_MCP_SDK_ROOT: sdkRoot,
    BW_DATA: root,
    BW_FAKE_APPDATA: join(root, "bw"),
    BW_CLIENTID: "fake-client",
    BW_CLIENTSECRET: "fake-secret",
    BW_PASSWORD: "fake-password",
    ...extra,
  };
}

async function spawnLauncherReady(root, extra = {}) {
  const child = spawn(process.execPath, [join(bitwardenRoot, "launch.mjs")], {
    env: launcherEnv(root, extra),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  // 发送 MCP initialize 确认 launch.mjs 已完成 bw serve 启动并进入 MCP 服务循环
  let stdout = "";
  child.stdout.setEncoding("utf8");
  const initReply = new Promise((resolveReply, rejectReply) => {
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("\n")) resolveReply(stdout.split("\n")[0]);
    });
    child.once("exit", (code, signal) => rejectReply(new Error(`提前退出(${code}/${signal}): ${stderr}`)));
  });
  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
  })}\n`);
  await initReply;
  return { child, getStderr: () => stderr };
}

test("serve 起不来时插件退出并把原因写到 stderr，不回退到命令行", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR || "/tmp", "bitwarden-fail-test-"));
  let child;
  try {
    child = spawn(process.execPath, [join(bitwardenRoot, "launch.mjs")], {
      env: launcherEnv(root, { BW_FAKE_SERVE_FAIL: "startup" }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise((resolveExit) => child.once("exit", (c) => resolveExit(c)));
    assert.notEqual(code, 0);
    assert.match(stderr, /启动 Bitwarden serve 失败/);
    assert.match(stderr, /假 Bitwarden serve 启动失败：模拟启动错误/);
  } finally {
    if (child?.pid && isAlive(child.pid)) {
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("serve 中途崩溃时插件把原因写到 stderr 后退出", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR || "/tmp", "bitwarden-crash-test-"));
  let child;
  try {
    let getStderr;
    ({ child, getStderr } = await spawnLauncherReady(root, { BW_FAKE_SERVE_CRASH_ON: "/list/object/folders" }));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_logins", arguments: {} } })}\n`);
    const code = await new Promise((resolveExit) => child.once("exit", (c) => resolveExit(c)));
    assert.notEqual(code, 0);
    assert.match(getStderr(), /Bitwarden serve 意外退出/);
    assert.match(getStderr(), /假 Bitwarden serve 中途崩溃/);
  } finally {
    if (child?.pid && isAlive(child.pid)) {
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("插件进程正常关闭或被杀（SIGTERM / SIGKILL）后 serve 子进程不残留", async () => {
  for (const mode of ["close", "SIGTERM", "SIGKILL"]) {
    const root = mkdtempSync(join(process.env.TMPDIR || "/tmp", "bitwarden-kill-test-"));
    const pidFile = join(root, "serve.pid");
    let launchChild;
    let servePid;
    try {
      if (mode === "close") {
        await withClient({ launcher: true, env: { BW_FAKE_SERVE_PID_FILE: pidFile } }, async (client) => {
          await client.callTool({ name: "list_logins", arguments: {} });
          servePid = Number(readFileSync(pidFile, "utf8").trim());
          assert.ok(servePid > 0 && isAlive(servePid));
        });
        await waitForPidExit(servePid);
      } else {
        ({ child: launchChild } = await spawnLauncherReady(root, { BW_FAKE_SERVE_PID_FILE: pidFile }));
        servePid = Number(readFileSync(pidFile, "utf8").trim());
        assert.ok(servePid > 0 && isAlive(servePid));
        launchChild.kill(mode);
        await new Promise((resolveExit) => launchChild.once("exit", resolveExit));
        await waitForPidExit(servePid);
      }
    } finally {
      if (launchChild?.pid && isAlive(launchChild.pid)) {
        try { process.kill(launchChild.pid, "SIGKILL"); } catch {}
      }
      if (servePid && isAlive(servePid)) {
        try { process.kill(servePid, "SIGKILL"); } catch {}
      }
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("父进程退出或标准输入关闭后，launch.mjs 和 serve 在几秒内都退出", async () => {
  // 1) 标准输入关闭
  {
    const root = mkdtempSync(join(process.env.TMPDIR || "/tmp", "bitwarden-stdin-test-"));
    const pidFile = join(root, "serve.pid");
    let launchChild;
    let servePid;
    try {
      ({ child: launchChild } = await spawnLauncherReady(root, { BW_FAKE_SERVE_PID_FILE: pidFile }));
      servePid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(isAlive(launchChild.pid));
      assert.ok(servePid > 0 && isAlive(servePid));
      launchChild.stdin.end();
      await waitForPidExit(launchChild.pid, 5000);
      await waitForPidExit(servePid, 5000);
    } finally {
      if (launchChild?.pid && isAlive(launchChild.pid)) {
        try { process.kill(launchChild.pid, "SIGKILL"); } catch {}
      }
      if (servePid && isAlive(servePid)) {
        try { process.kill(servePid, "SIGKILL"); } catch {}
      }
      rmSync(root, { recursive: true, force: true });
    }
  }

  // 2) 父进程（插件宿主）退出：即便 stdin 管道写端仍被别的进程拿着，launch.mjs 发现父进程消失也必须退出并收掉 serve
  {
    const root = mkdtempSync(join(process.env.TMPDIR || "/tmp", "bitwarden-parent-exit-test-"));
    const pidFile = join(root, "serve.pid");
    const launchPidFile = join(root, "launch.pid");
    let hostChild;
    let launchPid;
    let servePid;
    try {
      const hostScript = `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const child = spawn(process.execPath, [${JSON.stringify(join(bitwardenRoot, "launch.mjs"))}], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        writeFileSync(${JSON.stringify(launchPidFile)}, String(child.pid));
        let out = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          out += chunk;
          if (out.includes("\\n")) process.stdout.write("READY\\n");
        });
        child.stdin.write(JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "host", version: "1.0.0" } },
        }) + "\\n");
        setInterval(() => {}, 10000);
      `;
      hostChild = spawn(process.execPath, ["--input-type=module", "-e", hostScript], {
        env: launcherEnv(root, { BW_FAKE_SERVE_PID_FILE: pidFile }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      await new Promise((resolveReady, rejectReady) => {
        hostChild.stdout.setEncoding("utf8");
        hostChild.stdout.on("data", (chunk) => {
          if (chunk.includes("READY")) resolveReady();
        });
        hostChild.once("exit", (c, s) => rejectReady(new Error(`host提前退出(${c}/${s})`)));
      });
      launchPid = Number(readFileSync(launchPidFile, "utf8").trim());
      servePid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(launchPid > 0 && isAlive(launchPid));
      assert.ok(servePid > 0 && isAlive(servePid));

      hostChild.kill("SIGKILL");
      await new Promise((resolveExit) => hostChild.once("exit", resolveExit));
      await waitForPidExit(launchPid, 5000);
      await waitForPidExit(servePid, 5000);
    } finally {
      if (hostChild?.pid && isAlive(hostChild.pid)) {
        try { process.kill(hostChild.pid, "SIGKILL"); } catch {}
      }
      if (launchPid && isAlive(launchPid)) {
        try { process.kill(launchPid, "SIGKILL"); } catch {}
      }
      if (servePid && isAlive(servePid)) {
        try { process.kill(servePid, "SIGKILL"); } catch {}
      }
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("握手临时目录 0700、socket 文件 0600，握手后立即删除不残留", async () => {
  let seenDir;
  let seenSocket;
  const { clientSocket, serverSocket } = await createServeConnection({
    onListening: ({ dir, socketPath }) => {
      seenDir = dir;
      seenSocket = socketPath;
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(socketPath).mode & 0o777, 0o600);
    },
  });
  try {
    assert.equal(existsSync(seenSocket), false);
    assert.equal(existsSync(seenDir), false);
  } finally {
    clientSocket.destroy();
    serverSocket.destroy();
  }
});

test("list_logins 最多列 50 条，多出来的提示用 search 缩小范围", async () => {
  // 不带 search 时整个库都会回到模型手里（实测有人 400 多条）：照自带密码库的做法截到 50 条
  const bulk = (count) => () => ({
    folders: [],
    items: Array.from({ length: count }, (_, index) => ({ id: `login-bulk-${index + 1}`, type: 1, name: `批量登录 ${index + 1}`, login: { username: `user${index + 1}@example.com`, password: `bulk-secret-${index + 1}`, uris: [{ uri: `https://bulk${index + 1}.example.com` }] } })),
  });
  await withClient({ database: bulk(60) }, async (client) => {
    const result = await client.callTool({ name: "list_logins", arguments: {} });
    const lines = result.content[0].text.split("\n");
    assert.equal(lines.length, 52);
    assert.equal(lines[0], "共 60 条");
    assert.match(lines[1], /^批量登录 1 · user1@example\.com · https:\/\/bulk1\.example\.com · 无文件夹 · 存了：密码$/);
    assert.match(lines[50], /^批量登录 50 · /);
    assert.equal(lines[51], "还有 10 条，用 search 缩小范围");
    assert.ok(!resultJson(result).includes("bulk-secret"));
    // 用 search 缩小范围以后就不截
    const searched = await client.callTool({ name: "list_logins", arguments: { search: "user5@" } });
    assert.match(searched.content[0].text, /^共 1 条\n批量登录 5 · /);
    // 截的只是给模型的文字；界面的 credentials_list 还是全部
    assert.equal((await client.callTool({ name: "credentials_list", arguments: {} })).structuredContent.logins.length, 60);
  });
  // 正好 50 条不出提示
  await withClient({ database: bulk(50) }, async (client) => {
    const lines = (await client.callTool({ name: "list_logins", arguments: {} })).content[0].text.split("\n");
    assert.equal(lines.length, 51);
    assert.equal(lines.at(-1).startsWith("还有"), false);
  });
});

test("常驻 serve 下连续 20 次 list_logins 正常完成", async (t) => {
  await withClient({ launcher: true }, async (client) => {
    await client.callTool({ name: "list_logins", arguments: {} });
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      const result = await client.callTool({ name: "list_logins", arguments: {} });
      assert.match(result.content[0].text, /共 4 条/);
    }
    const elapsedMs = performance.now() - t0;
    t.diagnostic(`fake serve 20x list_logins: ${elapsedMs.toFixed(2)} ms`);
  });
});
