// ms-365 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离、失败路径和真实 mcp.json 接线。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MIN_NODE, assertNodeVersion, buildChildEnv, buildSpawnSpec, dataRootFromEnv, readConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DATA = "/tmp/hob-ms365-data";

const VALID = { HOB_MS365_DATA: DATA, HOB_MS365_READ_ONLY: "true" };

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
  ...VALID,
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/probe",
  READ_ONLY: "false",
  MS365_MCP_OAUTH_TOKEN: "host-poison",
  MS365_MCP_CLIENT_SECRET: "host-poison",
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

async function fakeRunner(body, name = "npx") {
  const dir = await mkdtemp(join(tmpdir(), "ms365-launcher-"));
  const file = join(dir, name);
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("readConfig 默认只读，可以显式关掉", () => {
  assert.deepEqual(readConfig({}), { readOnly: true });
  assert.deepEqual(readConfig({ HOB_MS365_READ_ONLY: "false" }), { readOnly: false });
  assert.deepEqual(readConfig({ HOB_MS365_READ_ONLY: "no" }), { readOnly: false });
  assert.throws(() => readConfig({ HOB_MS365_READ_ONLY: "maybe" }), /只能是 true 或 false/);
});

test("数据目录必须由宿主注入，令牌缓存落在数据目录里", () => {
  assert.equal(dataRootFromEnv({ HOB_MS365_DATA: DATA }), DATA);
  assert.throws(() => dataRootFromEnv({}), /缺少插件数据目录/);
  assert.equal(buildSpawnSpec(VALID, "linux").env.MS365_MCP_TOKEN_CACHE_PATH, join(DATA, "token-cache.json"));
});

test("POSIX 下用 argv 数组直接启动包运行器，只读用启动参数表达，cwd 钉在数据目录", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(VALID, platform);
    assert.equal(spec.command, "npx");
    assert.deepEqual(spec.args, ["--yes", "@softeria/ms-365-mcp-server@0.204.1", "--read-only"]);
    assert.equal(spec.cwd, DATA);
    assert.equal(Object.hasOwn(spec, "shell"), false);
  }
  assert.deepEqual(buildSpawnSpec({ HOB_MS365_DATA: DATA, HOB_MS365_READ_ONLY: "false" }, "linux").args, [
    "--yes",
    "@softeria/ms-365-mcp-server@0.204.1",
  ]);
});

test("Windows 下由 cmd.exe 启动并逐参数加引号", () => {
  const spec = buildSpawnSpec(VALID, "win32");
  assert.match(spec.command, /cmd\.exe$/i);
  assert.deepEqual(spec.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.ok(spec.args[4].includes("npx.cmd"));
  assert.equal(spec.windowsVerbatimArguments, true);
});

test("宿主环境只按白名单放行：上游自己的变量、无关凭据和 HOB_* 都进不去", () => {
  const child = buildChildEnv(readConfig(VALID), HOST, DATA);
  assert.equal(child.PATH, HOST.PATH);
  assert.equal(child.HOME, HOST.HOME);
  assert.equal(child.MS365_MCP_TOKEN_CACHE_PATH, join(DATA, "token-cache.json"));
  assert.equal(child.npm_config_ignore_scripts, "true");
  for (const leaked of ["READ_ONLY", "MS365_MCP_OAUTH_TOKEN", "MS365_MCP_CLIENT_SECRET", "OPENAI_API_KEY", "HOB_OTHER_PLUGIN", ...Object.keys(VALID)]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("Node 版本门槛与上游 engines 一致", () => {
  assert.deepEqual(MIN_NODE, [20, 0, 0]);
  assert.throws(() => assertNodeVersion(MIN_NODE, "18.20.0"), /需要 Node\.js 20\.0\.0/);
});

test("缺少数据目录时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /\[ms-365\]/);
  assert.match(result.stderr, /缺少插件数据目录/);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fakePath = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  cache: process.env.MS365_MCP_TOKEN_CACHE_PATH || null,
  cwd: process.cwd(),
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(9));
`);
  const dir = await mkdtemp(join(tmpdir(), "ms365-data-"));
  const data = join(dir, "data");
  const result = await runLauncher({ HOB_MS365_DATA: data, HOB_MS365_READ_ONLY: "true", PATH: fakePath, HOME: HOST.HOME });
  assert.equal(result.code, 9, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv, ["--yes", "@softeria/ms-365-mcp-server@0.204.1", "--read-only"]);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.cache, join(data, "token-cache.json"));
  assert.equal(payload.cwd, data);
});

test("SIGTERM 转发给子进程，退出码透传", async () => {
  const fakePath = await fakeRunner(`process.on("SIGTERM", () => {
  process.stderr.write("CHILD_GOT_SIGTERM\\n");
  process.exit(1);
});
process.stdin.resume();
setInterval(() => {}, 1000);
process.stderr.write("READY\\n");
`);
  const dir = await mkdtemp(join(tmpdir(), "ms365-data-"));
  const data = join(dir, "data");
  await mkdir(data, { recursive: true });
  const child = spawn(process.execPath, [LAUNCHER], {
    env: { HOB_MS365_DATA: data, PATH: fakePath, HOME: HOST.HOME },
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
  assert.equal(result.code, 1);
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json（含 ${hob.plugin_data}），
// 换成测试值后交给 buildSpawnSpec，保证两边键名一致、配置真的进了子进程环境。
const SAMPLE = { READ_ONLY: "true" };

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
  assert.equal(env.HOB_MS365_DATA, DATA, "mcp.json 没有把插件数据目录接进来");

  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.command, "npx");
  assert.equal(spec.env.MS365_MCP_TOKEN_CACHE_PATH, join(DATA, "token-cache.json"));
  assert.ok(spec.args.includes("--read-only"), "只读开关没传到 argv：" + spec.args.join(" "));
  assert.equal(spec.cwd, DATA);
});
