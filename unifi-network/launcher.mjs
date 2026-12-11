// unifi-network: 用固定版本拉起 unifi-network-mcp@0.1.3（只读 stdio MCP），只给它一个白名单环境。
//
// 为什么要这一层：Hob 先把宿主自己的整份 process.env 交给 stdio 服务，然后才叠加 mcp.json 里的
// 变量，顺序上宿主的值会盖掉同名变量。所以配置一律以 HOB_UNIFI_* 传入，由这里拼成上游唯一认的
// UNIFI_TARGETS（JSON 数组），宿主环境里的其它东西一概不往下传。
// 上游是只读实现：只有 list/get 类工具，没有改防火墙、重启 AP 之类的写操作。
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { pathToFileURL } from "node:url";

const PLUGIN = "unifi-network";
const ENV_PREFIX = "HOB_UNIFI_";
const RUNNER = { posix: "npx", win32: "npx.cmd" };
const PACKAGE_SPEC = "unifi-network-mcp@0.1.3";

function runnerEnv() {
  return { npm_config_ignore_scripts: "true" };
}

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

/** 布尔配置：mcp.json 展开后是字符串，这里统一成 true/false，只有明确写错才报错。 */
export function parseBoolean(env, key, fallback, label) {
  const raw = env[key];
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!value) return fallback;
  if (["true", "1", "yes", "on"].includes(value)) return true;
  if (["false", "0", "no", "off"].includes(value)) return false;
  throw configError(label + " 只能填 true 或 false，收到 " + JSON.stringify(String(raw)) + "。");
}

/** 只接受 http(s) 网址，并去掉末尾斜杠，避免上游拼出双斜杠路径。 */
export function urlValue(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw configError(label + " 不是合法的网址：" + value);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw configError(label + " 只支持 http:// 或 https:// 网址。");
  return parsed.toString().replace(/\/+$/, "");
}

/** 逗号/空格分隔的标识符列表，比如工具名、分组名。 */
export function listValue(value, label, pattern) {
  if (!value) return [];
  return value.split(/[ ,]+/).filter(Boolean).map((item) => {
    if (!pattern.test(item)) throw configError(label + " 里只能填字母、数字、下划线或短横线，多个用逗号分隔。");
    return item;
  });
}

const AUTH_MODES = ["api_key", "password"];
const CONTROLLER_TYPES = ["unifi_os", "classic"];
const SITE_NAME = /^[A-Za-z0-9 ._-]{1,64}$/;

export function readConfig(env = process.env) {
  const rawUrl = read(env, "CONTROLLER_URL");
  if (!rawUrl) throw configError("缺少必填配置 CONTROLLER_URL：UniFi 控制器的访问地址，例如 https://192.168.1.1。");
  const baseUrl = urlValue(rawUrl, "CONTROLLER_URL");
  const authMode = (read(env, "AUTH_MODE") || "api_key").toLowerCase();
  if (!AUTH_MODES.includes(authMode)) throw configError("AUTH_MODE 只能是 api_key 或 password。");
  const controllerType = (read(env, "CONTROLLER_TYPE") || "unifi_os").toLowerCase();
  if (!CONTROLLER_TYPES.includes(controllerType)) throw configError("CONTROLLER_TYPE 只能是 unifi_os 或 classic。");
  const site = read(env, "SITE") || "default";
  if (!SITE_NAME.test(site)) throw configError("SITE 只能是站点短名（字母、数字、空格、点、下划线、连字符），在 UniFi 控制台站点列表里能看到。");
  const verifySsl = parseBoolean(env, ENV_PREFIX + "VERIFY_SSL", true, "VERIFY_SSL");
  const apiKey = read(env, "API_KEY");
  const username = read(env, "USERNAME");
  const password = read(env, "PASSWORD");
  if (authMode === "api_key" && !apiKey) {
    throw configError("AUTH_MODE=api_key 时要填 API_KEY：UniFi 控制台「设置 → 控制平面 → 集成」里新建 API Key。");
  }
  if (authMode === "password" && (!username || !password)) {
    throw configError("AUTH_MODE=password 时要同时填 USERNAME 和 PASSWORD（本地控制台管理员账号）。");
  }
  return { baseUrl, authMode, controllerType, site, verifySsl, apiKey, username, password };
}

export function buildArgs() {
  return ["--yes", PACKAGE_SPEC];
}

export function businessEnv(config) {
  const auth = config.authMode === "api_key"
    ? { apiKey: config.apiKey, headerName: "X-API-KEY" }
    : { username: config.username, password: config.password };
  const target = {
    id: "hob",
    base_url: config.baseUrl,
    controller_type: config.controllerType,
    default_site: config.site,
    auth,
    verify_ssl: config.verifySsl,
  };
  return { UNIFI_TARGETS: JSON.stringify([target]) };
}

export function prepare() {}

export function buildChildEnv(config, env = process.env) {
  const childEnv = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = env[key];
    if (typeof value === "string" && value !== "") childEnv[key] = value;
  }
  Object.assign(childEnv, runnerEnv(config, env), businessEnv(config));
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
    spec = buildSpawnSpec(env, platform);
  } catch (error) {
    fail(error && error.message ? error.message : String(error));
  }

  try {
    prepare(spec);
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
