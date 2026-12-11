// qweather 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离和失败路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PRIVATE_KEY_FILENAME, buildChildEnv, buildSpawnSpec, readConfig, writePrivateKey } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));
const EPHEMERAL_ED25519_PEM = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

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

test("JWT 三项必须齐全，齐全时优先用 JWT（兼容宿主机绝对路径）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qweather-host-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyFile = join(dir, "ed25519.pem");
  writeFileSync(keyFile, EPHEMERAL_ED25519_PEM, { mode: 0o600 });

  assert.throws(() => readConfig({ HOB_QWEATHER_PROJECT_ID: "p", HOB_QWEATHER_KEY_ID: "k" }), /三项一起填/);
  assert.throws(() => readConfig({
    HOB_QWEATHER_PROJECT_ID: "P123",
    HOB_QWEATHER_KEY_ID: "K123",
    HOB_QWEATHER_PRIVATE_KEY_PATH: "relative/ed25519.pem",
  }), /绝对路径/);
  assert.throws(() => readConfig({
    HOB_QWEATHER_PROJECT_ID: "P123",
    HOB_QWEATHER_KEY_ID: "K123",
    HOB_QWEATHER_PRIVATE_KEY_PATH: join(dir, "missing.pem"),
  }), /找不到/);

  const jwt = readConfig({
    HOB_QWEATHER_API_KEY: "placeholder-ignored-in-jwt-mode",
    HOB_QWEATHER_PROJECT_ID: "P123",
    HOB_QWEATHER_KEY_ID: "K123",
    HOB_QWEATHER_PRIVATE_KEY_PATH: keyFile,
  });
  const env = buildChildEnv(jwt, { PATH: HOST.PATH });
  assert.equal(env.QWEATHER_PROJECT_ID, "P123");
  assert.equal(env.QWEATHER_KEY_ID, "K123");
  assert.equal(env.QWEATHER_PRIVATE_KEY_PATH, keyFile);
  assert.equal(Object.hasOwn(env, "QWEATHER_API_KEY"), false, "JWT 模式下不该再带 API Key");
});

test("上传多行 Ed25519 PEM 正文：0700 目录 + 0600 落盘、路径进环境变量、正文不进 argv", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "qweather-pem-upload-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataRoot = join(parent, "plugin-data");
  const pemCrlf = EPHEMERAL_ED25519_PEM.replace(/\n/g, "\r\n");

  const spec = buildSpawnSpec({
    HOB_QWEATHER_DATA: dataRoot,
    HOB_QWEATHER_PROJECT_ID: "P999",
    HOB_QWEATHER_KEY_ID: "K999",
    HOB_QWEATHER_PRIVATE_KEY_PATH: pemCrlf,
    HOB_QWEATHER_DEVELOPER_ID: "DEV9",
    PATH: HOST.PATH,
    AWS_SECRET_ACCESS_KEY: "host-aws",
  }, "linux");

  const expectedFile = join(dataRoot, PRIVATE_KEY_FILENAME);
  assert.equal(spec.env.QWEATHER_PROJECT_ID, "P999");
  assert.equal(spec.env.QWEATHER_KEY_ID, "K999");
  assert.equal(spec.env.QWEATHER_DEVELOPER_ID, "DEV9");
  assert.equal(spec.env.QWEATHER_PRIVATE_KEY_PATH, expectedFile);
  assert.equal(Object.hasOwn(spec.env, "QWEATHER_API_KEY"), false);
  assert.equal(Object.hasOwn(spec.env, "AWS_SECRET_ACCESS_KEY"), false);
  for (const key of Object.keys(spec.env)) assert.ok(!key.startsWith("HOB_"), key + " 不应泄露给子进程");

  assert.equal(statSync(dataRoot).mode & 0o777, 0o700, "数据目录应为 0700");
  assert.equal(statSync(expectedFile).mode & 0o777, 0o600, "私钥文件应为 0600");
  assert.equal(readFileSync(expectedFile, "utf8"), EPHEMERAL_ED25519_PEM.trim() + "\n");

  const joinedArgs = spec.args.join(" ");
  const pemBodyLine = EPHEMERAL_ED25519_PEM.trim().split("\n")[1];
  assert.ok(!joinedArgs.includes(pemBodyLine), "私钥正文绝不能进入 argv");
  assert.ok(!Object.values(spec.env).some((v) => String(v).includes(pemBodyLine)), "私钥正文绝不能进入子进程 env");
});

test("上传无效 PEM、空字符或缺少数据目录时拒绝，且报错不回显私钥内容", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qweather-bad-pem-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sentinel = "SUPERSECRETBYTES1234567890";
  const publicPem = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();

  for (const bad of [
    "line1\n" + sentinel,
    "-----BEGIN " + "PRIVATE KEY-----\nnot*valid*base64!\n-----END " + "PRIVATE KEY-----",
    "-----BEGIN " + "PRIVATE KEY-----\n" + sentinel,
    publicPem,
    EPHEMERAL_ED25519_PEM + "\0" + sentinel,
  ]) {
    assert.throws(
      () => readConfig({
        HOB_QWEATHER_DATA: dir,
        HOB_QWEATHER_PROJECT_ID: "P1",
        HOB_QWEATHER_KEY_ID: "K1",
        HOB_QWEATHER_PRIVATE_KEY_PATH: bad,
      }),
      (err) => {
        assert.equal(err.name, "ConfigError");
        assert.ok(!err.message.includes(sentinel), "报错绝不能回显私钥原文：" + err.message);
        return true;
      },
    );
  }

  assert.throws(
    () => readConfig({
      HOB_QWEATHER_PROJECT_ID: "P1",
      HOB_QWEATHER_KEY_ID: "K1",
      HOB_QWEATHER_PRIVATE_KEY_PATH: EPHEMERAL_ED25519_PEM,
    }),
    /HOB_QWEATHER_DATA/,
  );
});

test("写入私钥前拒绝符号链接（数据目录与目标文件）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qweather-symlink-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const realDir = join(dir, "real");
  const linkDir = join(dir, "link-dir");
  const victim = join(dir, "victim.txt");
  writeFileSync(victim, "untouched");
  symlinkSync(realDir, linkDir);

  assert.throws(() => writePrivateKey(linkDir, EPHEMERAL_ED25519_PEM), /符号链接/);

  const dataRoot = join(dir, "data");
  writePrivateKey(dataRoot, EPHEMERAL_ED25519_PEM);
  rmSync(join(dataRoot, PRIVATE_KEY_FILENAME));
  symlinkSync(victim, join(dataRoot, PRIVATE_KEY_FILENAME));

  assert.throws(() => writePrivateKey(dataRoot, EPHEMERAL_ED25519_PEM), /符号链接/);
  assert.equal(readFileSync(victim, "utf8"), "untouched");
});

test("API_BASE 只接受 http(s) 网址", () => {
  assert.throws(() => readConfig({ HOB_QWEATHER_API_KEY: "k", HOB_QWEATHER_API_BASE: "ftp://example.com" }), /API_BASE/);
  assert.equal(readConfig({ HOB_QWEATHER_API_KEY: "k", HOB_QWEATHER_API_BASE: "https://abc.re.qweatherapi.com/" }).apiBase, "https://abc.re.qweatherapi.com");
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把 mcp.json 的 env 模板换成测试值后
// 交给 buildSpawnSpec。mcp.json 的键名和 launcher.mjs 读的键名一旦对不上，这条断言就会失败。
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function wireRealManifest(sample, dataDir) {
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
    else if (key === "hob.plugin_data") value = dataDir;
    else {
      const userConfig = /^user_config\.([A-Za-z0-9_]+)$/.exec(key);
      assert.ok(userConfig, name + " 里的模板值不认识：" + template);
      const configKey = userConfig[1];
      assert.ok(Object.hasOwn(plugin.userConfig ?? {}, configKey), "mcp.json 引用了 userConfig 里没有的 " + configKey);
      assert.ok(Object.hasOwn(sample, configKey), "接线测试缺 " + configKey + " 的样例值");
      value = String(sample[configKey]);
    }
    assert.ok(name.startsWith("HOB_"), name + " 应该以 HOB_ 开头");
    env[name] = value;
  }
  for (const [key, config] of Object.entries(plugin.userConfig ?? {})) {
    if (config.required) {
      assert.ok(Object.values(server.env ?? {}).includes("${user_config." + key + "}"), "必填配置 " + key + " 没有接进 mcp.json 的 env");
    }
  }
  return { plugin, server, env };
}

test("真实 mcp.json 接线（API Key 模式）：键名、sensitive 标记与子进程环境映射一致", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "qweather-wiring-api-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const sample = {
    API_KEY: "qw-test-key",
    API_BASE: "https://devapi.qweather.com",
    PROJECT_ID: "",
    KEY_ID: "",
    PRIVATE_KEY_PATH: "",
    DEVELOPER_ID: "",
  };
  const { plugin, env } = wireRealManifest(sample, dataDir);
  assert.equal(plugin.userConfig.API_KEY.sensitive, true, "API_KEY 必须声明 sensitive: true");
  assert.equal(plugin.userConfig.PRIVATE_KEY_PATH.sensitive, true, "PRIVATE_KEY_PATH 必须声明 sensitive: true");
  assert.equal(env.HOB_QWEATHER_DATA, dataDir, "mcp.json 必须注入 HOB_QWEATHER_DATA");

  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.command, "npx");
  assert.deepEqual(spec.args, ARGV);
  assert.equal(spec.env.QWEATHER_API_KEY, "qw-test-key");
  assert.equal(spec.env.QWEATHER_API_BASE, "https://devapi.qweather.com");
  for (const key of Object.keys(spec.env)) assert.ok(!key.startsWith("HOB_"));
});

test("真实 mcp.json 接线（JWT 上传 PEM 正文）：自动 0600 落盘并传入 QWEATHER_PRIVATE_KEY_PATH", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "qweather-wiring-jwt-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const sample = {
    API_KEY: "",
    API_BASE: "https://abc.re.qweatherapi.com",
    PROJECT_ID: "PRJ01",
    KEY_ID: "KID01",
    PRIVATE_KEY_PATH: EPHEMERAL_ED25519_PEM,
    DEVELOPER_ID: "DEV01",
  };
  const { env } = wireRealManifest(sample, dataDir);
  const spec = buildSpawnSpec(env, "linux");
  const expectedPath = join(dataDir, PRIVATE_KEY_FILENAME);
  assert.equal(spec.env.QWEATHER_PROJECT_ID, "PRJ01");
  assert.equal(spec.env.QWEATHER_KEY_ID, "KID01");
  assert.equal(spec.env.QWEATHER_DEVELOPER_ID, "DEV01");
  assert.equal(spec.env.QWEATHER_API_BASE, "https://abc.re.qweatherapi.com");
  assert.equal(spec.env.QWEATHER_PRIVATE_KEY_PATH, expectedPath);
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);
  assert.equal(statSync(expectedPath).mode & 0o777, 0o600);
  assert.equal(readFileSync(expectedPath, "utf8"), EPHEMERAL_ED25519_PEM.trim() + "\n");
});
