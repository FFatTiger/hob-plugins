// azure: 用固定版本拉起 @azure/mcp@3.0.3（stdio MCP），只给它一个白名单环境。
//
// 为什么要这一层：Hob 先把宿主自己的整份 process.env 交给 stdio 服务，然后才叠加 mcp.json 里的
// 变量，顺序上宿主的值会盖掉同名变量。所以配置一律以 HOB_AZURE_* 传入，由这里映射成上游真正
// 读取的名字（AZURE_TENANT_ID 等），宿主环境里的其它东西一概不往下传。
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { pathToFileURL } from "node:url";

const PLUGIN = "azure";
const ENV_PREFIX = "HOB_AZURE_";
const RUNNER = { posix: "npx", win32: "npx.cmd" };
const PACKAGE_SPEC = "@azure/mcp@3.0.3";

// 上游是 .NET 单文件程序，包里的可选依赖按 os/cpu 分发对应平台的二进制；
// npm 会在 Node 版本不满足 engines 时静默跳过它，所以这里先挡一道。
export const MIN_NODE = [22, 0, 0];

// 上游 --cloud 接受的取值，同时也是 mcp.json 里 CLOUD 的 options。
export const CLOUDS = ["AzureCloud", "AzureChinaCloud", "AzureUSGovernment"];

const RUNNER_ENV = {
  "npm_config_ignore_scripts": "true",
};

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
  "UV_PYTHON",
  "UV_CACHE_HOME",
  "XDG_CACHE_HOME",
  // Windows 上启动进程、定位包运行器、找 npm 缓存都要这些。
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

function read(env, name) {
  const raw = env[ENV_PREFIX + name];
  if (typeof raw !== "string") return "";
  const value = raw.trim();
  if (/[\r\n\0]/.test(value)) throw configError(name + " 里不能有换行或空字符，请重新复制粘贴。");
  return value;
}

export function versionParts(version) {
  return String(version)
    .split(".")
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10) || 0);
}

export function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

export function assertNodeVersion(required = MIN_NODE, version = process.versions.node) {
  if (compareVersions(versionParts(version), required) < 0) {
    throw configError(
      `这个插件需要 Node.js ${required.join(".")} 或更新版本，当前是 v${version}。上游 @azure/mcp 的平台二进制在 Node 版本更低时不会被安装，升级 Node 之后再启用。`,
    );
  }
}

export function parseBoolean(raw, fallback, label) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return fallback;
  if (["true", "1", "yes", "on"].includes(value)) return true;
  if (["false", "0", "no", "off"].includes(value)) return false;
  throw configError(`${label}只能是 true 或 false，收到 ${JSON.stringify(String(raw))}。`);
}

export function readConfig(env = process.env) {
  const readOnly = parseBoolean(read(env, "READ_ONLY"), true, "只读模式");
  const cloud = read(env, "CLOUD") || "AzureCloud";
  if (!CLOUDS.includes(cloud)) {
    throw configError(`CLOUD 只能是 ${CLOUDS.join("、")} 之一，收到 ${JSON.stringify(cloud)}。`);
  }
  const namespace = read(env, "NAMESPACE");
  if (namespace && !/^[a-z0-9-]+(?:,[a-z0-9-]+)*$/.test(namespace)) {
    throw configError("NAMESPACE 只能填小写字母、数字和连字符的命名空间名，多项用逗号分隔，例如 storage,keyvault。");
  }
  const tenantId = read(env, "TENANT_ID");
  const clientId = read(env, "CLIENT_ID");
  const clientSecret = read(env, "CLIENT_SECRET");
  const anyServicePrincipal = Boolean(tenantId || clientId || clientSecret);
  if (anyServicePrincipal && !(tenantId && clientId && clientSecret)) {
    throw configError("用服务主体登录时，TENANT_ID、CLIENT_ID、CLIENT_SECRET 三项都要填；想用本机 az login 的身份就三项都留空。");
  }
  for (const [name, value] of [["TENANT_ID", tenantId], ["CLIENT_ID", clientId]]) {
    if (value && !/^[A-Za-z0-9._-]+$/.test(value)) throw configError(`${name} 只能包含字母、数字、点、下划线和连字符。`);
  }
  return { readOnly, cloud, namespace, tenantId, clientId, clientSecret };
}

// 参数全部固定或来自白名单枚举，用户填的字符串只走环境变量。
export function buildArgs(config) {
  const args = ["--yes", PACKAGE_SPEC, "server", "start", "--cloud", config.cloud];
  if (config.readOnly) args.push("--read-only");
  if (config.namespace) args.push("--namespace", config.namespace);
  return args;
}

export function businessEnv(config) {
  const out = {};
  if (config.tenantId) {
    out.AZURE_TENANT_ID = config.tenantId;
    out.AZURE_CLIENT_ID = config.clientId;
    out.AZURE_CLIENT_SECRET = config.clientSecret;
  }
  return out;
}

export function buildChildEnv(config, env = process.env) {
  const childEnv = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = env[key];
    if (typeof value === "string" && value !== "") childEnv[key] = value;
  }
  Object.assign(childEnv, RUNNER_ENV, businessEnv(config));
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
 * 拼出一次子进程调用。配置里的值全部走环境变量，argv 只有固定的包名、版本和枚举参数；
 * POSIX 下是 argv 数组、不经过 shell，Windows 下 .cmd 由 cmd.exe 启动并逐个参数加引号。
 * 包运行器只按 PATH 查找，这里不读任何“覆盖可执行文件”的环境变量：生产路径没有测试后门。
 */
export function buildSpawnSpec(env = process.env, platform = process.platform) {
  const config = readConfig(env);
  const args = buildArgs(config);
  const childEnv = buildChildEnv(config, env);
  if (platform === "win32") {
    const comspec = typeof env.ComSpec === "string" && env.ComSpec.trim() ? env.ComSpec.trim() : "cmd.exe";
    const line = [RUNNER.win32].concat(args).map(quoteCmdArg).join(" ");
    return { command: comspec, args: ["/d", "/v:off", "/s", "/c", '"' + line + '"'], env: childEnv, windowsVerbatimArguments: true };
  }
  return { command: RUNNER.posix, args, env: childEnv, windowsVerbatimArguments: false };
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
    assertNodeVersion(MIN_NODE, process.versions.node);
    spec = buildSpawnSpec(env, platform);
  } catch (error) {
    fail(error && error.message ? error.message : String(error));
  }

  let child;
  try {
    child = spawn(spec.command, spec.args, {
      env: spec.env,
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
