// qweather: 用固定版本拉起 qweather-mcp@2.1.0（stdio MCP），只给它一个白名单环境。
//
// 为什么要这一层：Hob 先把宿主自己的整份 process.env 交给 stdio 服务，然后才叠加 mcp.json 里的
// 变量，顺序上宿主的值会盖掉同名变量。所以配置一律以 HOB_QWEATHER_* 传入，由这里映射成上游
// 真正读取的名字（QWEATHER_API_KEY、QWEATHER_API_BASE 等），宿主环境里的其它东西一概不往下传。
// 私钥上传自 Hob <FileField> 时以 0600 落盘到 0700 插件私有数据目录（兼容宿主机绝对路径），
// 只把文件路径交给子进程，不把 PEM 正文放进环境变量或命令行，也不在报错中回显。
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

const PLUGIN = "qweather";
const ENV_PREFIX = "HOB_QWEATHER_";
const DATA_ENV = "HOB_QWEATHER_DATA";
const RUNNER = { posix: "npx", win32: "npx.cmd" };
const PACKAGE_SPEC = "qweather-mcp@2.1.0";
export const PRIVATE_KEY_FILENAME = "qweather-ed25519.pem";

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

export function privateKeyFilePath(dataRoot) {
  return join(resolve(dataRoot), PRIVATE_KEY_FILENAME);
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

function parsePrivateKeyInput(raw) {
  if (typeof raw !== "string") return { keyPath: "", keyPem: "" };
  if (raw.includes("\0")) {
    throw configError("PRIVATE_KEY_PATH 里不能包含空字符，请重新上传私钥文件。");
  }
  const trimmed = raw.trim();
  if (!trimmed) return { keyPath: "", keyPem: "" };

  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (normalized.includes("\n") || normalized.includes("-----BEGIN")) {
    const match = /^-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----\n([\s\S]+?)\n-----END \1-----$/.exec(normalized);
    if (!match) {
      throw configError("PRIVATE_KEY_PATH 不是有效的 PEM 私钥内容：请上传和风天气控制台生成的 Ed25519 .pem 私钥文件（包含 BEGIN/END PRIVATE KEY 头尾）。");
    }
    const body = match[2].replace(/\s+/g, "");
    if (body.length < 16 || !/^[A-Za-z0-9+/=]+$/.test(body)) {
      throw configError("PRIVATE_KEY_PATH 不是有效的 PEM 私钥内容：请重新上传完整的 Ed25519 .pem 私钥文件。");
    }
    return { keyPath: "", keyPem: normalized + "\n" };
  }

  if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(trimmed) || !isAbsolute(trimmed.replace(/\\/g, "/"))) {
    throw configError("PRIVATE_KEY_PATH 必须是本机绝对路径，或者直接上传 .pem 私钥文件。");
  }
  if (!existsSync(trimmed) || !statSync(trimmed).isFile()) {
    throw configError("找不到 PRIVATE_KEY_PATH 指定的私钥文件，请检查宿主机路径是否存在，或直接上传 .pem 私钥文件。");
  }
  return { keyPath: trimmed, keyPem: "" };
}

export function writePrivateKey(dataRoot, pem) {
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

  const target = join(root, PRIVATE_KEY_FILENAME);
  const existingTarget = assertNotSymlink(target, "私钥目标文件");
  if (existingTarget && !existingTarget.isFile()) {
    throw configError("私钥目标路径不是普通文件。");
  }

  const temp = join(root, `.${PRIVATE_KEY_FILENAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(temp, flags, 0o600);
    writeFileSync(fd, pem, { encoding: "utf8" });
    closeSync(fd);
    fd = undefined;
    try {
      chmodSync(temp, 0o600);
    } catch {
      // Windows 上忽略。
    }
    const recheck = assertNotSymlink(target, "私钥目标文件");
    if (recheck && !recheck.isFile()) {
      throw configError("私钥目标路径不是普通文件。");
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
  const apiKey = read(env, "API_KEY");
  const projectId = read(env, "PROJECT_ID");
  const keyId = read(env, "KEY_ID");
  const { keyPath, keyPem } = parsePrivateKeyInput(env[ENV_PREFIX + "PRIVATE_KEY_PATH"]);
  const developerId = read(env, "DEVELOPER_ID");
  const apiBase = urlValue(read(env, "API_BASE") || "https://devapi.qweather.com", "API_BASE");
  const hasPrivateKey = Boolean(keyPath || keyPem);
  const jwtParts = [projectId, keyId, hasPrivateKey ? "set" : ""].filter(Boolean).length;
  if (jwtParts !== 0 && jwtParts !== 3) {
    throw configError("JWT 鉴权要三项一起填：PROJECT_ID、KEY_ID、PRIVATE_KEY_PATH（和风天气控制台「项目管理 → 凭据」里的项目 ID、凭据 ID 与私钥文件）。");
  }
  if (!apiKey && jwtParts !== 3) {
    throw configError("缺少鉴权配置：填 API_KEY，或者把 JWT 的 PROJECT_ID、KEY_ID、PRIVATE_KEY_PATH 三项一起填上。");
  }
  let dataRoot = "";
  if (keyPem) {
    dataRoot = dataRootFromEnv(env);
  } else if (typeof env[DATA_ENV] === "string" && env[DATA_ENV].trim()) {
    dataRoot = dataRootFromEnv(env);
  }
  return { apiKey, projectId, keyId, keyPath, keyPem, dataRoot, developerId, apiBase };
}

export function buildArgs() {
  return ["--yes", PACKAGE_SPEC];
}

export function businessEnv(config) {
  const out = { QWEATHER_API_BASE: config.apiBase };
  const resolvedKeyPath = config.keyPath || (config.keyPem && config.dataRoot ? privateKeyFilePath(config.dataRoot) : "");
  // 上游优先用 JWT：三项齐全时才注入，避免半套配置被默默当成 API Key 用。
  if (config.projectId && config.keyId && resolvedKeyPath) {
    out.QWEATHER_PROJECT_ID = config.projectId;
    out.QWEATHER_KEY_ID = config.keyId;
    out.QWEATHER_PRIVATE_KEY_PATH = resolvedKeyPath;
    if (config.developerId) out.QWEATHER_DEVELOPER_ID = config.developerId;
  } else if (config.apiKey) {
    out.QWEATHER_API_KEY = config.apiKey;
  }
  return out;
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
  const materialized = config.keyPem
    ? { ...config, keyPath: writePrivateKey(config.dataRoot, config.keyPem) }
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
