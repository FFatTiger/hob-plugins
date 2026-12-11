// mailgun: 用固定版本拉起 @mailgun/mcp-server@2.4.0（stdio MCP），只给它一个白名单环境。
//
// 为什么要这一层：Hob 先把宿主自己的整份 process.env 交给 stdio 服务，然后才叠加 mcp.json 里的
// 变量，顺序上宿主的值会盖掉同名变量。所以配置一律以 HOB_MAILGUN_* 传入，由这里映射成上游真正
// 读取的名字（MAILGUN_API_KEY、MAILGUN_API_REGION、MAILGUN_MCP_TAGS），宿主环境里的其它东西一概
// 不往下传。API Key 只走环境变量，不进命令行，也不落盘。
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { pathToFileURL } from "node:url";

const PLUGIN = "mailgun";
const ENV_PREFIX = "HOB_MAILGUN_";
const RUNNER = { posix: "npx", win32: "npx.cmd" };
const PACKAGE_SPEC = "@mailgun/mcp-server@2.4.0";
export const MIN_NODE = [20, 20, 2];
export const REGIONS = Object.freeze(["us", "eu"]);

// 包运行器的固定设置：npm 侧禁用安装脚本，不执行依赖里的 preinstall/postinstall。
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
  // Windows 上启动进程、定位包运行器、找 npm 缓存都要这些。
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
];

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

// 上游的 engines.node 比 npx 自带的 Node 还新的情况很常见（这里要 20.20.2），
// 先用本机 Node 比一下再拉包，报错就能说清楚升级 Node 就能解决。
export function assertNodeVersion(required = MIN_NODE, version = process.versions.node) {
  if (compareVersions(versionParts(version), required) < 0) {
    throw new Error(
      "这个插件需要 Node.js " + required.join(".") + " 或更新版本，当前是 v" + version + "。Hob 用本机的 Node 启动插件，升级 Node 之后再启用。",
    );
  }
}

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

export function readConfig(env = process.env) {
  const apiKey = read(env, "API_KEY");
  if (!apiKey) {
    throw configError("缺少必填配置 MAILGUN_API_KEY：在 Mailgun 控制台 Settings → API security 里签发，形如 key- 开头的一串。");
  }
  const region = read(env, "REGION").toLowerCase();
  if (region && !REGIONS.includes(region)) {
    throw configError(`MAILGUN_API_REGION 只能是 ${REGIONS.join(" 或 ")}（留空则用上游默认 us），收到 ${JSON.stringify(region)}。`);
  }
  const toolset = read(env, "TOOLSETS");
  if (toolset && !/^[A-Za-z0-9_.-]+(?:[ ,]+[A-Za-z0-9_.-]+)*$/.test(toolset)) {
    throw configError("MAILGUN_MCP_TAGS 只能填工具组或标签名（字母、数字、点、下划线、连字符），多项用逗号分隔，或填 dynamic。");
  }
  return { apiKey, region, toolset };
}

export function buildArgs() {
  return ["--yes", PACKAGE_SPEC];
}

export function businessEnv(config) {
  const env = { MAILGUN_API_KEY: config.apiKey };
  if (config.region) env.MAILGUN_API_REGION = config.region;
  if (config.toolset) env.MAILGUN_MCP_TAGS = config.toolset;
  return env;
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
 * 拼出一次子进程调用。配置里的值全部走环境变量，argv 只有固定的包名和版本；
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

  child.on("error", (error) => {
    if (error && error.code === "ENOENT") fail("没找到 " + spec.command + "：本机需要 Node.js " + MIN_NODE.join(".") + " 或更新版本（自带 npx），装好后再启用这个插件。");
    fail("无法启动 " + spec.command + "：" + (error && error.message ? error.message : String(error)));
  });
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
