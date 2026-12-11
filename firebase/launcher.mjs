// firebase: 用固定版本拉起 firebase-tools@15.39.0 的 MCP 服务（stdio），只给它一个白名单环境。
//
// 为什么要这一层：Hob 先把宿主自己的整份 process.env 交给 stdio 服务，然后才叠加 mcp.json 里的
// 变量，顺序上宿主的值会盖掉同名变量。所以配置一律以 HOB_FIREBASE_* 传入，由这里映射成上游真正
// 读取的名字（GOOGLE_APPLICATION_CREDENTIALS 等），宿主环境里的其它东西一概不往下传。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { constants } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PLUGIN = "firebase";
const ENV_PREFIX = "HOB_FIREBASE_";
const DATA_ENV = "HOB_FIREBASE_DATA";
const RUNNER = { posix: "npx", win32: "npx.cmd" };
const PACKAGE_SPEC = "firebase-tools@15.39.0";
export const SERVICE_ACCOUNT_FILENAME = "service-account.json";

// firebase-tools 15 声明的 engines 是 Node.js >= 20。
export const MIN_NODE = [20, 0, 0];

const RUNNER_ENV = {
  "npm_config_ignore_scripts": "true",
};

// 只放行包运行器和上游工具真正需要的变量；Hob 宿主里的凭据、别的插件配置都不在名单里。
// HOME 必须留着：firebase login 的登录态就存在 $HOME/.config/configstore 里。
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
    throw configError(`这个插件需要 Node.js ${required.join(".")} 或更新版本，当前是 v${version}。升级 Node 之后再启用。`);
  }
}

function assertAbsolutePath(label, value) {
  // POSIX 绝对路径、Windows 盘符路径和 UNC 路径都算；相对路径会落到 Hob 自己的工作目录上，含义不清。
  if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value) || !isAbsolute(value.replace(/\\/g, "/"))) {
    throw configError(`${label} 要填绝对路径，收到 ${JSON.stringify(value)}。`);
  }
}

export function dataRootFromEnv(env = process.env) {
  const raw = typeof env[DATA_ENV] === "string" ? env[DATA_ENV].trim() : "";
  if (!raw) {
    throw configError("缺少插件数据目录（" + DATA_ENV + "）。请在 Hob 里停用再启用这个插件，让宿主重新注入数据目录。");
  }
  if (/[\r\n\0]/.test(raw)) {
    throw configError(DATA_ENV + " 不能包含换行或空字符。");
  }
  return resolve(raw);
}

export function serviceAccountFilePath(dataRoot) {
  return join(resolve(dataRoot), SERVICE_ACCOUNT_FILENAME);
}

function assertNotSymlink(target, label) {
  let st;
  try {
    st = lstatSync(target);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
  if (st.isSymbolicLink()) {
    throw configError("拒绝使用符号链接作为" + label + "。");
  }
  return st;
}

function parseServiceAccountInput(raw) {
  if (typeof raw !== "string") return { serviceAccount: "", serviceAccountJson: "" };
  if (raw.includes("\0")) {
    throw configError("SERVICE_ACCOUNT_FILE 里不能包含空字符，请重新上传服务账号 JSON 文件。");
  }
  const trimmed = raw.trim();
  if (!trimmed) return { serviceAccount: "", serviceAccountJson: "" };

  if (trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw configError("SERVICE_ACCOUNT_FILE 不是有效的 JSON 文件，请重新上传 Google Cloud 服务账号密钥 JSON。");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw configError("SERVICE_ACCOUNT_FILE 必须是 JSON 对象，请重新上传 Google Cloud 服务账号密钥 JSON。");
    }
    const hasType = typeof parsed.type === "string" && parsed.type.trim().length > 0;
    const hasKeyAndEmail =
      typeof parsed.private_key === "string" &&
      parsed.private_key.trim().length > 0 &&
      typeof parsed.client_email === "string" &&
      parsed.client_email.trim().length > 0;
    if (!hasType && !hasKeyAndEmail) {
      throw configError("SERVICE_ACCOUNT_FILE 缺少服务账号 JSON 的基本字段（如 type 或 client_email/private_key），请上传从 Google Cloud 下载的完整密钥文件。");
    }
    return { serviceAccount: "", serviceAccountJson: trimmed.replace(/\r\n/g, "\n") + "\n" };
  }

  if (/[\r\n]/.test(trimmed)) {
    throw configError("SERVICE_ACCOUNT_FILE 路径里不能有换行；若要上传服务账号密钥，请上传完整的 JSON 文件。");
  }
  if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(trimmed) || !isAbsolute(trimmed.replace(/\\/g, "/"))) {
    throw configError("服务账号密钥文件要填本机绝对路径，或者直接上传 Google Cloud 服务账号 JSON 文件。");
  }
  if (!existsSync(trimmed) || !statSync(trimmed).isFile()) {
    throw configError("找不到服务账号密钥文件，请检查宿主机路径是否存在，或直接上传 JSON 密钥文件。");
  }
  return { serviceAccount: trimmed, serviceAccountJson: "" };
}

export function writeServiceAccount(dataRoot, jsonText) {
  const root = resolve(dataRoot);
  const existingRoot = assertNotSymlink(root, "插件数据目录");
  if (existingRoot && !existingRoot.isDirectory()) {
    throw configError("插件数据目录路径不是目录。");
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const rootStat = assertNotSymlink(root, "插件数据目录");
  if (!rootStat || !rootStat.isDirectory()) {
    throw configError("插件数据目录不可用。");
  }
  try {
    chmodSync(root, 0o700);
  } catch {
    // Windows 上 chmod 基本无效，忽略即可。
  }

  const target = join(root, SERVICE_ACCOUNT_FILENAME);
  const existingTarget = assertNotSymlink(target, "服务账号目标文件");
  if (existingTarget && !existingTarget.isFile()) {
    throw configError("服务账号目标路径不是普通文件。");
  }

  const temp = join(root, `.${SERVICE_ACCOUNT_FILENAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(temp, flags, 0o600);
    writeFileSync(fd, jsonText, { encoding: "utf8" });
    closeSync(fd);
    fd = undefined;
    try {
      chmodSync(temp, 0o600);
    } catch {
      // Windows 上忽略。
    }
    const recheck = assertNotSymlink(target, "服务账号目标文件");
    if (recheck && !recheck.isFile()) {
      throw configError("服务账号目标路径不是普通文件。");
    }
    renameSync(temp, target);
    try {
      chmodSync(target, 0o600);
    } catch {
      // Windows 上忽略。
    }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try { rmSync(temp, { force: true }); } catch {}
    throw error;
  }
  return target;
}

export function readConfig(env = process.env) {
  const projectDir = read(env, "PROJECT_DIR");
  if (projectDir) assertAbsolutePath("项目目录", projectDir);

  const only = read(env, "ONLY");
  if (only && !/^[a-z0-9]+(?:,[a-z0-9]+)*$/.test(only)) {
    throw configError("ONLY 只能填小写的功能名（字母和数字），多项用逗号分隔，例如 core,firestore,database。");
  }

  const { serviceAccount, serviceAccountJson } = parseServiceAccountInput(env[ENV_PREFIX + "SERVICE_ACCOUNT_FILE"]);
  let dataRoot = "";
  if (serviceAccountJson) {
    dataRoot = dataRootFromEnv(env);
  } else if (typeof env[DATA_ENV] === "string" && env[DATA_ENV].trim()) {
    dataRoot = dataRootFromEnv(env);
  }

  return { projectDir, only, serviceAccount, serviceAccountJson, dataRoot };
}

// 参数全部固定或来自白名单枚举/校验过的绝对路径，凭据一律走环境变量。
export function buildArgs(config) {
  const args = ["--yes", PACKAGE_SPEC, "mcp", "--mode", "stdio"];
  if (config.projectDir) args.push("--dir", config.projectDir);
  if (config.only) args.push("--only", config.only);
  return args;
}

export function businessEnv(config) {
  const out = {};
  const resolvedPath =
    config.serviceAccount ||
    (config.serviceAccountJson && config.dataRoot ? serviceAccountFilePath(config.dataRoot) : "");
  if (resolvedPath) out.GOOGLE_APPLICATION_CREDENTIALS = resolvedPath;
  // 别让 CLI 把「有新版本」写到 stderr 干扰日志。
  out.NO_UPDATE_NOTIFIER = "1";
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
 * 拼出一次子进程调用。配置里的值全部走环境变量或校验过的绝对路径参数；
 * POSIX 下是 argv 数组、不经过 shell，Windows 下 .cmd 由 cmd.exe 启动并逐个参数加引号。
 * 包运行器只按 PATH 查找，这里不读任何“覆盖可执行文件”的环境变量：生产路径没有测试后门。
 */
export function buildSpawnSpec(env = process.env, platform = process.platform) {
  const config = readConfig(env);
  const materialized = config.serviceAccountJson
    ? { ...config, serviceAccount: writeServiceAccount(config.dataRoot, config.serviceAccountJson) }
    : config;
  const args = buildArgs(materialized);
  const childEnv = buildChildEnv(materialized, env);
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
