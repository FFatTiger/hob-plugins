// volcengine-ecs 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离和失败路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildChildEnv, businessEnv, buildSpawnSpec, dataRootFromEnv, readConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));
const DATA = resolve(join(tmpdir(), "hob-volcengine-ecs-data"));

// 用户正常填写的配置，相当于 mcp.json 展开后的 HOB_* 环境变量。
const VALID = {
  "HOB_VOLCENGINE_DATA": DATA,
  "HOB_VOLCENGINE_ACCESS_KEY": "AKLTs3cr3t",
  "HOB_VOLCENGINE_SECRET_KEY": "c2VjcmV0LXZhbHVl",
  "HOB_VOLCENGINE_REGION": "",
  "HOB_VOLCENGINE_ENDPOINT": "",
};

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
  ...VALID,
  "PATH": "/home/probe/.local/bin:/usr/local/bin:/usr/bin:/bin",
  "HOME": "/home/probe",
  "LANG": "zh_CN.UTF-8",
  "HTTPS_PROXY": "http://127.0.0.1:7890",
  "VOLCENGINE_ACCESS_KEY": "host-poison",
  "VOLCENGINE_SECRET_KEY": "host-poison",
  "VOLCENGINE_REGION": "host-poison",
  "AWS_SECRET_ACCESS_KEY": "host-aws",
  "GITHUB_TOKEN": "host-gh",
  "HOB_SOMETHING_ELSE": "host-internal",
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

// 假的包运行器：在临时目录里写一个可执行的 uvx，只把它拼在 PATH 最前面。
// 生产代码照常按 PATH 找包运行器，没有任何能替换可执行文件的环境变量后门。
async function fakeRunner(body) {
  const dir = await mkdtemp(join(tmpdir(), "volcengine-launcher-"));
  const file = join(dir, "uvx");
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("POSIX 下用 argv 数组直接启动 uvx，不经过 shell", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(VALID, platform);
    assert.equal(spec.command, "uvx");
    assert.deepEqual(spec.args, ["--python", "3.12", "--from", "mcp-server-ecs==0.2.1", "mcp-server-ecs"]);
    assert.equal(spec.windowsVerbatimArguments, false);
    assert.equal(Object.hasOwn(spec, "shell"), false);
  }
});

test("AK/SK 映射成官方 SDK 读的环境变量，地域默认 cn-beijing", () => {
  assert.deepEqual(businessEnv(readConfig(VALID)), {
    VOLCENGINE_ACCESS_KEY: "AKLTs3cr3t",
    VOLCENGINE_SECRET_KEY: "c2VjcmV0LXZhbHVl",
    VOLCENGINE_REGION: "cn-beijing",
  });
  assert.equal(readConfig({ ...VALID, "HOB_VOLCENGINE_REGION": "ap-southeast-1" }).region, "ap-southeast-1");
  assert.equal(
    readConfig({ ...VALID, "HOB_VOLCENGINE_ENDPOINT": "https://open.volcengineapi.com" }).endpoint,
    "https://open.volcengineapi.com",
  );
});

test("缺少 AK 或 SK 时明确报错", () => {
  assert.throws(() => readConfig({}), /缺少必填配置 ACCESS_KEY/);
  assert.throws(() => readConfig({ "HOB_VOLCENGINE_ACCESS_KEY": "ak" }), /缺少必填配置 SECRET_KEY/);
});

test("地域和接口地址只接受受限格式", () => {
  for (const bad of ["cn beijing", "CN-Beijing", "cn-beijing;id"]) {
    assert.throws(() => readConfig({ ...VALID, "HOB_VOLCENGINE_REGION": bad }), /REGION/, bad + " 应该被拒绝");
  }
  for (const bad of ["http://open.volcengineapi.com", "https://user:pw@open.volcengineapi.com", "open.volcengineapi.com"]) {
    assert.throws(() => readConfig({ ...VALID, "HOB_VOLCENGINE_ENDPOINT": bad }), /ENDPOINT/, bad + " 应该被拒绝");
  }
});

test("AK/SK 不进入命令行", () => {
  const joined = buildSpawnSpec(VALID, "linux").args.join(" ");
  for (const secret of ["AKLTs3cr3t", "c2VjcmV0LXZhbHVl"]) assert.ok(!joined.includes(secret), "凭据不该出现在 argv 里");
});

test("Windows 下由 cmd.exe 启动并逐参数加引号", () => {
  const spec = buildSpawnSpec(VALID, "win32");
  assert.match(spec.command, /cmd\.exe$/i);
  assert.deepEqual(spec.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.match(spec.args[4], /^"/);
  assert.ok(spec.args[4].includes("uvx.exe"));
  assert.equal(spec.windowsVerbatimArguments, true);
});

test("宿主环境只按白名单放行，同名变量和无关凭据都进不去", () => {
  const child = buildChildEnv(readConfig(VALID), HOST);
  assert.equal(child.PATH, HOST.PATH);
  assert.equal(child.HOME, HOST.HOME);
  assert.equal(child.HTTPS_PROXY, HOST.HTTPS_PROXY);
  assert.equal(child.VOLCENGINE_ACCESS_KEY, "AKLTs3cr3t");
  assert.equal(child.VOLCENGINE_SECRET_KEY, "c2VjcmV0LXZhbHVl");
  assert.equal(child.VOLCENGINE_REGION, "cn-beijing");
  assert.equal(Object.hasOwn(child, "VOLCENGINE_ENDPOINT"), false, "没填 ENDPOINT 就不该注入");
  for (const leaked of ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "HOB_SOMETHING_ELSE", "HOB_VOLCENGINE_ACCESS_KEY", "HOB_VOLCENGINE_SECRET_KEY", "HOB_VOLCENGINE_DATA"]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  assert.equal(child.UV_CACHE_DIR, join(DATA, ".uv-cache"));
  assert.equal(child.UV_PYTHON_INSTALL_DIR, join(DATA, ".uv-python"));
  assert.equal(child.UV_NO_PROGRESS, "1");
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("uv 缓存和 Python 钉在插件数据目录，缺少数据目录时明确报错", () => {
  const spec = buildSpawnSpec(VALID, "linux");
  assert.equal(spec.cwd, DATA);
  assert.equal(spec.env.UV_CACHE_DIR, join(DATA, ".uv-cache"));
  assert.equal(spec.env.UV_PYTHON_INSTALL_DIR, join(DATA, ".uv-python"));
  assert.throws(() => dataRootFromEnv({}), /HOB_VOLCENGINE_DATA/);
});

test("缺少 AK 时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME, HOB_VOLCENGINE_DATA: DATA });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /ACCESS_KEY/);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fakePath = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  aws: process.env.AWS_SECRET_ACCESS_KEY || null,
  ak: process.env.VOLCENGINE_ACCESS_KEY || null,
  region: process.env.VOLCENGINE_REGION || null,
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(7));
`);
  const result = await runLauncher({ ...VALID, PATH: fakePath, HOME: HOST.HOME, AWS_SECRET_ACCESS_KEY: "host-aws" });
  assert.equal(result.code, 7, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv, ["--python", "3.12", "--from", "mcp-server-ecs==0.2.1", "mcp-server-ecs"]);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.aws, null);
  assert.equal(payload.ak, "AKLTs3cr3t");
  assert.equal(payload.region, "cn-beijing");
});

test("SIGTERM 转发给子进程，退出码透传", async () => {
  const fakePath = await fakeRunner(`process.on("SIGTERM", () => {
  process.stderr.write("CHILD_GOT_SIGTERM\\n");
  process.exit(3);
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
  assert.equal(result.code, 3);
});

test("带换行的配置直接拒绝，不写进子进程环境", () => {
  assert.throws(() => readConfig({ ...VALID, "HOB_VOLCENGINE_SECRET_KEY": "a\nb" }), /换行/);
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把 mcp.json 的 env 模板换成测试值后
// 交给 buildSpawnSpec。键名对不上时 readConfig 会抛 ConfigError，真实启动就必然失败，
// 这条断言保证 mcp.json 的键名和 launcher.mjs 读的键名始终一致，且每个配置都真的进了子进程环境。
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// mcp.json 里引用的每个 userConfig 项各给一个测试值。
const SAMPLE = {
  ACCESS_KEY: "AKLTtestonly",
  SECRET_KEY: "sec_volcengine_test",
  REGION: "cn-shanghai",
  ENDPOINT: "https://ecs.example.com",
};

// 接线正确时，这些配置应该以这些名字和值进入子进程环境。
const EXPECTED = {
  VOLCENGINE_ACCESS_KEY: "AKLTtestonly",
  VOLCENGINE_SECRET_KEY: "sec_volcengine_test",
  VOLCENGINE_REGION: "cn-shanghai",
  VOLCENGINE_ENDPOINT: "https://ecs.example.com",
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
    assert.ok(name.startsWith("HOB_VOLCENGINE_"), name + " 应该以 HOB_VOLCENGINE_ 开头");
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
  assert.equal(env.HOB_VOLCENGINE_DATA, DATA, "mcp.json 没有把插件数据目录接进来");
  // 每个必填配置都必须真的接进 mcp.json，否则装好也启动不了。
  for (const [key, config] of Object.entries(plugin.userConfig ?? {})) {
    if (config.required) {
      assert.ok(Object.values(server.env ?? {}).includes("${user_config." + key + "}"), "必填配置 " + key + " 没有接进 mcp.json 的 env");
    }
  }

  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.command, "uvx");
  assert.equal(spec.cwd, DATA);
  assert.equal(spec.env.UV_CACHE_DIR, join(DATA, ".uv-cache"));
  assert.equal(spec.env.UV_PYTHON_INSTALL_DIR, join(DATA, ".uv-python"));
  for (const [name, value] of Object.entries(EXPECTED)) {
    assert.equal(spec.env[name], value, name + " 没有按预期进入子进程环境");
  }
  // 每个配置的测试值都要真的出现在子进程环境里，证明整条映射链路没丢东西。
  for (const value of Object.values(SAMPLE)) {
    assert.ok(Object.values(spec.env).includes(value), "配置值 " + value + " 没有进入子进程环境，实际 env：" + Object.keys(spec.env).join(","));
  }
});
