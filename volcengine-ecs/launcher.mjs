// volcengine-ecs: 用 uvx 拉起固定版本的 mcp-server-ecs（火山引擎 ECS 官方 MCP，stdio），只给它一个白名单环境。
//
// 为什么要这一层：Hob 先把宿主自己的整份 process.env 交给 stdio 服务，然后才叠加 mcp.json 里的
// 变量，顺序上宿主的值会盖掉同名变量。所以配置一律以 HOB_VOLCENGINE_* 传入，由这里映射成上游真正
// 读取的名字（VOLCENGINE_ACCESS_KEY 等），宿主环境里的其它东西一概不往下传。uv 的缓存和它自己装的
// Python 都放插件数据目录，卸载时一起清理。
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { constants } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PLUGIN = "volcengine-ecs";
const ENV_PREFIX = "HOB_VOLCENGINE_";
const DATA_ENV = "HOB_VOLCENGINE_DATA";
const RUNNER = { posix: "uvx", win32: "uvx.exe" };
// 上游 PyPI 包 mcp-server-ecs 的 [project.scripts] 入口名。
const PACKAGE_SPEC = "mcp-server-ecs==0.2.1";
const ENTRY = "mcp-server-ecs";
const PYTHON = "3.12";

// uvx 只锁精确版本（==0.2.1）。它没有 npm_config_ignore_scripts 那种禁用安装脚本的开关：
// 上游若没有匹配的 wheel、退回源码构建，构建脚本会在本机执行。这是 uvx 渠道本身的边界。
const RUNNER_ENV = {};

// 只放行包运行器和上游工具真正需要的变量；Hob 宿主里的凭据、别的插件配置都不在名单里。
export const PASSTHROUGH_ENV = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NPM_CONFIG_REGISTRY",
  "UV_INDEX_URL",
  "XDG_CACHE_HOME",
  // Windows 上启动进程、定位包运行器、找缓存都要这些。
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
];

export function configError(message) {
  const error = new Error(message);
  error.name = "ConfigError";
  return error;
}

export function dataRootFromEnv(env = process.env) {
  const raw = typeof env[DATA_ENV] === "string" ? env[DATA_ENV].trim() : "";
  if (!raw) {
    throw configError("缺少插件数据目录（" + DATA_ENV + "）。请在 Hob 里停用再启用这个插件，让宿主重新注入数据目录。");
  }
  if (/[\r\n\0]/.test(raw)) {
    throw configError(DATA_ENV + " 里不能有换行或空字符。");
  }
  return resolve(raw);
}

function read(env, name) {
  const raw = env[ENV_PREFIX + name];
  if (typeof raw !== "string") return "";
  const value = raw.trim();
  if (/[\r\n\0]/.test(value)) throw configError(name + " 里不能有换行或空字符，请重新复制粘贴。");
  return value;
}

const ENDPOINT_PATTERN = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~%/-]*)?$/;

export function readConfig(env = process.env) {
  const accessKey = read(env, "ACCESS_KEY");
  if (!accessKey) throw configError("缺少必填配置 ACCESS_KEY：火山引擎控制台的账号 AK，在「访问控制 → 访问密钥」里创建。");
  const secretKey = read(env, "SECRET_KEY");
  if (!secretKey) throw configError("缺少必填配置 SECRET_KEY：与 AK 成对的账号 SK。");
  for (const [name, value] of [["ACCESS_KEY", accessKey], ["SECRET_KEY", secretKey]]) {
    if (!/^[A-Za-z0-9._-]+$/.test(value)) throw configError(`${name} 只能包含字母、数字、点、下划线和连字符，请检查是否复制完整。`);
  }
  const region = read(env, "REGION") || "cn-beijing";
  if (!/^[a-z0-9-]+$/.test(region)) throw configError(`REGION 只能填小写字母、数字和连字符，例如 cn-beijing，收到 ${JSON.stringify(region)}。`);
  const endpoint = read(env, "ENDPOINT");
  if (endpoint && (!ENDPOINT_PATTERN.test(endpoint) || endpoint.includes("@"))) {
    throw configError("ENDPOINT 只能是 https 地址，例如 https://open.volcengineapi.com；一般留空即可。");
  }
  return { accessKey, secretKey, region, endpoint };
}

// 参数全部固定：AK/SK 只走环境变量，绝不进 argv。
export function buildArgs() {
  return ["--python", PYTHON, "--from", PACKAGE_SPEC, ENTRY];
}

export function businessEnv(config) {
  const out = {
    VOLCENGINE_ACCESS_KEY: config.accessKey,
    VOLCENGINE_SECRET_KEY: config.secretKey,
    VOLCENGINE_REGION: config.region,
  };
  if (config.endpoint) out.VOLCENGINE_ENDPOINT = config.endpoint;
  return out;
}

export function buildChildEnv(config, env = process.env, dataRoot = dataRootFromEnv(env)) {
  const childEnv = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = env[key];
    if (typeof value === "string" && value !== "") childEnv[key] = value;
  }
  Object.assign(childEnv, RUNNER_ENV, businessEnv(config));
  // uv 的缓存和它自己装的 Python 都落在插件数据目录里，卸载时一起清掉。
  childEnv.UV_CACHE_DIR = resolve(dataRoot, ".uv-cache");
  childEnv.UV_PYTHON_INSTALL_DIR = resolve(dataRoot, ".uv-python");
  childEnv.UV_NO_PROGRESS = "1";
  // Hob 自己的插件设置（含本插件的 HOB_* 配置）不交给第三方进程。
  for (const key of Object.keys(childEnv)) {
    if (/^HOB_/i.test(key)) delete childEnv[key];
  }
  return childEnv;
}

function quoteCmdArg(value) {
  const text = String(value);
  if (/[\r\n\0]/.test(text)) throw configError("Windows 启动参数不能包含换行或空字符。");
  // cmd.exe 会展开 %VAR%，引号拦不住，直接拒绝。
  if (text.includes("%")) throw configError("Windows 启动参数不能包含百分号（会被 cmd.exe 当作变量展开）。");
  if (!text) return '""';
  if (!/[\s"'&|<>^()]/.test(text)) return text;
  return '"' + text.replace(/"/g, '""') + '"';
}

/**
 * 拼出一次子进程调用。凭据全部走环境变量，argv 只有固定的包名、版本和 Python 版本；
 * POSIX 下是 argv 数组、不经过 shell，Windows 下 uvx.exe 由 cmd.exe 启动并逐个参数加引号。
 * 包运行器只按 PATH 查找，这里不读任何“覆盖可执行文件”的环境变量：生产路径没有测试后门。
 */
export function buildSpawnSpec(env = process.env, platform = process.platform) {
  const dataRoot = dataRootFromEnv(env);
  const config = readConfig(env);
  const args = buildArgs(config);
  const childEnv = buildChildEnv(config, env, dataRoot);
  const common = { env: childEnv, cwd: dataRoot };
  if (platform === "win32") {
    const comspec = typeof env.ComSpec === "string" && env.ComSpec.trim() ? env.ComSpec.trim() : "cmd.exe";
    const line = [RUNNER.win32].concat(args).map(quoteCmdArg).join(" ");
    return { ...common, command: comspec, args: ["/d", "/v:off", "/s", "/c", '"' + line + '"'], windowsVerbatimArguments: true };
  }
  return { ...common, command: RUNNER.posix, args, windowsVerbatimArguments: false };
}

function fail(message) {
  process.stderr.write("[" + PLUGIN + "] " + message + "\n");
  process.exit(1);
}

/**
 * 拉起子进程并接管 stdio：stdout/stderr 直接继承（MCP 走 stdout，多一个字节都会坏协议），
 * stdin 转发给子进程，这样父进程退出时子进程能收到 EOF 自己收尾。
 */
export function launch(env = process.env, platform = process.platform) {
  let spec;
  try {
    spec = buildSpawnSpec(env, platform);
    mkdirSync(spec.cwd, { recursive: true, mode: 0o700 });
    try {
      chmodSync(spec.cwd, 0o700);
    } catch {
      // Windows 上 chmod 基本无效，忽略即可。
    }
  } catch (error) {
    fail(error && error.message ? error.message : String(error));
  }

  let child;
  try {
    child = spawn(spec.command, spec.args, {
      env: spec.env,
      cwd: spec.cwd,
      stdio: ["pipe", "inherit", "inherit"],
      windowsHide: true,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  } catch (error) {
    fail("无法启动 " + spec.command + "：" + error.message);
  }

  let stopping = false;
  const stopChild = () => {
    if (stopping) return;
    stopping = true;
    if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    // 上游若忽略 EOF，超时后强制收尾，别留孤儿进程。
    const killAfter = (delay, signal) => {
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      }, delay).unref();
    };
    killAfter(5000, "SIGTERM");
    killAfter(8000, "SIGKILL");
  };

  // 先挂 stdin 监听再 pipe，避免 stdin 早就 EOF 时漏掉事件。
  process.stdin.on("end", stopChild);
  process.stdin.on("close", stopChild);
  process.stdin.on("error", stopChild);
  child.stdin.on("error", () => {});

  child.on("error", (error) => fail("无法启动 " + spec.command + "：" + error.message));
  child.on("exit", (code, signal) => {
    if (signal) process.exit(128 + (constants.signals[signal] || 1));
    process.exit(code === null ? 1 : code);
  });

  process.stdin.pipe(child.stdin);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    });
  }
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (entry === import.meta.url) launch();
