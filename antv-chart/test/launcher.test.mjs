// antv-chart 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离和失败路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildChildEnv, buildSpawnSpec, readConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));

// 用户正常填写的配置，相当于 mcp.json 展开后的 HOB_* 环境变量。
const VALID = {
    "HOB_ANTV_CHART_VIS_REQUEST_SERVER": "https://vis.example.com/api",
    "HOB_ANTV_CHART_DISABLED_TOOLS": "generate_line_chart,generate_bar_chart"
};

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
    "HOB_ANTV_CHART_VIS_REQUEST_SERVER": "https://vis.example.com/api",
    "HOB_ANTV_CHART_DISABLED_TOOLS": "generate_line_chart,generate_bar_chart",
    "PATH": "/usr/local/bin:/usr/bin:/bin",
    "HOME": "/home/probe",
    "LANG": "zh_CN.UTF-8",
    "HTTPS_PROXY": "http://127.0.0.1:7890",
    "VIS_REQUEST_SERVER": "host-poison",
    "DISABLED_TOOLS": "host-poison",
    "AWS_SECRET_ACCESS_KEY": "host-aws",
    "GITHUB_TOKEN": "host-gh",
    "HOB_SOMETHING_ELSE": "host-internal"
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

async function fakeRunner(source) {
  const dir = await mkdtemp(join(tmpdir(), "antv-chart-launcher-"));
  const file = join(dir, "fake-runner.mjs");
  await writeFile(file, source, "utf8");
  return file;
}

test("POSIX 下用 argv 数组直接启动包运行器，不经过 shell", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(VALID, platform);
    assert.equal(spec.command, "npx");
    assert.deepEqual(spec.args, ["--yes","@antv/mcp-server-chart@0.9.10"]);
    assert.equal(spec.windowsVerbatimArguments, false);
    assert.equal(Object.hasOwn(spec, "shell"), false);
  }
});

test("敏感配置不进入命令行", () => {
  const joined = buildSpawnSpec(VALID, "linux").args.join(" ");
  for (const secret of []) assert.ok(!joined.includes(secret), "密钥不该出现在 argv 里");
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
  assert.equal(child["VIS_REQUEST_SERVER"], "https://vis.example.com/api");
  assert.equal(child["DISABLED_TOOLS"], "generate_line_chart,generate_bar_chart");
  for (const leaked of ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "HOB_SOMETHING_ELSE", ...["HOB_ANTV_CHART_VIS_REQUEST_SERVER","HOB_ANTV_CHART_DISABLED_TOOLS","HOB_ANTV_CHART_APP_ID","HOB_ANTV_CHART_TOKEN"]]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("npm 侧禁用安装脚本", () => {
  assert.equal(buildChildEnv(readConfig(VALID), HOST).npm_config_ignore_scripts, "true");
});

test("可选配置留空时照常启动，不报缺少配置", () => {
  const spec = buildSpawnSpec({}, "linux");
  assert.deepEqual(spec.args, ["--yes","@antv/mcp-server-chart@0.9.10"]);
  assert.equal(Object.hasOwn(spec.env, "VIS_REQUEST_SERVER"), false);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fake = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  aws: process.env.AWS_SECRET_ACCESS_KEY || null,
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(7));
`);
  const result = await runLauncher({ ...VALID, PATH: HOST.PATH, HOME: HOST.HOME, HOB_TEST_BIN: fake, AWS_SECRET_ACCESS_KEY: "host-aws" });
  assert.equal(result.code, 7, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv, ["--yes","@antv/mcp-server-chart@0.9.10"]);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.aws, null);
});

test("SIGTERM 转发给子进程，退出码透传", async () => {
  // 先装信号处理再报告 READY，避免测试在两者之间发信号把子进程直接按默认行为杀掉。
  const fake = await fakeRunner(`process.on("SIGTERM", () => {
  process.stderr.write("CHILD_GOT_SIGTERM\\n");
  process.exit(3);
});
process.stdin.resume();
setInterval(() => {}, 1000);
process.stderr.write("READY\\n");
`);
  const child = spawn(process.execPath, [LAUNCHER], {
    env: { ...VALID, PATH: HOST.PATH, HOME: HOST.HOME, HOB_TEST_BIN: fake },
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

test("VIS_REQUEST_SERVER 只接受 http(s)，DISABLED_TOOLS 只接受工具名", () => {
  assert.throws(() => readConfig({ HOB_ANTV_CHART_VIS_REQUEST_SERVER: "ftp://vis.example.com" }), /http/);
  assert.throws(() => readConfig({ HOB_ANTV_CHART_VIS_REQUEST_SERVER: "不是网址" }), /有效的网址/);
  assert.throws(() => readConfig({ HOB_ANTV_CHART_DISABLED_TOOLS: "a; rm -rf /" }), /DISABLED_TOOLS/);
  assert.equal(readConfig({}).visRequestServer, "");
});

test("不填可选配置时不往子进程环境里塞空变量", () => {
  const child = buildChildEnv(readConfig({}), { PATH: "/usr/bin" });
  assert.equal(Object.hasOwn(child, "VIS_REQUEST_SERVER"), false);
  assert.equal(Object.hasOwn(child, "DISABLED_TOOLS"), false);
});
