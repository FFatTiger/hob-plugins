// kubernetes 启动器的离线单测：不联网、不执行真的上游包，只验证 TOML 生成、argv、环境隔离和失败路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CONFIG_NAME, buildChildEnv, buildSpawnSpec, configPath, readConfig, renderToml, writeConfig } from "../launcher.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher.mjs", import.meta.url));

function tempDir(prefix = "hob-k8s-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

// 用户正常填写的配置，相当于 mcp.json 展开后的 HOB_* 环境变量。
function env(overrides = {}) {
  return { "HOB_K8S_DATA": "", "HOB_K8S_READ_ONLY": "true", "HOB_K8S_KUBECONFIG_PATH": "", ...overrides };
}

function withData(overrides = {}) {
  return env({ "HOB_K8S_DATA": tempDir(), ...overrides });
}

// 宿主环境：Hob 把整份 process.env 交给 stdio 服务，这里塞进会被误读的同名变量和无关凭据。
const HOST = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/probe",
  KUBECONFIG: "/home/probe/.kube/work",
  LANG: "zh_CN.UTF-8",
  HTTPS_PROXY: "http://127.0.0.1:7890",
  HOB_K8S_DATA: "/data",
  HOB_K8S_READ_ONLY: "true",
  KUBERNETES_SERVICE_HOST: "host-poison",
  AWS_SECRET_ACCESS_KEY: "host-aws",
  HOB_SOMETHING_ELSE: "host-internal",
};

function runLauncher(commandEnv, { input = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [LAUNCHER], { env: commandEnv, stdio: ["pipe", "pipe", "pipe"] });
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
  const dir = await mkdtemp(join(tmpdir(), "k8s-launcher-"));
  const file = join(dir, "npx");
  await writeFile(file, "#!/usr/bin/env node\n" + body, "utf8");
  chmodSync(file, 0o755);
  return dir + ":" + (process.env.PATH ?? "");
}

test("POSIX 下用 argv 数组直接启动包运行器，不经过 shell", () => {
  const data = tempDir();
  try {
    for (const platform of ["linux", "darwin"]) {
      const spec = buildSpawnSpec(env({ "HOB_K8S_DATA": data }), platform);
      assert.equal(spec.command, "npx");
      assert.deepEqual(spec.args, ["--yes", "kubernetes-mcp-server@0.2.0", "--config", configPath(data)]);
      assert.equal(spec.windowsVerbatimArguments, false);
      assert.equal(Object.hasOwn(spec, "shell"), false);
    }
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("只读模式默认开启，并写进生成的 TOML", () => {
  assert.equal(readConfig(env()).readOnly, true);
  assert.equal(renderToml(readConfig(env())), "# 由 Hob 的 Kubernetes 插件生成，每次启动都会覆盖；请不要手改。\nread_only = true\n");
  assert.match(renderToml(readConfig(env({ "HOB_K8S_READ_ONLY": "false" }))), /read_only = false/);
  assert.throws(() => readConfig(env({ "HOB_K8S_READ_ONLY": "也许" })), /只读模式/);
});

test("kubeconfig 路径写进 TOML 时正确转义，相对路径直接拒绝", () => {
  assert.match(renderToml(readConfig(env({ "HOB_K8S_KUBECONFIG_PATH": "/home/a b/.kube/config" }))), /kubeconfig = "\/home\/a b\/\.kube\/config"/);
  assert.match(renderToml(readConfig(env({ "HOB_K8S_KUBECONFIG_PATH": '/tmp/we"ird\\path' }))), /kubeconfig = "\/tmp\/we\\"ird\\\\path"/);
  assert.throws(() => readConfig(env({ "HOB_K8S_KUBECONFIG_PATH": ".kube/config" })), /绝对路径/);
});

test("写出的配置是 0600 且内容与预期一致，重复写不会残留临时文件", () => {
  const data = tempDir();
  try {
    const first = writeConfig(data, { readOnly: true });
    assert.equal(first, join(data, CONFIG_NAME));
    assert.equal((statSync(first).mode & 0o777).toString(8), "600");
    assert.equal(readFileSync(first, "utf8"), renderToml({ readOnly: true }));
    const second = writeConfig(data, { readOnly: false, kubeconfig: "/tmp/k" });
    assert.equal(existsSync(first), true);
    assert.equal(readFileSync(second, "utf8"), renderToml({ readOnly: false, kubeconfig: "/tmp/k" }));
    assert.deepEqual(
      readFileSync(join(data, CONFIG_NAME), "utf8").split("\n").filter((line) => line.startsWith("read_only")),
      ["read_only = false"],
    );
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("缺少插件数据目录时明确报错", () => {
  assert.throws(() => buildSpawnSpec(env(), "linux"), /HOB_K8S_DATA/);
});

test("Windows 下由 cmd.exe 启动并逐参数加引号", () => {
  const data = tempDir();
  try {
    const spec = buildSpawnSpec(env({ "HOB_K8S_DATA": data }), "win32");
    assert.match(spec.command, /cmd\.exe$/i);
    assert.deepEqual(spec.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
    assert.match(spec.args[4], /^"/);
    assert.ok(spec.args[4].includes("npx.cmd"));
    assert.ok(spec.args[4].includes("--config"));
    assert.equal(spec.windowsVerbatimArguments, true);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("宿主环境只按白名单放行：KUBECONFIG 透传，HOB_* 和无关凭据进不去", () => {
  const child = buildChildEnv(readConfig(env()), HOST);
  assert.equal(child.PATH, HOST.PATH);
  assert.equal(child.HOME, HOST.HOME);
  assert.equal(child.KUBECONFIG, HOST.KUBECONFIG);
  assert.equal(child.HTTPS_PROXY, HOST.HTTPS_PROXY);
  for (const leaked of ["KUBERNETES_SERVICE_HOST", "AWS_SECRET_ACCESS_KEY", "HOB_SOMETHING_ELSE", "HOB_K8S_DATA", "HOB_K8S_READ_ONLY", "HOB_K8S_KUBECONFIG_PATH"]) {
    assert.equal(Object.hasOwn(child, leaked), false, leaked + " 不应该出现在子进程环境里");
  }
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_"), key + " 是内部变量，不该往下传");
});

test("npm 侧禁用安装脚本", () => {
  assert.equal(buildChildEnv(readConfig(env()), HOST).npm_config_ignore_scripts, "true");
});

test("缺少数据目录时用 stderr 说明并以 1 退出，stdout 保持干净", async () => {
  const result = await runLauncher({ PATH: HOST.PATH, HOME: HOST.HOME });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /HOB_K8S_DATA/);
});

test("假运行器：拿到的 --config 文件里是只读配置，stdout 干净，退出码透传", async () => {
  const data = tempDir();
  const fakePath = await fakeRunner(`const fs = require("node:fs");
const index = process.argv.indexOf("--config");
const toml = index >= 0 ? fs.readFileSync(process.argv[index + 1], "utf8") : null;
process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hob: Object.keys(process.env).filter((key) => key.startsWith("HOB_")),
  aws: process.env.AWS_SECRET_ACCESS_KEY || null,
  kubeconfig: process.env.KUBECONFIG || null,
  toml,
}) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(7));
`);
  try {
    const result = await runLauncher({ ...env({ "HOB_K8S_DATA": data, "HOB_K8S_KUBECONFIG_PATH": "/srv/kube/config" }), PATH: fakePath, HOME: HOST.HOME, KUBECONFIG: HOST.KUBECONFIG, AWS_SECRET_ACCESS_KEY: "host-aws" });
    assert.equal(result.code, 7, result.stderr);
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines.length, 1, "stdout 只能有子进程自己的一行输出");
    const payload = JSON.parse(lines[0]);
    assert.deepEqual(payload.argv, ["--yes", "kubernetes-mcp-server@0.2.0", "--config", configPath(data)]);
    assert.deepEqual(payload.hob, []);
    assert.equal(payload.aws, null);
    assert.equal(payload.kubeconfig, HOST.KUBECONFIG);
    assert.match(payload.toml, /read_only = true/);
    assert.match(payload.toml, /kubeconfig = "\/srv\/kube\/config"/);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("SIGTERM 转发给子进程，退出码透传", async () => {
  const data = tempDir();
  const fakePath = await fakeRunner(`process.on("SIGTERM", () => {
  process.stderr.write("CHILD_GOT_SIGTERM\\n");
  process.exit(3);
});
process.stdin.resume();
setInterval(() => {}, 1000);
process.stderr.write("READY\\n");
`);
  try {
    const child = spawn(process.execPath, [LAUNCHER], {
      env: { ...env({ "HOB_K8S_DATA": data }), PATH: fakePath, HOME: HOST.HOME },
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
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("带换行的配置直接拒绝，不写进子进程环境", () => {
  assert.throws(() => readConfig(env({ "HOB_K8S_KUBECONFIG_PATH": "/tmp/a\nb" })), /换行/);
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把 mcp.json 的 env 模板换成测试值后
// 交给 buildSpawnSpec。键名对不上时 readConfig 会抛 ConfigError，真实启动就必然失败，
// 这条断言保证 mcp.json 的键名和 launcher.mjs 读的键名始终一致，且每个配置都真的进了子进程。
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// mcp.json 里引用的每个 userConfig 项各给一个测试值。
const SAMPLE = {
  READ_ONLY: "false",
  KUBECONFIG_PATH: "/srv/kube/prod.yaml",
};

test("真实 mcp.json 接线：键名与 launcher.mjs 一致，配置全部映射进生成的配置和 argv", () => {
  const plugin = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(ROOT, "mcp.json"), "utf8"));
  const server = mcp.mcpServers[plugin.name];
  assert.ok(server, "mcp.json 里没有 " + plugin.name + " 这个服务");
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${hob.plugin_root}/launcher.mjs"]);

  const data = tempDir();
  try {
    const commandEnv = {};
    for (const [name, template] of Object.entries(server.env ?? {})) {
      const match = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(template);
      if (!match) {
        // ${hob.plugin_data} 这类内置变量由宿主注入，这里按宿主的行为展开。
        assert.equal(template, "${hob.plugin_data}", name + " 只允许引用 user_config 或 hob.plugin_data");
        commandEnv[name] = data;
        continue;
      }
      const key = match[1];
      assert.ok(Object.hasOwn(plugin.userConfig ?? {}, key), "mcp.json 引用了 userConfig 里没有的 " + key);
      assert.ok(Object.hasOwn(SAMPLE, key), "接线测试缺 " + key + " 的样例值");
      assert.ok(name.startsWith("HOB_K8S_"), name + " 应该以 HOB_K8S_ 开头");
      commandEnv[name] = SAMPLE[key];
    }
    // 每个必填配置都必须真的接进 mcp.json，否则装好也启动不了。
    for (const [key, config] of Object.entries(plugin.userConfig ?? {})) {
      if (config.required) {
        assert.ok(Object.values(server.env ?? {}).includes("${user_config." + key + "}"), "必填配置 " + key + " 没有接进 mcp.json 的 env");
      }
    }
    assert.equal(commandEnv.HOB_K8S_DATA, data, "mcp.json 必须把插件数据目录接进来");

    const spec = buildSpawnSpec(commandEnv, "linux");
    assert.equal(spec.command, "npx");
    assert.deepEqual(spec.args.slice(0, 3), ["--yes", "kubernetes-mcp-server@0.2.0", "--config"]);
    const toml = readFileSync(spec.tomlPath, "utf8");
    assert.match(toml, /read_only = false/, "READ_ONLY=false 应该映射成 read_only = false");
    assert.match(toml, /kubeconfig = "\/srv\/kube\/prod\.yaml"/, "KUBECONFIG_PATH 应该写进生成的配置");
    for (const value of Object.values(SAMPLE)) {
      assert.ok(toml.includes(value), "配置值 " + value + " 没有进入生成的配置");
    }
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});
