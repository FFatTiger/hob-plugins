// aliyun-ops: 用固定版本拉起 alibaba-cloud-ops-mcp-server==0.9.27（stdio MCP），只给它一个白名单环境。
//
// 为什么要这一层：Hob 先把宿主自己的整份 process.env 交给 stdio 服务，然后才叠加 mcp.json 里的
// 变量，顺序上宿主的值会盖掉同名变量。所以配置一律以 HOB_ALIYUN_OPS_* 传入，由这里映射成上游真正
// 读取的名字（例如 APP_ID、DINGTALK_Client_ID），宿主环境里的其它东西一概不往下传。
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { pathToFileURL } from "node:url";

const PLUGIN = "aliyun-ops";
const ENV_PREFIX = "HOB_ALIYUN_OPS_";
const RUNNER = { posix: "uvx", win32: "uvx.exe" };
const PACKAGE_SPEC = "alibaba-cloud-ops-mcp-server==0.9.27";

// 上游 PyPI 包注册的命令名（pyproject 的 [project.scripts]）。
const ENTRY = "alibaba-cloud-ops-mcp-server";

// 包运行器的固定设置：npm 侧禁用安装脚本，不执行依赖里的 preinstall/postinstall。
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

const SERVICES_PATTERN = /^[a-zA-Z0-9,_-]+$/;

export function readConfig(env = process.env) {
  const accessKeyId = read(env, "ACCESS_KEY_ID");
  if (!accessKeyId) throw configError("缺少必填配置 ALIBABA_CLOUD_ACCESS_KEY_ID：RAM 用户的 AccessKey ID。");
  const accessKeySecret = read(env, "ACCESS_KEY_SECRET");
  if (!accessKeySecret) throw configError("缺少必填配置 ALIBABA_CLOUD_ACCESS_KEY_SECRET：同一 RAM 用户的 AccessKey Secret。");
  const services = read(env, "SERVICES");
  if (services && !SERVICES_PATTERN.test(services)) {
    throw configError("SERVICES 只能填服务名列表，例如 ecs,oos,rds（字母、数字、逗号、下划线、连字符）。");
  }
  // 上游 0.9.27 的 --env 只有 domestic / international 两个取值（server.py 的 click.Choice）。
  const envType = read(env, "ENV") || "domestic";
  if (envType !== "domestic" && envType !== "international") {
    throw configError("ENV 只能填 domestic 或 international，当前是：" + envType);
  }
  return { accessKeyId, accessKeySecret, services, envType };
}

export function buildArgs(config) {
  const args = ["--from", PACKAGE_SPEC, ENTRY, "--transport", "stdio"];
  if (config.services) args.push("--services", config.services);
  args.push("--env", config.envType);
  return args;
}

export function businessEnv(config) {
  return {
    ALIBABA_CLOUD_ACCESS_KEY_ID: config.accessKeyId,
    ALIBABA_CLOUD_ACCESS_KEY_SECRET: config.accessKeySecret,
  };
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
 * HOB_TEST_BIN 只给单元测试用：替换包运行器，不联网也能验证行为。
 */
export function buildSpawnSpec(env = process.env, platform = process.platform) {
  const config = readConfig(env);
  const args = buildArgs(config);
  const childEnv = buildChildEnv(config, env);
  const override = typeof env.HOB_TEST_BIN === "string" ? env.HOB_TEST_BIN.trim() : "";
  if (override) {
    return /\.(?:mjs|cjs|js)$/i.test(override)
      ? { command: process.execPath, args: [override].concat(args), env: childEnv, windowsVerbatimArguments: false }
      : { command: override, args, env: childEnv, windowsVerbatimArguments: false };
  }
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
