// qweather 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离和失败路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildChildEnv, buildSpawnSpec, readConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));

// 用户正常填写的配置，相当于 mcp.json 展开后的 HOB_* 环境变量。
const VALID = {
    "HOB_QWEATHER_API_KEY": "qw-secret-value",
    "HOB_QWEATHER_API_BASE": "https://devapi.qweather.com",
    "HOB_QWEATHER_PROJECT_ID": "",
    "HOB_QWEATHER_KEY_ID": "",
    "HOB_QWEATHER_PRIVATE_KEY_PATH": "",
    "HOB_QWEATHER_DEVELOPER_ID": ""
};

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
    "HOB_QWEATHER_API_KEY": "qw-secret-value",
    "HOB_QWEATHER_API_BASE": "https://devapi.qweather.com",
    "HOB_QWEATHER_PROJECT_ID": "",
    "HOB_QWEATHER_KEY_ID": "",
    "HOB_QWEATHER_PRIVATE_KEY_PATH": "",
    "HOB_QWEATHER_DEVELOPER_ID": "",
    "PATH": "/usr/local/bin:/usr/bin:/bin",
    "HOME": "/home/probe",
    "LANG": "zh_CN.UTF-8",
    "HTTPS_PROXY": "http://127.0.0.1:7890",
    "QWEATHER_API_KEY": "host-poison",
    "QWEATHER_API_BASE": "host-poison",
    "QWEATHER_PRIVATE_KEY": "host-poison",
    "AWS_SECRET_ACCESS_KEY": "host-aws",
    "GITHUB_TOKEN": "host-gh",
    "HOB_SOMETHING_ELSE": "host-internal"
};

const ARGV = ["--yes", "qweather-mcp@2.1.0"];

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

// 假的包运行器：在临时目录里写一个可执行的 npx，只把它拼在 PATH 最前面。
// 生产代码照常按 PATH 找包运行器，没有任何能替换可执行文件的环境变量后门，
// 所以这里跑的就是真实的 npx 查找路径。
async function fakeRunner(body) {
  const dir = await mkdtemp(join(tmpdir(), "qweather-launcher-"));
  const file = join(dir, "npx");
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("POSIX 下用 argv 数组直接启动包运行器，不经过 shell", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(VALID, platform);
    assert.equal(spec.command, "npx");
    assert.deepEqual(spec.args, ARGV);
    assert.equal(spec.windowsVerbatimArguments, false);
    assert.equal(Object.hasOwn(spec, "shell"), false);
  }
});

test("敏感配置不进入命令行", () => {
  const joined = buildSpawnSpec(VALID, "linux").args.join(" ");
  for (const secret of ["qw-secret-value"]) assert.ok(!joined.includes(secret), secret + " 不该出现在 argv 里");
});

test("Windows 下由 cmd.exe 启动并逐参数加引号", () => {
  const spec = buildSpawnSpec(VALID, "win32");
  assert.match(spec.command, /cmd\.exe$/i);
  assert.deepEqual(spec.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.match(spec.args[4], /^"/);
  assert.ok(spec.args[4].includes("npx.cmd"));
  assert.equal(spec.windowsVerbatimArguments, true);
});

test("宿主环境只按白名单放行，同名变量和无关凭据都进不去", () => {
  const child = buildChildEnv(readConfig(VALID), HOST);
  assert.equal(child.PATH, HOST.PATH);
  assert.equal(child.HOME, HOST.HOME);
  assert.equal(child.HTTPS_PROXY, HOST.HTTPS_PROXY);
  assert.equal(child.QWEATHER_API_KEY, "qw-secret-value");
  assert.equal(child.QWEATHER_API_BASE, "https://devapi.qweather.com");
  assert.equal(Object.hasOwn(child, "QWEATHER_PRIVATE_KEY"), false);
  for (const leaked of ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "HOB_SOMETHING_ELSE", "HOB_QWEATHER_API_KEY", "HOB_QWEATHER_PROJECT_ID", "QWEATHER_PRIVATE_KEY"]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("npm 侧禁用安装脚本", () => {
  assert.equal(buildChildEnv(readConfig(VALID), HOST).npm_config_ignore_scripts, "true");
});

test("缺少必填配置时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME, HOB_QWEATHER_API_KEY: "" });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /缺少鉴权配置/);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fakePath = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  aws: process.env.AWS_SECRET_ACCESS_KEY || null,
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(7));
`);
  const result = await runLauncher({ ...VALID, PATH: fakePath, HOME: HOST.HOME, AWS_SECRET_ACCESS_KEY: "host-aws" });
  assert.equal(result.code, 7, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv, ARGV);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.aws, null);
});

test("SIGTERM 转发给子进程，退出码透传", async () => {
  // 先装信号处理再报告 READY，避免测试在两者之间发信号把子进程直接按默认行为杀掉。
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

test("JWT 三项必须齐全，齐全时优先用 JWT", () => {
  assert.throws(() => readConfig({ HOB_QWEATHER_PROJECT_ID: "p", HOB_QWEATHER_KEY_ID: "k" }), /三项一起填/);
  const jwt = readConfig({
    HOB_QWEATHER_PROJECT_ID: "P123",
    HOB_QWEATHER_KEY_ID: "K123",
    HOB_QWEATHER_PRIVATE_KEY_PATH: "/home/probe/ed25519.pem",
  });
  const env = buildChildEnv(jwt, { PATH: HOST.PATH });
  assert.equal(env.QWEATHER_PROJECT_ID, "P123");
  assert.equal(env.QWEATHER_PRIVATE_KEY_PATH, "/home/probe/ed25519.pem");
  assert.equal(Object.hasOwn(env, "QWEATHER_API_KEY"), false, "JWT 模式下不该再带 API Key");
});

test("API_BASE 只接受 http(s) 网址", () => {
  assert.throws(() => readConfig({ HOB_QWEATHER_API_KEY: "k", HOB_QWEATHER_API_BASE: "ftp://example.com" }), /API_BASE/);
  assert.equal(readConfig({ HOB_QWEATHER_API_KEY: "k", HOB_QWEATHER_API_BASE: "https://abc.re.qweatherapi.com/" }).apiBase, "https://abc.re.qweatherapi.com");
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把 mcp.json 的 env 模板换成测试值后
// 交给 buildSpawnSpec。mcp.json 的键名和 launcher.mjs 读的键名一旦对不上，这条断言就会失败。
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DATA_DIR = join(tmpdir(), "qweather-wiring-data");

// mcp.json 里引用的每个 userConfig 项各给一个测试值。
const SAMPLE = {
  API_KEY: "qw-test-key",
  API_BASE: "https://devapi.qweather.com",
  PROJECT_ID: "",
  KEY_ID: "",
  PRIVATE_KEY_PATH: "",
  DEVELOPER_ID: "",
};

// 接线正确时，这些配置应该以这些名字和值进入子进程环境。
const EXPECTED = {
  QWEATHER_API_KEY: "qw-test-key",
  QWEATHER_API_BASE: "https://devapi.qweather.com",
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
    const whole = /^\$\{([^}]+)\}$/.exec(template);
    assert.ok(whole, name + " 的值应该整体是一个模板变量，实际是 " + template);
    const key = whole[1];
    let value;
    if (key === "hob.plugin_root") value = ROOT;
    else if (key === "hob.plugin_data") value = DATA_DIR;
    else {
      const userConfig = /^user_config\.([A-Za-z0-9_]+)$/.exec(key);
      assert.ok(userConfig, name + " 里的模板值不认识：" + template);
      const configKey = userConfig[1];
      assert.ok(Object.hasOwn(plugin.userConfig ?? {}, configKey), "mcp.json 引用了 userConfig 里没有的 " + configKey);
      assert.ok(Object.hasOwn(SAMPLE, configKey), "接线测试缺 " + configKey + " 的样例值");
      value = String(SAMPLE[configKey]);
    }
    assert.ok(name.startsWith("HOB_"), name + " 应该以 HOB_ 开头");
    env[name] = value;
  }
  // 每个必填配置都必须真的接进 mcp.json，否则装好也启动不了。
  for (const [key, config] of Object.entries(plugin.userConfig ?? {})) {
    if (config.required) {
      assert.ok(Object.values(server.env ?? {}).includes("${user_config." + key + "}"), "必填配置 " + key + " 没有接进 mcp.json 的 env");
    }
  }

  // 键名对不上时 readConfig 会在这里抛 ConfigError。
  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.command, "npx");
  assert.deepEqual(spec.args, ARGV);
  for (const [name, value] of Object.entries(EXPECTED)) {
    assert.equal(spec.env[name], value, name + " 没有按预期进入子进程环境");
  }
  // 每个配置的测试值都要真的出现在子进程环境里，证明整条映射链路没丢东西。
  for (const value of Object.values(SAMPLE)) {
    if (String(value) === "") continue;
    assert.ok(Object.values(spec.env).includes(String(value)), "配置值 " + value + " 没有进入子进程环境，实际 env：" + Object.keys(spec.env).join(","));
  }
});
