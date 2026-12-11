// redis 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离、失败路径和真实 mcp.json 接线。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_DB, DEFAULT_PORT, buildChildEnv, buildSpawnSpec, dataRootFromEnv, readConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DATA = "/tmp/hob-redis-data";
const SECRET = "redis-pass-0001";

const VALID = {
  HOB_REDIS_DATA: DATA,
  HOB_REDIS_HOST: "redis.internal",
  HOB_REDIS_PORT: "6380",
  HOB_REDIS_DB: "2",
  HOB_REDIS_USERNAME: "hob_reader",
  HOB_REDIS_PASSWORD: SECRET,
  HOB_REDIS_SSL: "true",
};

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
  ...VALID,
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/probe",
  REDIS_HOST: "host-poison",
  REDIS_PWD: "host-poison",
  REDIS_PORT: "1",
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
  const dir = await mkdtemp(join(tmpdir(), "redis-launcher-"));
  const file = join(dir, "uvx");
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("readConfig 默认值、端口库号和密码解析", () => {
  assert.deepEqual(readConfig(VALID), {
    host: "redis.internal",
    port: 6380,
    db: 2,
    username: "hob_reader",
    password: SECRET,
    ssl: true,
  });
  assert.deepEqual(readConfig({}), { host: "", port: DEFAULT_PORT, db: DEFAULT_DB, username: "", password: "", ssl: false });
  assert.throws(() => readConfig({ HOB_REDIS_PORT: "0" }), /1 到 65535/);
  assert.throws(() => readConfig({ HOB_REDIS_PORT: "6379.5" }), /1 到 65535/);
  assert.throws(() => readConfig({ HOB_REDIS_DB: "-1" }), /0 到 1024/);
  assert.throws(() => readConfig({ HOB_REDIS_HOST: "redis internal" }), /只能是主机名或 IP/);
  assert.throws(() => readConfig({ HOB_REDIS_USERNAME: "a b" }), /不能有空格或 @/);
  assert.throws(() => readConfig({ HOB_REDIS_SSL: "maybe" }), /只能是 true 或 false/);
  assert.throws(() => readConfig({ HOB_REDIS_PASSWORD: "a\nb" }), /换行或空字符/);
});

test("POSIX 下用 uvx 的 argv 数组启动，不经过 shell，cwd 钉在数据目录", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(VALID, platform);
    assert.equal(spec.command, "uvx");
    assert.deepEqual(spec.args, ["--python", "3.12", "--from", "redis-mcp-server==0.5.1", "redis-mcp-server"]);
    assert.equal(spec.cwd, DATA);
    assert.equal(Object.hasOwn(spec, "shell"), false);
    assert.equal(spec.windowsVerbatimArguments, false);
  }
});

test("密码只走环境变量，绝不进命令行", () => {
  const args = buildSpawnSpec(VALID, "linux").args;
  assert.ok(args.every((arg) => !arg.includes(SECRET)));
  // 上游的 --password/--host 这类参数会把值暴露在进程列表里，这里确认一个都没传。
  for (const flag of ["--password", "--pwd", "--username", "--host", "--port", "--db", "--ssl"]) {
    assert.ok(!args.includes(flag), flag + " 不该出现在 argv 里");
  }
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
  assert.equal(child.REDIS_HOST, "redis.internal");
  assert.equal(child.REDIS_PORT, "6380");
  assert.equal(child.REDIS_DB, "2");
  assert.equal(child.REDIS_USERNAME, "hob_reader");
  assert.equal(child.REDIS_PWD, SECRET);
  assert.equal(child.REDIS_SSL, "true");
  for (const leaked of ["OPENAI_API_KEY", "HOB_OTHER_PLUGIN", ...Object.keys(VALID)]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("uv 缓存和 Python 钉在插件数据目录，cwd 也在那里（上游会 load_dotenv）", () => {
  const spec = buildSpawnSpec(VALID, "linux");
  assert.equal(spec.env.UV_CACHE_DIR, join(DATA, ".uv-cache"));
  assert.equal(spec.env.UV_PYTHON_INSTALL_DIR, join(DATA, ".uv-python"));
  assert.equal(spec.cwd, DATA);
});

test("端口、库号和 TLS 总有明确取值，不受宿主环境残留影响", () => {
  const spec = buildSpawnSpec({ HOB_REDIS_DATA: DATA }, "linux");
  assert.equal(spec.env.REDIS_PORT, String(DEFAULT_PORT));
  assert.equal(spec.env.REDIS_DB, String(DEFAULT_DB));
  assert.equal(spec.env.REDIS_SSL, "false");
  assert.equal(Object.hasOwn(spec.env, "REDIS_HOST"), false);
  assert.equal(Object.hasOwn(spec.env, "REDIS_PWD"), false);
});

test("缺少数据目录时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /\[redis\]/);
  assert.match(result.stderr, /缺少插件数据目录/);
  assert.equal(dataRootFromEnv({ HOB_REDIS_DATA: DATA }), DATA);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fakePath = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  pwd: process.env.REDIS_PWD || null,
  cwd: process.cwd(),
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(3));
`);
  const result = await runLauncher({ ...VALID, PATH: fakePath, HOME: HOST.HOME });
  assert.equal(result.code, 3, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv, ["--python", "3.12", "--from", "redis-mcp-server==0.5.1", "redis-mcp-server"]);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.pwd, SECRET);
  assert.equal(payload.cwd, DATA);
});

test("SIGTERM 转发给子进程，退出码透传", async () => {
  const fakePath = await fakeRunner(`process.on("SIGTERM", () => {
  process.stderr.write("CHILD_GOT_SIGTERM\\n");
  process.exit(6);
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
  assert.equal(result.code, 6);
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把模板换成测试值后交给 buildSpawnSpec。
const SAMPLE = {
  HOST: "127.0.0.1",
  PORT: "6379",
  DB: "1",
  USERNAME: "hob_user",
  PASSWORD: "placeholder_pass_value",
  SSL: "false",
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
  assert.equal(env.HOB_REDIS_DATA, DATA, "mcp.json 没有把插件数据目录接进来");

  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.command, "uvx");
  assert.equal(spec.env.REDIS_HOST, SAMPLE.HOST);
  assert.equal(spec.env.REDIS_PORT, SAMPLE.PORT);
  assert.equal(spec.env.REDIS_DB, SAMPLE.DB);
  assert.equal(spec.env.REDIS_USERNAME, SAMPLE.USERNAME);
  assert.equal(spec.env.REDIS_PWD, SAMPLE.PASSWORD);
  assert.equal(spec.env.REDIS_SSL, SAMPLE.SSL);
  assert.equal(spec.cwd, DATA);
});
