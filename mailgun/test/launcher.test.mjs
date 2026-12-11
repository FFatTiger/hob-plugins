// mailgun 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离、失败路径和真实 mcp.json 接线。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MIN_NODE,
  PASSTHROUGH_ENV,
  assertNodeVersion,
  buildChildEnv,
  buildSpawnSpec,
  readConfig,
} from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SECRET = "placeholder-mailgun-key-0001";

// 用户正常填写的配置，相当于 mcp.json 展开后的 HOB_* 环境变量。
const VALID = {
  HOB_MAILGUN_API_KEY: SECRET,
  HOB_MAILGUN_REGION: "eu",
  HOB_MAILGUN_TOOLSETS: "validate,inspect",
};

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
  ...VALID,
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/probe",
  LANG: "zh_CN.UTF-8",
  HTTPS_PROXY: "http://127.0.0.1:7890",
  MAILGUN_API_KEY: "host-poison",
  MAILGUN_API_REGION: "us",
  MAILGUN_MCP_TAGS: "host-poison",
  AWS_SECRET_ACCESS_KEY: "host-aws",
  GITHUB_TOKEN: "host-gh",
  HOB_MONGO_URI: "mongodb://leak",
  HOB_SOMETHING_ELSE: "host-internal",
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

// 假的包运行器：在临时目录里写一个可执行的 npx，只把它拼在 PATH 最前面。
// 生产代码照常按 PATH 找包运行器，没有任何能替换可执行文件的环境变量后门。
async function fakeRunner(body, name = "npx") {
  const dir = await mkdtemp(join(tmpdir(), "mailgun-launcher-"));
  const file = join(dir, name);
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("readConfig 读 API Key、区域和工具组，并拒绝非法值", () => {
  assert.deepEqual(readConfig(VALID), { apiKey: SECRET, region: "eu", toolset: "validate,inspect" });
  assert.deepEqual(readConfig({ HOB_MAILGUN_API_KEY: SECRET }), { apiKey: SECRET, region: "", toolset: "" });
  assert.throws(() => readConfig({}), /缺少必填配置 MAILGUN_API_KEY/);
  assert.throws(() => readConfig({ HOB_MAILGUN_API_KEY: "  " }), /缺少必填配置 MAILGUN_API_KEY/);
  assert.throws(() => readConfig({ HOB_MAILGUN_API_KEY: "a\nb" }), /换行或空字符/);
  assert.throws(() => readConfig({ HOB_MAILGUN_API_KEY: SECRET, HOB_MAILGUN_REGION: "cn" }), /只能是 us 或 eu/);
  assert.throws(() => readConfig({ HOB_MAILGUN_API_KEY: SECRET, HOB_MAILGUN_TOOLSETS: "validate; rm -rf /" }), /工具组或标签名/);
});

test("POSIX 下用 argv 数组直接启动包运行器，不经过 shell", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(VALID, platform);
    assert.equal(spec.command, "npx");
    assert.deepEqual(spec.args, ["--yes", "@mailgun/mcp-server@2.4.0"]);
    assert.equal(spec.windowsVerbatimArguments, false);
    assert.equal(Object.hasOwn(spec, "shell"), false);
  }
});

test("敏感配置不进入命令行", () => {
  const joined = buildSpawnSpec(VALID, "linux").args.join(" ");
  assert.ok(!joined.includes(SECRET), "API Key 不该出现在 argv 里");
  assert.ok(!joined.includes("eu"), "区域走环境变量，不进 argv");
});

test("Windows 下由 cmd.exe 启动并逐参数加引号，百分号和换行被拒绝", () => {
  const spec = buildSpawnSpec(VALID, "win32");
  assert.match(spec.command, /cmd\.exe$/i);
  assert.deepEqual(spec.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.match(spec.args[4], /^"/);
  assert.ok(spec.args[4].includes("npx.cmd"));
  assert.equal(spec.windowsVerbatimArguments, true);
});

test("宿主环境只按白名单放行，同名变量、无关凭据和别的插件配置都进不去", () => {
  const child = buildChildEnv(readConfig(VALID), HOST);
  assert.equal(child.PATH, HOST.PATH);
  assert.equal(child.HOME, HOST.HOME);
  assert.equal(child.HTTPS_PROXY, HOST.HTTPS_PROXY);
  assert.equal(child.MAILGUN_API_KEY, SECRET);
  assert.equal(child.MAILGUN_API_REGION, "eu");
  assert.equal(child.MAILGUN_MCP_TAGS, "validate,inspect");
  assert.equal(child.npm_config_ignore_scripts, "true");
  for (const leaked of ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "HOB_MONGO_URI", "HOB_SOMETHING_ELSE", ...Object.keys(VALID)]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
  for (const key of Object.keys(child)) assert.ok(key === key.toUpperCase() || PASSTHROUGH_ENV.includes(key) || key.startsWith("npm_config_"), key);
});

test("区域和工具组留空时不往下传，交给上游默认值", () => {
  const child = buildChildEnv(readConfig({ HOB_MAILGUN_API_KEY: SECRET }), {});
  assert.deepEqual(Object.keys(child).sort(), ["MAILGUN_API_KEY", "npm_config_ignore_scripts"]);
});

test("Node 版本门槛与上游 engines 一致", () => {
  assert.deepEqual(MIN_NODE, [20, 20, 2]);
  assert.doesNotThrow(() => assertNodeVersion(MIN_NODE, "22.23.3"));
  assert.throws(() => assertNodeVersion(MIN_NODE, "20.20.1"), /需要 Node\.js 20\.20\.2/);
});

test("缺少必填配置时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /\[mailgun\]/);
  assert.match(result.stderr, /MAILGUN_API_KEY/);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fakePath = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  aws: process.env.AWS_SECRET_ACCESS_KEY || null,
  key: process.env.MAILGUN_API_KEY || null,
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(7));
`);
  const result = await runLauncher({ ...VALID, PATH: fakePath, HOME: HOST.HOME, AWS_SECRET_ACCESS_KEY: "host-aws" });
  assert.equal(result.code, 7, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv, ["--yes", "@mailgun/mcp-server@2.4.0"]);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.aws, null);
  assert.equal(payload.key, SECRET, "配置应该以 MAILGUN_API_KEY 进到子进程");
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

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把 mcp.json 的 env 模板换成测试值后
// 交给 buildSpawnSpec。这条断言保证 mcp.json 的键名和 launcher.mjs 读的键名始终一致，
// 且每个 userConfig 都真的进了子进程环境，而不是单测里自己编的短名。
const SAMPLE = {
  MAILGUN_API_KEY: "placeholder_key_value",
  REGION: "eu",
  TOOLSETS: "diagnose",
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
    const match = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(template);
    assert.ok(match, name + " 的值应该是 ${user_config.KEY} 形式，实际是 " + template);
    const key = match[1];
    assert.ok(Object.hasOwn(plugin.userConfig ?? {}, key), "mcp.json 引用了 userConfig 里没有的 " + key);
    assert.ok(Object.hasOwn(SAMPLE, key), "接线测试缺 " + key + " 的样例值");
    assert.ok(name.startsWith("HOB_"), name + " 应该以 HOB_ 开头");
    env[name] = SAMPLE[key];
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
  assert.equal(spec.env.MAILGUN_API_KEY, SAMPLE.MAILGUN_API_KEY);
  assert.equal(spec.env.MAILGUN_API_REGION, SAMPLE.REGION);
  assert.equal(spec.env.MAILGUN_MCP_TAGS, SAMPLE.TOOLSETS);
  assert.equal(spec.env.npm_config_ignore_scripts, "true");
  for (const value of Object.values(SAMPLE)) {
    assert.ok(Object.values(spec.env).includes(value), "配置值 " + value + " 没有进入子进程环境，实际 env：" + Object.keys(spec.env).join(","));
  }
});
