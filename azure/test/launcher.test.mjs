// azure 启动器的离线单测：不联网、不执行真的上游包，只验证 argv、环境隔离和失败路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLOUDS, MIN_NODE, assertNodeVersion, buildArgs, buildChildEnv, businessEnv, buildSpawnSpec, readConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));

// 用户正常填写的配置，相当于 mcp.json 展开后的 HOB_* 环境变量。
const VALID = {
  "HOB_AZURE_READ_ONLY": "true",
  "HOB_AZURE_CLOUD": "AzureCloud",
  "HOB_AZURE_NAMESPACE": "",
  "HOB_AZURE_TENANT_ID": "",
  "HOB_AZURE_CLIENT_ID": "",
  "HOB_AZURE_CLIENT_SECRET": "",
};

// 用服务主体登录时的一组配置。
const SERVICE_PRINCIPAL = {
  ...VALID,
  "HOB_AZURE_TENANT_ID": "72f988bf-86f1-41af-91ab-2d7cd011db47",
  "HOB_AZURE_CLIENT_ID": "a1b2c3d4-0000-1111-2222-333344445555",
  "HOB_AZURE_CLIENT_SECRET": "s3cr3t-value",
};

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
  ...SERVICE_PRINCIPAL,
  "PATH": "/usr/local/bin:/usr/bin:/bin",
  "HOME": "/home/probe",
  "LANG": "zh_CN.UTF-8",
  "HTTPS_PROXY": "http://127.0.0.1:7890",
  "AZURE_TENANT_ID": "host-poison",
  "AZURE_CLIENT_ID": "host-poison",
  "AZURE_CLIENT_SECRET": "host-poison",
  "AZURE_CLOUD": "host-poison",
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
// 生产代码照常按 PATH 找包运行器，没有任何能替换可执行文件的环境变量后门，
// 所以这里跑的就是真实的 npx 查找路径。
async function fakeRunner(body) {
  const dir = await mkdtemp(join(tmpdir(), "azure-launcher-"));
  const file = join(dir, "npx");
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("POSIX 下用 argv 数组直接启动包运行器，不经过 shell", () => {
  for (const platform of ["linux", "darwin"]) {
    const spec = buildSpawnSpec(VALID, platform);
    assert.equal(spec.command, "npx");
    assert.deepEqual(spec.args, ["--yes", "@azure/mcp@3.0.3", "server", "start", "--cloud", "AzureCloud", "--read-only"]);
    assert.equal(spec.windowsVerbatimArguments, false);
    assert.equal(Object.hasOwn(spec, "shell"), false);
  }
});

test("只读模式默认开启，关掉后不带 --read-only", () => {
  assert.equal(readConfig({}).readOnly, true);
  assert.ok(buildArgs(readConfig({})).includes("--read-only"));
  assert.ok(!buildArgs(readConfig({ HOB_AZURE_READ_ONLY: "false" })).includes("--read-only"));
  assert.throws(() => readConfig({ HOB_AZURE_READ_ONLY: "也许" }), /只读模式/);
});

test("云环境和命名空间只接受白名单里的值", () => {
  for (const cloud of CLOUDS) assert.deepEqual(buildArgs(readConfig({ HOB_AZURE_CLOUD: cloud })).slice(4, 6), ["--cloud", cloud]);
  assert.throws(() => readConfig({ HOB_AZURE_CLOUD: "AzureCloud; rm -rf /" }), /CLOUD/);
  assert.deepEqual(buildArgs(readConfig({ HOB_AZURE_NAMESPACE: "storage,keyvault" })).slice(-2), ["--namespace", "storage,keyvault"]);
  assert.throws(() => readConfig({ HOB_AZURE_NAMESPACE: "storage $(id)" }), /NAMESPACE/);
});

test("服务主体三项要么都填，要么都留空", () => {
  assert.deepEqual(businessEnv(readConfig(VALID)), {});
  assert.deepEqual(businessEnv(readConfig(SERVICE_PRINCIPAL)), {
    AZURE_TENANT_ID: SERVICE_PRINCIPAL.HOB_AZURE_TENANT_ID,
    AZURE_CLIENT_ID: SERVICE_PRINCIPAL.HOB_AZURE_CLIENT_ID,
    AZURE_CLIENT_SECRET: "s3cr3t-value",
  });
  assert.throws(
    () => readConfig({ HOB_AZURE_TENANT_ID: "t", HOB_AZURE_CLIENT_ID: "c" }),
    /三项都要填/,
  );
});

test("敏感配置不进入命令行", () => {
  const joined = buildSpawnSpec(SERVICE_PRINCIPAL, "linux").args.join(" ");
  for (const secret of ["s3cr3t-value", SERVICE_PRINCIPAL.HOB_AZURE_TENANT_ID, SERVICE_PRINCIPAL.HOB_AZURE_CLIENT_ID]) {
    assert.ok(!joined.includes(secret), "凭据不该出现在 argv 里");
  }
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
  const child = buildChildEnv(readConfig(SERVICE_PRINCIPAL), HOST);
  assert.equal(child.PATH, HOST.PATH);
  assert.equal(child.HOME, HOST.HOME);
  assert.equal(child.HTTPS_PROXY, HOST.HTTPS_PROXY);
  assert.equal(child.AZURE_TENANT_ID, SERVICE_PRINCIPAL.HOB_AZURE_TENANT_ID);
  assert.equal(child.AZURE_CLIENT_ID, SERVICE_PRINCIPAL.HOB_AZURE_CLIENT_ID);
  assert.equal(child.AZURE_CLIENT_SECRET, "s3cr3t-value");
  for (const leaked of ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "HOB_SOMETHING_ELSE", "AZURE_CLOUD", "HOB_AZURE_READ_ONLY", "HOB_AZURE_CLOUD", "HOB_AZURE_TENANT_ID"]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("npm 侧禁用安装脚本", () => {
  assert.equal(buildChildEnv(readConfig(VALID), HOST).npm_config_ignore_scripts, "true");
});

test("Node 版本低于 22 时明确报错", () => {
  assert.doesNotThrow(() => assertNodeVersion(MIN_NODE, "22.0.0"));
  assert.throws(() => assertNodeVersion(MIN_NODE, "20.19.4"), /需要 Node\.js 22\.0\.0/);
});

test("配置不合法时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME, HOB_AZURE_CLOUD: "AzureMoon" });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /CLOUD/);
});

test("假运行器：stdout 只有子进程输出、HOB_* 不外传、退出码原样透传", async () => {
  const fakePath = await fakeRunner(`process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  aws: process.env.AWS_SECRET_ACCESS_KEY || null,
  secret: process.env.AZURE_CLIENT_SECRET || null,
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(7));
`);
  const result = await runLauncher({ ...SERVICE_PRINCIPAL, PATH: fakePath, HOME: HOST.HOME, AWS_SECRET_ACCESS_KEY: "host-aws" });
  assert.equal(result.code, 7, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(payload.argv, ["--yes", "@azure/mcp@3.0.3", "server", "start", "--cloud", "AzureCloud", "--read-only"]);
  assert.deepEqual(payload.hob, []);
  assert.equal(payload.aws, null);
  assert.equal(payload.secret, "s3cr3t-value");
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
  assert.throws(() => readConfig({ HOB_AZURE_TENANT_ID: "a\nb" }), /换行/);
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把 mcp.json 的 env 模板换成测试值后
// 交给 buildSpawnSpec。键名对不上时 readConfig 会抛 ConfigError，真实启动就必然失败，
// 这条断言保证 mcp.json 的键名和 launcher.mjs 读的键名始终一致，且每个配置都真的进了子进程环境。
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// mcp.json 里引用的每个 userConfig 项各给一个测试值。
const SAMPLE = {
  READ_ONLY: "true",
  CLOUD: "AzureChinaCloud",
  NAMESPACE: "storage",
  TENANT_ID: "72f988bf-86f1-41af-91ab-2d7cd011db47",
  CLIENT_ID: "a1b2c3d4-0000-1111-2222-333344445555",
  CLIENT_SECRET: "sec_azure_test",
};

// 接线正确时，这些配置应该以这些名字和值进入子进程环境或 argv。
const EXPECTED_ENV = {
  AZURE_TENANT_ID: "72f988bf-86f1-41af-91ab-2d7cd011db47",
  AZURE_CLIENT_ID: "a1b2c3d4-0000-1111-2222-333344445555",
  AZURE_CLIENT_SECRET: "sec_azure_test",
  npm_config_ignore_scripts: "true",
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
    assert.ok(name.startsWith("HOB_AZURE_"), name + " 应该以 HOB_AZURE_ 开头");
    // Hob 展开模板后传给子进程的都是字符串。
    env[name] = String(SAMPLE[key]);
  }
  // 每个必填配置都必须真的接进 mcp.json，否则装好也启动不了。
  for (const [key, config] of Object.entries(plugin.userConfig ?? {})) {
    if (config.required) {
      assert.ok(Object.values(server.env ?? {}).includes("${user_config." + key + "}"), "必填配置 " + key + " 没有接进 mcp.json 的 env");
    }
  }

  const spec = buildSpawnSpec(env, "linux");
  assert.equal(spec.command, "npx");
  for (const [name, value] of Object.entries(EXPECTED_ENV)) {
    assert.equal(spec.env[name], value, name + " 没有按预期进入子进程环境");
  }
  assert.ok(spec.args.includes("--read-only"));
  assert.deepEqual(spec.args.slice(4), ["--cloud", "AzureChinaCloud", "--read-only", "--namespace", "storage"]);
  // 每个配置的测试值都要真的出现在子进程环境或 argv 里，证明整条映射链路没丢东西。
  for (const [key, value] of Object.entries(SAMPLE)) {
    const text = String(value);
    const reached = Object.values(spec.env).includes(text) || spec.args.includes(text) || spec.args.join(" ").includes(text);
    assert.ok(reached, "配置 " + key + " 的值没有进入子进程环境或 argv");
  }
  assert.ok(spec.args.includes("--namespace"), "NAMESPACE 填了就应该带 --namespace");
});
