// aws: 用固定版本拉起 mcp-proxy-for-aws==2.0.1（stdio MCP），由它用本机 AWS 凭据做 SigV4 签名，
// 再转发给 AWS MCP Server（默认 https://aws-mcp.us-east-1.api.aws/mcp）。
//
// 为什么要这一层：Hob 先把宿主自己的整份 process.env 交给 stdio 服务，然后才叠加 mcp.json 里的
// 变量，顺序上宿主的值会盖掉同名变量。所以配置一律以 HOB_AWS_* 传入，由这里映射成 AWS SDK 真正
// 读取的名字（AWS_ACCESS_KEY_ID、AWS_SECRET_ACCESS_KEY、AWS_SESSION_TOKEN、AWS_REGION、AWS_PROFILE）。
// 凭据只走环境变量或本机 ~/.aws 配置，不进命令行。uv 的缓存和它自己装的 Python 都放插件数据目录。
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { chmodSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PLUGIN = "aws";
const ENV_PREFIX = "HOB_AWS_";
const RUNNER = { posix: "uvx", win32: "uvx.exe" };
const PACKAGE_SPEC = "mcp-proxy-for-aws==2.0.1";
// 上游 PyPI 包注册的命令名（pyproject 的 [project.scripts]）。
const ENTRY = "mcp-proxy-for-aws";
const DATA_ENV = "HOB_AWS_DATA";
export const DEFAULT_ENDPOINT = "https://aws-mcp.us-east-1.api.aws/mcp";
export const REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
export const PROFILE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

// uvx 只锁精确版本（==2.0.1），没有 npm_config_ignore_scripts 那种禁用安装脚本的开关：
// 上游若没有对应的 wheel、退回源码构建，构建脚本会在本机执行。这是 uvx 渠道本身的边界。
const RUNNER_ENV = {};

// 只放行包运行器和上游工具真正需要的变量；Hob 宿主里的凭据、别的插件配置都不在名单里。
// HOME 要留着：不填 AccessKey 时 boto3 就是从 ~/.aws 读本机凭据的（这也是插件声明 local_credentials 的原因）。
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
  const raw = String(env[DATA_ENV] ?? "").trim();
  if (!raw) {
    throw new Error("缺少插件数据目录（" + DATA_ENV + "）。请在 Hob 里停用再启用这个插件，让宿主重新注入数据目录。");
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

function readBoolean(env, name, fallback) {
  const raw = read(env, name).toLowerCase();
  if (!raw) return fallback;
  if (["true", "1", "yes", "on"].includes(raw)) return true;
  if (["false", "0", "no", "off"].includes(raw)) return false;
  throw configError(name + " 只能是 true 或 false，收到 " + JSON.stringify(read(env, name)) + "。");
}

export function readConfig(env = process.env) {
  const endpoint = read(env, "ENDPOINT") || DEFAULT_ENDPOINT;
  if (!/^https:\/\/[^\s]+$/i.test(endpoint)) {
    throw configError("AWS MCP 端点要是 https:// 开头的地址，收到 " + JSON.stringify(endpoint) + "。");
  }
  const region = read(env, "REGION");
  if (region && !REGION_PATTERN.test(region)) {
    throw configError("AWS_REGION 要形如 us-east-1，收到 " + JSON.stringify(region) + "。");
  }
  const profile = read(env, "PROFILE");
  if (profile && !PROFILE_PATTERN.test(profile)) {
    throw configError("AWS_PROFILE 只能用字母、数字、点、下划线、连字符，收到 " + JSON.stringify(profile) + "。");
  }
  const accessKeyId = read(env, "ACCESS_KEY_ID");
  const secretAccessKey = read(env, "SECRET_ACCESS_KEY");
  const sessionToken = read(env, "SESSION_TOKEN");
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
    throw configError("AWS_ACCESS_KEY_ID 和 AWS_SECRET_ACCESS_KEY 要么都填，要么都不填（都不填时用本机 ~/.aws 里的凭据）。");
  }
  if (sessionToken && !accessKeyId) {
    throw configError("AWS_SESSION_TOKEN 只跟临时密钥一起用：请同时填 AWS_ACCESS_KEY_ID 和 AWS_SECRET_ACCESS_KEY，或者都留空。");
  }
  return {
    endpoint,
    region,
    profile,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    readOnly: readBoolean(env, "READ_ONLY", true),
  };
}

export function buildArgs(config) {
  // 端点不是凭据，可以上命令行；--read-only 会挡掉 run_script、presigned URL 这些能改云上资源的工具。
  const args = ["--python", "3.12", "--from", PACKAGE_SPEC, ENTRY, config.endpoint];
  if (config.readOnly) args.push("--read-only");
  return args;
}

export function businessEnv(config) {
  const env = {};
  if (config.region) env.AWS_REGION = config.region;
  if (config.profile) env.AWS_PROFILE = config.profile;
  if (config.accessKeyId) {
    env.AWS_ACCESS_KEY_ID = config.accessKeyId;
    env.AWS_SECRET_ACCESS_KEY = config.secretAccessKey;
  }
  if (config.sessionToken) env.AWS_SESSION_TOKEN = config.sessionToken;
  // 别让 SDK 卡在实例元数据探测上：没凭据就直接报错。
  env.AWS_EC2_METADATA_DISABLED = "true";
  return env;
}

export function buildChildEnv(config, env = process.env, dataRoot) {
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
 * 拼出一次子进程调用。配置里的值全部走环境变量，argv 只有固定包名、版本和端点地址；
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

  child.on("error", (error) => {
    if (error && error.code === "ENOENT") {
      fail("没找到 " + spec.command + "：这个插件用 uv 在本机运行 Python 包，请先安装 uv（curl -LsSf https://astral.sh/uv/install.sh | sh）再启用。");
    }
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
