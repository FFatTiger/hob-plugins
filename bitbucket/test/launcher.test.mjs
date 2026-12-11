// bitbucket 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离和失败路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildChildEnv, businessEnv, buildSpawnSpec, readConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));

// 推荐方式：Atlassian 邮箱 + scoped API token。
const API_TOKEN_MODE = {
  "HOB_BITBUCKET_EMAIL": "dev@example.com",
  "HOB_BITBUCKET_API_TOKEN": "s3cr3t-value",
  "HOB_BITBUCKET_USERNAME": "",
  "HOB_BITBUCKET_APP_PASSWORD": "",
};

// 另一种方式：Bitbucket 用户名 + App password。
const APP_PASSWORD_MODE = {
  "HOB_BITBUCKET_EMAIL": "",
  "HOB_BITBUCKET_API_TOKEN": "",
  "HOB_BITBUCKET_USERNAME": "hob-probe",
  "HOB_BITBUCKET_APP_PASSWORD": "app-pw-value",
};

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
  ...API_TOKEN_MODE,
  "PATH": "/usr/local/bin:/usr/bin:/bin",
  "HOME": "/home/probe",
  "LANG": "zh_CN.UTF-8",
  "HTTPS_PROXY": "http://127.0.0.1:7890",
  "ATLASSIAN_USER_EMAIL": "host-poison",
  "ATLASSIAN_API_TOKEN": "host-poison",
  "ATLASSIAN_BITBUCKET_USERNAME": "host-poison",
  "ATLASSIAN_BITBUCKET_APP_PASSWORD": "host-poison",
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

// 假的包运行器：在临时目录里写一个可执行的 npx，只把它拼在 PATH 最前面。
// 生产代码照常按 PATH 找包运行器，没有任何能替换可执行文件的环境变量后门。
async function fakeRunner(body) {
  const dir = await mkdtemp(join(tmpdir(), "bitbucket-launcher-"));
  const file = join(dir, "npx");
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("POSIX 下用 argv 数组直接启动包运行器，不经过 shell", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(API_TOKEN_MODE, platform);
    assert.equal(spec.command, "npx");
    assert.deepEqual(spec.args, ["--yes", "@aashari/mcp-server-atlassian-bitbucket@3.1.0"]);
    assert.equal(spec.windowsVerbatimArguments, false);
    assert.equal(Object.hasOwn(spec, "shell"), false);
  }
});

test("两种登录方式各自映射成上游读的环境变量", () => {
  assert.deepEqual(businessEnv(readConfig(API_TOKEN_MODE)), {
    ATLASSIAN_USER_EMAIL: "dev@example.com",
    ATLASSIAN_API_TOKEN: "s3cr3t-value",
  });
  assert.deepEqual(businessEnv(readConfig(APP_PASSWORD_MODE)), {
    ATLASSIAN_BITBUCKET_USERNAME: "hob-probe",
    ATLASSIAN_BITBUCKET_APP_PASSWORD: "app-pw-value",
  });
});

test("两种登录方式混填、填一半、全不填都明确报错", () => {
  assert.throws(
    () => readConfig({ ...API_TOKEN_MODE, "HOB_BITBUCKET_USERNAME": "someone" }),
    /只能填一种/,
  );
  assert.throws(() => readConfig({ "HOB_BITBUCKET_EMAIL": "dev@example.com" }), /两项都要填/);
  assert.throws(() => readConfig({ "HOB_BITBUCKET_USERNAME": "hob-probe" }), /两项都要填/);
  assert.throws(() => readConfig({}), /缺少登录配置/);
  assert.throws(() => readConfig({ ...API_TOKEN_MODE, "HOB_BITBUCKET_EMAIL": "not-an-email" }), /EMAIL/);
});

test("敏感配置不进入命令行", () => {
  for (const env of [API_TOKEN_MODE, APP_PASSWORD_MODE]) {
    const joined = buildSpawnSpec(env, "linux").args.join(" ");
    for (const secret of ["s3cr3t-value", "app-pw-value", "dev@example.com", "hob-probe"]) {
      assert.ok(!joined.includes(secret), "凭据不该出现在 argv 里");
    }
  }
});

test("Windows 下由 cmd.exe 启动并逐参数加引号", () => {
  const spec = buildSpawnSpec(API_TOKEN_MODE, "win32");
  assert.match(spec.command, /cmd\.exe$/i);
  assert.deepEqual(spec.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.match(spec.args[4], /^"/);
  assert.ok(spec.args[4].includes("npx.cmd"));
  assert.equal(spec.windowsVerbatimArguments, true);
});

test("宿主环境只按白名单放行，同名变量和无关凭据都进不去", () => {
  const child = buildChildEnv(readConfig(API_TOKEN_MODE), HOST);
  assert.equal(child.PATH, HOST.PATH);
  assert.equal(child.HOME, HOST.HOME);
  assert.equal(child.HTTPS_PROXY, HOST.HTTPS_PROXY);
  assert.equal(child.ATLASSIAN_USER_EMAIL, "dev@example.com");
  assert.equal(child.ATLASSIAN_API_TOKEN, "s3cr3t-value");
  for (const leaked of ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "HOB_SOMETHING_ELSE", "HOB_BITBUCKET_EMAIL", "HOB_BITBUCKET_API_TOKEN", "ATLASSIAN_BITBUCKET_USERNAME"]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("另一种登录方式不会漏出没填的那组变量", () => {
  const child = buildChildEnv(readConfig(APP_PASSWORD_MODE), { PATH: "/usr/bin" });
  assert.equal(child.ATLASSIAN_BITBUCKET_USERNAME, "hob-probe");
  assert.equal(child.ATLASSIAN_BITBUCKET_APP_PASSWORD, "app-pw-value");
  assert.equal(Object.hasOwn(child, "ATLASSIAN_USER_EMAIL"), false);
  assert.equal(Object.hasOwn(child, "ATLASSIAN_API_TOKEN"), false);
});

test("npm 侧禁用安装脚本", () => {
  assert.equal(buildChildEnv(readConfig(API_TOKEN_MODE), HOST).npm_config_ignore_scripts, "true");
});

test("缺少登录配置时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /缺少登录配置/);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fakePath = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  aws: process.env.AWS_SECRET_ACCESS_KEY || null,
  token: process.env.ATLASSIAN_API_TOKEN || null,
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(7));
`);
  const result = await runLauncher({ ...API_TOKEN_MODE, PATH: fakePath, HOME: HOST.HOME, AWS_SECRET_ACCESS_KEY: "host-aws" });
  assert.equal(result.code, 7, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv, ["--yes", "@aashari/mcp-server-atlassian-bitbucket@3.1.0"]);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.aws, null);
  assert.equal(payload.token, "s3cr3t-value");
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
    env: { ...API_TOKEN_MODE, PATH: fakePath, HOME: HOST.HOME },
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
  assert.throws(() => readConfig({ "HOB_BITBUCKET_EMAIL": "a\nb", "HOB_BITBUCKET_API_TOKEN": "x" }), /换行/);
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把 mcp.json 的 env 模板换成测试值后
// 交给 buildSpawnSpec。键名对不上时 readConfig 会抛 ConfigError，真实启动就必然失败，
// 这条断言保证 mcp.json 的键名和 launcher.mjs 读的键名始终一致，且每个配置都真的进了子进程环境。
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// mcp.json 里引用的每个 userConfig 项各给一个测试值（先用 API token 方式）。
const SAMPLE = {
  EMAIL: "dev@example.com",
  API_TOKEN: "sec_bitbucket_test",
  USERNAME: "",
  APP_PASSWORD: "",
};

const EXPECTED = {
  ATLASSIAN_USER_EMAIL: "dev@example.com",
  ATLASSIAN_API_TOKEN: "sec_bitbucket_test",
  npm_config_ignore_scripts: "true",
};

function readServer() {
  const plugin = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(ROOT, "mcp.json"), "utf8"));
  const server = mcp.mcpServers[plugin.name];
  assert.ok(server, "mcp.json 里没有 " + plugin.name + " 这个服务");
  return { plugin, server };
}

test("真实 mcp.json 接线：键名与 launcher.mjs 一致，配置全部映射进子进程环境", () => {
  const { plugin, server } = readServer();
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${hob.plugin_root}/launcher.mjs"]);

  const env = {};
  for (const [name, template] of Object.entries(server.env ?? {})) {
    const match = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(template);
    assert.ok(match, name + " 的值应该是 ${user_config.KEY} 形式，实际是 " + template);
    const key = match[1];
    assert.ok(Object.hasOwn(plugin.userConfig ?? {}, key), "mcp.json 引用了 userConfig 里没有的 " + key);
    assert.ok(Object.hasOwn(SAMPLE, key), "接线测试缺 " + key + " 的样例值");
    assert.ok(name.startsWith("HOB_BITBUCKET_"), name + " 应该以 HOB_BITBUCKET_ 开头");
    env[name] = SAMPLE[key];
  }
  // 四个登录配置都必须接进 mcp.json，否则装好也启动不了。
  for (const key of Object.keys(plugin.userConfig ?? {})) {
    assert.ok(Object.values(server.env ?? {}).includes("${user_config." + key + "}"), "配置 " + key + " 没有接进 mcp.json 的 env");
  }

  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.command, "npx");
  for (const [name, value] of Object.entries(EXPECTED)) {
    assert.equal(spec.env[name], value, name + " 没有按预期进入子进程环境");
  }
  // 每个配置的测试值都要真的出现在子进程环境里，证明整条映射链路没丢东西。
  for (const value of Object.values(SAMPLE).filter(Boolean)) {
    assert.ok(Object.values(spec.env).includes(value), "配置值 " + value + " 没有进入子进程环境，实际 env：" + Object.keys(spec.env).join(","));
  }
});

test("真实 mcp.json 接线：换成 App password 方式也能启动", () => {
  const { server } = readServer();
  const env = {};
  for (const [name, template] of Object.entries(server.env ?? {})) {
    const key = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(template)[1];
    env[name] = { EMAIL: "", API_TOKEN: "", USERNAME: "hob-probe", APP_PASSWORD: "app_pw_test" }[key];
  }
  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.env.ATLASSIAN_BITBUCKET_USERNAME, "hob-probe");
  assert.equal(spec.env.ATLASSIAN_BITBUCKET_APP_PASSWORD, "app_pw_test");
});
