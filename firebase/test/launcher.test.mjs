// firebase 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离和失败路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MIN_NODE, assertNodeVersion, buildArgs, buildChildEnv, businessEnv, buildSpawnSpec, readConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));

// 用户什么都不填：上游按默认目录和自动探测工作。
const VALID = {
  "HOB_FIREBASE_PROJECT_DIR": "",
  "HOB_FIREBASE_ONLY": "",
  "HOB_FIREBASE_SERVICE_ACCOUNT_FILE": "",
};

const WITH_DIR = {
  "HOB_FIREBASE_PROJECT_DIR": "/srv/apps/shop",
  "HOB_FIREBASE_ONLY": "core,firestore",
  "HOB_FIREBASE_SERVICE_ACCOUNT_FILE": "",
};

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
  ...WITH_DIR,
  "PATH": "/usr/local/bin:/usr/bin:/bin",
  "HOME": "/home/probe",
  "LANG": "zh_CN.UTF-8",
  "HTTPS_PROXY": "http://127.0.0.1:7890",
  "GOOGLE_APPLICATION_CREDENTIALS": "/home/probe/host-key.json",
  "FIREBASE_TOKEN": "host-poison",
  "AWS_SECRET_ACCESS_KEY": "host-aws",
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

// 假的包运行器：在临时目录里写一个可执行的 npx，只把它拼在 PATH 最前面。
// 生产代码照常按 PATH 找包运行器，没有任何能替换可执行文件的环境变量后门。
async function fakeRunner(body) {
  const dir = await mkdtemp(join(tmpdir(), "firebase-launcher-"));
  const file = join(dir, "npx");
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("POSIX 下用 argv 数组直接启动包运行器，不经过 shell", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(VALID, platform);
    assert.equal(spec.command, "npx");
    assert.deepEqual(spec.args, ["--yes", "firebase-tools@15.39.0", "mcp", "--mode", "stdio"]);
    assert.equal(spec.windowsVerbatimArguments, false);
    assert.equal(Object.hasOwn(spec, "shell"), false);
  }
});

test("填了项目目录和功能名就带对应参数", () => {
  assert.deepEqual(buildArgs(readConfig(WITH_DIR)), [
    "--yes",
    "firebase-tools@15.39.0",
    "mcp",
    "--mode",
    "stdio",
    "--dir",
    "/srv/apps/shop",
    "--only",
    "core,firestore",
  ]);
});

test("项目目录必须是绝对路径，功能名只接受小写字母数字和逗号", () => {
  assert.throws(() => readConfig({ "HOB_FIREBASE_PROJECT_DIR": "apps/shop" }), /绝对路径/);
  // 路径里的 $(id) 只是一个字面量：POSIX 下是 argv 数组，不过 shell，不会被展开。
  assert.deepEqual(buildSpawnSpec({ "HOB_FIREBASE_PROJECT_DIR": "/srv/$(id)" }, "linux").args.slice(-2), ["--dir", "/srv/$(id)"]);
  assert.throws(() => readConfig({ "HOB_FIREBASE_ONLY": "core; rm -rf /" }), /ONLY/);
  assert.equal(readConfig({ "HOB_FIREBASE_ONLY": "core,database" }).only, "core,database");
});

test("服务账号文件必须存在，并映射成 GOOGLE_APPLICATION_CREDENTIALS", () => {
  const dir = mkdtempSync(join(tmpdir(), "firebase-sa-"));
  const key = join(dir, "key.json");
  writeFileSync(key, "{}");
  assert.throws(() => readConfig({ "HOB_FIREBASE_SERVICE_ACCOUNT_FILE": join(dir, "missing.json") }), /找不到服务账号密钥文件/);
  assert.deepEqual(businessEnv(readConfig({ "HOB_FIREBASE_SERVICE_ACCOUNT_FILE": key })), {
    GOOGLE_APPLICATION_CREDENTIALS: key,
    NO_UPDATE_NOTIFIER: "1",
  });
});

test("敏感配置和文件路径不进入命令行", () => {
  const joined = buildSpawnSpec(WITH_DIR, "linux").args.join(" ");
  for (const secret of ["key.json", "host-key.json"]) assert.ok(!joined.includes(secret), "密钥文件路径不该出现在 argv 里");
});

test("Windows 下由 cmd.exe 启动并逐参数加引号", () => {
  const spec = buildSpawnSpec(WITH_DIR, "win32");
  assert.match(spec.command, /cmd\.exe$/i);
  assert.deepEqual(spec.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.match(spec.args[4], /^"/);
  assert.ok(spec.args[4].includes("npx.cmd"));
  assert.ok(spec.args[4].includes("--only"));
  assert.equal(spec.windowsVerbatimArguments, true);
});

test("宿主环境只按白名单放行，同名变量和无关凭据都进不去", () => {
  const child = buildChildEnv(readConfig(WITH_DIR), HOST);
  assert.equal(child.PATH, HOST.PATH);
  assert.equal(child.HOME, HOST.HOME);
  assert.equal(child.HTTPS_PROXY, HOST.HTTPS_PROXY);
  assert.equal(child.NO_UPDATE_NOTIFIER, "1");
  // 宿主自己的 GOOGLE_APPLICATION_CREDENTIALS 不在白名单里，不会顺手带过去。
  assert.equal(Object.hasOwn(child, "GOOGLE_APPLICATION_CREDENTIALS"), false);
  for (const leaked of ["AWS_SECRET_ACCESS_KEY", "FIREBASE_TOKEN", "HOB_SOMETHING_ELSE", "HOB_FIREBASE_PROJECT_DIR", "HOB_FIREBASE_ONLY"]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("npm 侧禁用安装脚本", () => {
  assert.equal(buildChildEnv(readConfig(VALID), HOST).npm_config_ignore_scripts, "true");
});

test("Node 版本低于 20 时明确报错", () => {
  assert.doesNotThrow(() => assertNodeVersion(MIN_NODE, "20.0.0"));
  assert.throws(() => assertNodeVersion(MIN_NODE, "18.20.4"), /需要 Node\.js 20\.0\.0/);
});

test("配置不合法时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME, HOB_FIREBASE_ONLY: "core;id" });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /ONLY/);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fakePath = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  aws: process.env.AWS_SECRET_ACCESS_KEY || null,
  home: process.env.HOME,
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(7));
`);
  const result = await runLauncher({ ...WITH_DIR, PATH: fakePath, HOME: HOST.HOME, AWS_SECRET_ACCESS_KEY: "host-aws" });
  assert.equal(result.code, 7, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv, ["--yes", "firebase-tools@15.39.0", "mcp", "--mode", "stdio", "--dir", "/srv/apps/shop", "--only", "core,firestore"]);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.aws, null);
  assert.equal(payload.home, HOST.HOME, "firebase login 的登录态在 HOME 下，必须传下去");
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
  assert.throws(() => readConfig({ "HOB_FIREBASE_ONLY": "core\nrm" }), /换行/);
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把 mcp.json 的 env 模板换成测试值后
// 交给 buildSpawnSpec。键名对不上时 readConfig 会抛 ConfigError，真实启动就必然失败，
// 这条断言保证 mcp.json 的键名和 launcher.mjs 读的键名始终一致，且每个配置都真的进了子进程。
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// mcp.json 里引用的每个 userConfig 项各给一个测试值。
const SAMPLE = {
  PROJECT_DIR: "/srv/apps/blog",
  ONLY: "core,firestore,auth",
  SERVICE_ACCOUNT_FILE: "",
};

test("真实 mcp.json 接线：键名与 launcher.mjs 一致，配置全部映射进 argv", () => {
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
    assert.ok(name.startsWith("HOB_FIREBASE_"), name + " 应该以 HOB_FIREBASE_ 开头");
    env[name] = SAMPLE[key];
  }
  // 三个配置都必须接进 mcp.json，否则装了也传不到上游。
  for (const key of Object.keys(plugin.userConfig ?? {})) {
    assert.ok(Object.values(server.env ?? {}).includes("${user_config." + key + "}"), "配置 " + key + " 没有接进 mcp.json 的 env");
  }

  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.command, "npx");
  assert.deepEqual(spec.args, [
    "--yes",
    "firebase-tools@15.39.0",
    "mcp",
    "--mode",
    "stdio",
    "--dir",
    "/srv/apps/blog",
    "--only",
    "core,firestore,auth",
  ]);
  assert.equal(spec.env.NO_UPDATE_NOTIFIER, "1");
  assert.equal(spec.env.npm_config_ignore_scripts, "true");
  // 每个非空配置的测试值都要真的出现在 argv 里，证明整条映射链路没丢东西。
  for (const value of Object.values(SAMPLE).filter(Boolean)) {
    assert.ok(spec.args.includes(value), "配置值 " + value + " 没有进入 argv");
  }
});

test("真实 mcp.json 接线：全部留空时也不抛 ConfigError", () => {
  const plugin = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(ROOT, "mcp.json"), "utf8"));
  const server = mcp.mcpServers[plugin.name];
  const env = Object.fromEntries(Object.keys(server.env ?? {}).map((name) => [name, ""]));
  const spec = buildSpawnSpec(env, "linux");
  assert.deepEqual(spec.args, ["--yes", "firebase-tools@15.39.0", "mcp", "--mode", "stdio"]);
});
