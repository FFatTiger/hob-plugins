// aws 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离、失败路径和真实 mcp.json 接线。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_ENDPOINT, buildChildEnv, buildSpawnSpec, dataRootFromEnv, readConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DATA = "/tmp/hob-aws-data";
const SECRET = "placeholder-aws-secret-0001";

const VALID = {
  HOB_AWS_DATA: DATA,
  HOB_AWS_REGION: "us-west-2",
  HOB_AWS_PROFILE: "readonly",
  HOB_AWS_ACCESS_KEY_ID: "HOBPROBEACCESSKEY01",
  HOB_AWS_SECRET_ACCESS_KEY: SECRET,
  HOB_AWS_READ_ONLY: "true",
};

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
  ...VALID,
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/probe",
  AWS_ACCESS_KEY_ID: "AKIAHOSTPOISON",
  AWS_SECRET_ACCESS_KEY: "host-poison",
  AWS_SESSION_TOKEN: "host-poison",
  AWS_REGION: "eu-west-1",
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
  const dir = await mkdtemp(join(tmpdir(), "aws-launcher-"));
  const file = join(dir, "uvx");
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("readConfig 默认只读、默认端点，凭据成对校验", () => {
  const config = readConfig({});
  assert.equal(config.endpoint, DEFAULT_ENDPOINT);
  assert.equal(config.readOnly, true);
  assert.equal(buildSpawnSpec({ HOB_AWS_DATA: DATA }, "linux").args.includes("--read-only"), true);
  assert.equal(readConfig({ HOB_AWS_READ_ONLY: "false" }).readOnly, false);
  assert.throws(() => readConfig({ HOB_AWS_ACCESS_KEY_ID: "AKIAX" }), /要么都填/);
  assert.throws(() => readConfig({ HOB_AWS_SECRET_ACCESS_KEY: "x" }), /要么都填/);
  assert.throws(() => readConfig({ HOB_AWS_SESSION_TOKEN: "t" }), /只跟临时密钥一起用/);
  assert.throws(() => readConfig({ HOB_AWS_ENDPOINT: "http://insecure/mcp" }), /https:\/\//);
  assert.throws(() => readConfig({ HOB_AWS_REGION: "us east 1" }), /要形如 us-east-1/);
  assert.throws(() => readConfig({ HOB_AWS_PROFILE: "my profile" }), /AWS_PROFILE/);
  assert.throws(() => readConfig({ HOB_AWS_SECRET_ACCESS_KEY: "a\nb", HOB_AWS_ACCESS_KEY_ID: "AKIA" }), /换行或空字符/);
});

test("POSIX 下用 uvx 的 argv 数组启动：端点可以上命令行，凭据一律不上", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(VALID, platform);
    assert.equal(spec.command, "uvx");
    assert.deepEqual(spec.args, [
      "--python",
      "3.12",
      "--from",
      "mcp-proxy-for-aws==2.0.1",
      "mcp-proxy-for-aws",
      DEFAULT_ENDPOINT,
      "--read-only",
    ]);
    assert.equal(spec.cwd, DATA);
    assert.equal(Object.hasOwn(spec, "shell"), false);
  }
});

test("凭据绝不进命令行", () => {
  const joined = buildSpawnSpec(VALID, "linux").args.join(" ");
  for (const secret of [SECRET, "HOBPROBEACCESSKEY01", "readonly", "us-west-2"]) {
    assert.ok(!joined.includes(secret), "不该出现在 argv 里：" + secret);
  }
});

test("Windows 下由 cmd.exe 启动并逐参数加引号", () => {
  const spec = buildSpawnSpec(VALID, "win32");
  assert.match(spec.command, /cmd\.exe$/i);
  assert.deepEqual(spec.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.ok(spec.args[4].includes("uvx.exe"));
  assert.equal(spec.windowsVerbatimArguments, true);
});

test("宿主环境只按白名单放行：同名 AWS 变量被覆盖成插件配置，无关凭据和 HOB_* 都进不去", () => {
  const child = buildChildEnv(readConfig(VALID), HOST, DATA);
  assert.equal(child.AWS_REGION, "us-west-2");
  assert.equal(child.AWS_PROFILE, "readonly");
  assert.equal(child.AWS_ACCESS_KEY_ID, "HOBPROBEACCESSKEY01");
  assert.equal(child.AWS_SECRET_ACCESS_KEY, SECRET);
  assert.equal(child.AWS_EC2_METADATA_DISABLED, "true");
  assert.equal(Object.hasOwn(child, "AWS_SESSION_TOKEN"), false);
  for (const leaked of ["OPENAI_API_KEY", "HOB_OTHER_PLUGIN", ...Object.keys(VALID)]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("不填密钥时只留 profile 和区域，凭据交给本机 ~/.aws", () => {
  const child = buildChildEnv(readConfig({ HOB_AWS_PROFILE: "readonly" }), {}, DATA);
  assert.equal(child.AWS_PROFILE, "readonly");
  assert.equal(Object.hasOwn(child, "AWS_ACCESS_KEY_ID"), false);
  assert.equal(Object.hasOwn(child, "AWS_SECRET_ACCESS_KEY"), false);
});

test("uv 缓存和 Python 钉在插件数据目录", () => {
  const spec = buildSpawnSpec(VALID, "linux");
  assert.equal(spec.env.UV_CACHE_DIR, join(DATA, ".uv-cache"));
  assert.equal(spec.env.UV_PYTHON_INSTALL_DIR, join(DATA, ".uv-python"));
});

test("缺少数据目录时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /\[aws\]/);
  assert.match(result.stderr, /缺少插件数据目录/);
  assert.equal(dataRootFromEnv({ HOB_AWS_DATA: DATA }), DATA);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fakePath = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  ak: process.env.AWS_ACCESS_KEY_ID || null,
  region: process.env.AWS_REGION || null,
  cwd: process.cwd(),
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(11));
`);
  const result = await runLauncher({ ...VALID, PATH: fakePath, HOME: HOST.HOME });
  assert.equal(result.code, 11, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv.slice(0, 4), ["--python", "3.12", "--from", "mcp-proxy-for-aws==2.0.1"]);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.ak, "HOBPROBEACCESSKEY01");
  assert.equal(payload.region, "us-west-2");
  assert.equal(payload.cwd, DATA);
});

test("SIGTERM 转发给子进程，退出码透传", async () => {
  const fakePath = await fakeRunner(`process.on("SIGTERM", () => {
  process.stderr.write("CHILD_GOT_SIGTERM\\n");
  process.exit(7);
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
  assert.equal(result.code, 7);
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把模板换成测试值后交给 buildSpawnSpec。
const SAMPLE = {
  ENDPOINT: DEFAULT_ENDPOINT,
  REGION: "us-east-1",
  PROFILE: "",
  ACCESS_KEY_ID: "HOBNLACCESSKEY000001",
  SECRET_ACCESS_KEY: "placeholder_aws_secret",
  SESSION_TOKEN: "",
  READ_ONLY: "true",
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
  assert.equal(env.HOB_AWS_DATA, DATA, "mcp.json 没有把插件数据目录接进来");

  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.command, "uvx");
  assert.ok(spec.args.includes(SAMPLE.ENDPOINT), "端点没传到 argv：" + spec.args.join(" "));
  assert.ok(spec.args.includes("--read-only"));
  assert.equal(spec.env.AWS_REGION, SAMPLE.REGION);
  assert.equal(spec.env.AWS_ACCESS_KEY_ID, SAMPLE.ACCESS_KEY_ID);
  assert.equal(spec.env.AWS_SECRET_ACCESS_KEY, SAMPLE.SECRET_ACCESS_KEY);
  assert.equal(Object.hasOwn(spec.env, "AWS_PROFILE"), false);
  assert.equal(Object.hasOwn(spec.env, "AWS_SESSION_TOKEN"), false);
  assert.equal(spec.cwd, DATA);
});
