// qdrant 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离、失败路径和真实 mcp.json 接线。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildChildEnv, buildSpawnSpec, dataRootFromEnv, readConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DATA = "/tmp/hob-qdrant-data";
const SECRET = "placeholder-qdrant-key-0001";

const VALID = {
  HOB_QDRANT_DATA: DATA,
  HOB_QDRANT_COLLECTION: "hob_memory",
  HOB_QDRANT_URL: "https://example.cloud.qdrant.io:6333",
  HOB_QDRANT_API_KEY: SECRET,
  HOB_QDRANT_READ_ONLY: "true",
  HOB_QDRANT_SEARCH_LIMIT: "25",
};

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
  ...VALID,
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/probe",
  HTTPS_PROXY: "http://127.0.0.1:7890",
  QDRANT_URL: "http://host-poison:6333",
  QDRANT_API_KEY: "host-poison",
  COLLECTION_NAME: "host-poison",
  OPENAI_API_KEY: "sk-test",
  HOB_OTHER_PLUGIN: "host-internal",
};

function runLauncher(env, { input = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [LAUNCHER], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function fakeRunner(body) {
  const dir = await mkdtemp(join(tmpdir(), "qdrant-launcher-"));
  const file = join(dir, "uvx");
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("readConfig 要求集合名，并强制地址与本地目录二选一", () => {
  assert.deepEqual(readConfig(VALID), {
    url: "https://example.cloud.qdrant.io:6333",
    localPath: "",
    collection: "hob_memory",
    apiKey: SECRET,
    searchLimit: 25,
    readOnly: true,
  });
  assert.equal(readConfig({ HOB_QDRANT_COLLECTION: "mem", HOB_QDRANT_LOCAL_PATH: "db" }).localPath, "db");
  assert.equal(readConfig({ HOB_QDRANT_COLLECTION: "mem", HOB_QDRANT_URL: "http://127.0.0.1:6333" }).searchLimit, 10);
  assert.throws(() => readConfig({}), /至少要填一个/);
  assert.throws(() => readConfig({ HOB_QDRANT_COLLECTION: "mem" }), /至少要填一个/);
  assert.throws(
    () => readConfig({ HOB_QDRANT_COLLECTION: "mem", HOB_QDRANT_URL: "http://a:6333", HOB_QDRANT_LOCAL_PATH: "db" }),
    /只能填一个/,
  );
  assert.throws(() => readConfig({ HOB_QDRANT_URL: "http://a:6333" }), /缺少必填配置 COLLECTION_NAME/);
  assert.throws(() => readConfig({ HOB_QDRANT_URL: "ftp://a", HOB_QDRANT_COLLECTION: "mem" }), /http:\/\/ 或 https:\/\//);
  assert.throws(() => readConfig({ HOB_QDRANT_URL: "http://a:6333", HOB_QDRANT_COLLECTION: "mem x" }), /集合名规则/);
  assert.throws(() => readConfig({ HOB_QDRANT_URL: "http://a:6333", HOB_QDRANT_COLLECTION: "mem", HOB_QDRANT_SEARCH_LIMIT: "101" }), /1 到 100/);
  assert.throws(() => readConfig({ HOB_QDRANT_URL: "http://a:6333", HOB_QDRANT_COLLECTION: "mem", HOB_QDRANT_READ_ONLY: "x" }), /只能是 true 或 false/);
});

test("POSIX 下用 uvx 的 argv 数组启动，不经过 shell，cwd 钉在数据目录", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(VALID, platform);
    assert.equal(spec.command, "uvx");
    assert.deepEqual(spec.args, ["--python", "3.12", "--from", "mcp-server-qdrant==0.8.1", "mcp-server-qdrant"]);
    assert.equal(spec.cwd, DATA);
    assert.equal(Object.hasOwn(spec, "shell"), false);
    assert.equal(spec.windowsVerbatimArguments, false);
  }
});

test("敏感配置不进入命令行", () => {
  const joined = buildSpawnSpec(VALID, "linux").args.join(" ");
  for (const secret of [SECRET, "example.cloud.qdrant.io"]) assert.ok(!joined.includes(secret), "不该出现在 argv 里：" + secret);
});

test("Windows 下由 cmd.exe 启动并逐参数加引号", () => {
  const spec = buildSpawnSpec(VALID, "win32");
  assert.match(spec.command, /cmd\.exe$/i);
  assert.deepEqual(spec.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.ok(spec.args[4].includes("uvx.exe"));
  assert.equal(spec.windowsVerbatimArguments, true);
});

test("宿主环境只按白名单放行：上游变量、无关凭据和 HOB_* 都进不去", () => {
  const child = buildChildEnv(readConfig(VALID), HOST, DATA);
  assert.equal(child.PATH, HOST.PATH);
  assert.equal(child.HOME, HOST.HOME);
  assert.equal(child.QDRANT_URL, "https://example.cloud.qdrant.io:6333");
  assert.equal(child.QDRANT_API_KEY, SECRET);
  assert.equal(child.COLLECTION_NAME, "hob_memory");
  assert.equal(child.QDRANT_READ_ONLY, "true");
  assert.equal(child.QDRANT_SEARCH_LIMIT, "25");
  for (const leaked of ["OPENAI_API_KEY", "HOB_OTHER_PLUGIN", ...Object.keys(VALID)]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("uv 缓存、Python 和 fastembed 权重都钉在插件数据目录", () => {
  const child = buildChildEnv(readConfig(VALID), HOST, DATA);
  assert.equal(child.UV_CACHE_DIR, join(DATA, ".uv-cache"));
  assert.equal(child.UV_PYTHON_INSTALL_DIR, join(DATA, ".uv-python"));
  assert.equal(child.FASTEMBED_CACHE_PATH, join(DATA, "models"));
  assert.equal(child.HF_HOME, join(DATA, "models"));
});

test("本地模式的相对路径按插件数据目录展开，不落到工作目录", () => {
  const spec = buildSpawnSpec({ HOB_QDRANT_DATA: DATA, HOB_QDRANT_COLLECTION: "mem", HOB_QDRANT_LOCAL_PATH: "db" }, "linux");
  assert.equal(spec.env.QDRANT_LOCAL_PATH, join(DATA, "db"));
  assert.equal(Object.hasOwn(spec.env, "QDRANT_URL"), false);
});

test("缺少数据目录时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /\[qdrant\]/);
  assert.match(result.stderr, /缺少插件数据目录/);
  assert.equal(dataRootFromEnv({ HOB_QDRANT_DATA: DATA }), DATA);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fakePath = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  key: process.env.QDRANT_API_KEY || null,
  cwd: process.cwd(),
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(8));
`);
  const result = await runLauncher({ ...VALID, PATH: fakePath, HOME: HOST.HOME });
  assert.equal(result.code, 8, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv, ["--python", "3.12", "--from", "mcp-server-qdrant==0.8.1", "mcp-server-qdrant"]);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.key, SECRET);
  assert.equal(payload.cwd, DATA);
});

test("SIGTERM 转发给子进程，退出码透传", async () => {
  const fakePath = await fakeRunner(`process.on("SIGTERM", () => {
  process.stderr.write("CHILD_GOT_SIGTERM\\n");
  process.exit(5);
});
process.stdin.resume();
setInterval(() => {}, 1000);
process.stderr.write("READY\\n");
`);
  const child = spawn(process.execPath, [LAUNCHER], {
    env: { ...VALID, PATH: fakePath, HOME: HOST.HOME },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 100 && !stderr.includes("READY"); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(stderr, /READY/, "假运行器没起来：" + stderr);
  child.kill("SIGTERM");
  const result = await exited;
  assert.match(stderr, /CHILD_GOT_SIGTERM/);
  assert.equal(result.code, 5);
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把模板换成测试值后交给 buildSpawnSpec。
const SAMPLE = {
  COLLECTION_NAME: "from_mcp_json",
  QDRANT_URL: "http://127.0.0.1:6333",
  QDRANT_LOCAL_PATH: "",
  QDRANT_API_KEY: "placeholder_qdrant_key",
  READ_ONLY: "true",
  SEARCH_LIMIT: "5",
};

test("真实 mcp.json 接线：键名与 launcher.mjs 一致，配置全部映射进子进程环境", () => {
  const plugin = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(ROOT, "mcp.json"), "utf8"));
  const server = mcp.mcpServers[plugin.name];
  assert.ok(server, "mcp.json 里没有 " + plugin.name + " 这个服务");
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${hob.plugin_root}/launcher.mjs"]);

  const env = {};
  for (const [name, template] of Object.entries(server.env ?? {})) {
    assert.ok(name.startsWith("HOB_"), name + " 应该以 HOB_ 开头");
    if (template === "${hob.plugin_data}") {
      env[name] = DATA;
      continue;
    }
    const match = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(template);
    assert.ok(match, name + " 的值应该是 ${user_config.KEY} 或 ${hob.plugin_data}，实际是 " + template);
    const key = match[1];
    assert.ok(Object.hasOwn(plugin.userConfig ?? {}, key), "mcp.json 引用了 userConfig 里没有的 " + key);
    assert.ok(Object.hasOwn(SAMPLE, key), "接线测试缺 " + key + " 的样例值");
    env[name] = SAMPLE[key];
  }
  // 每个必填配置都必须真的接进 mcp.json。
  for (const [key, config] of Object.entries(plugin.userConfig ?? {})) {
    if (config.required) {
      assert.ok(Object.values(server.env ?? {}).includes("${user_config." + key + "}"), "必填配置 " + key + " 没有接进 mcp.json 的 env");
    }
  }
  assert.equal(env.HOB_QDRANT_DATA, DATA, "mcp.json 没有把插件数据目录接进来");

  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.command, "uvx");
  assert.equal(spec.env.COLLECTION_NAME, SAMPLE.COLLECTION_NAME);
  assert.equal(spec.env.QDRANT_URL, SAMPLE.QDRANT_URL);
  assert.equal(spec.env.QDRANT_API_KEY, SAMPLE.QDRANT_API_KEY);
  assert.equal(spec.env.QDRANT_READ_ONLY, "true");
  assert.equal(spec.env.QDRANT_SEARCH_LIMIT, SAMPLE.SEARCH_LIMIT);
  assert.equal(spec.cwd, DATA);
});
