// 把锁定的 @bytebase/dbhub 依赖树装进插件数据目录，生成只含变量引用的 TOML，再用干净环境启动 DBHub。
// 连接串只走环境变量（TOML 里写 ${HOB_DBHUB_DSN}），不进命令行、不落盘、不打日志。
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE = "@bytebase/dbhub";
export const VERSION = "2.2.0";
export const BIN_NAME = "dbhub";
export const MIN_NODE = [22, 5, 0];
export const ACCESS_MODES = Object.freeze(["restricted", "unrestricted"]);
export const DEFAULT_MAX_ROWS = 1000;
export const MAX_MAX_ROWS = 10000;
export const DSN_ENV = "HOB_DBHUB_DSN";
export const CONFIG_NAME = "dbhub.toml";

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url));
const PINNED_DIR = join(PLUGIN_ROOT, "pinned");

// 子进程只拿到这些基础环境变量。DSN、ID、DB_*、TRANSPORT、PORT、READONLY、MAX_ROWS、
// HOB_* 和宿主里的模型密钥一律不往下传，DBHub 只从 TOML 里引用我们注入的那一个变量。
const BASE_ENV_KEYS = [
  "PATH", "Path",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "TMPDIR", "TEMP", "TMP",
  "SystemRoot", "windir", "ComSpec", "PATHEXT",
  "LANG", "LC_ALL", "LANGUAGE",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
];

const npmArgs = [
  "ci",
  "--ignore-scripts",
  "--omit=dev",
  "--omit=optional",
  "--no-audit",
  "--no-fund",
  "--loglevel=error",
  "--no-progress",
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

export function assertNodeVersion(required = MIN_NODE, version = process.versions.node) {
  if (compareVersions(versionParts(version), required) < 0) {
    throw new Error(
      `这个插件需要 Node.js ${required.join(".")} 或更新版本，当前是 v${version}。Hob 用本机的 Node 启动插件，升级 Node 之后再启用。`,
    );
  }
}

export function dataRootFromEnv(env = process.env) {
  const raw = String(env.HOB_PG_DATA ?? "").trim();
  if (!raw) {
    throw new Error("缺少插件数据目录（HOB_PG_DATA）。请在 Hob 里停用再启用这个插件，让宿主重新注入数据目录。");
  }
  return resolve(raw);
}

export function readSettings(env = process.env) {
  const dsn = String(env.HOB_PG_DSN ?? "");
  if (!dsn.trim()) {
    throw new Error("缺少数据库连接串（DATABASE_URI）。到「插件 → PostgreSQL」里填上 postgres://用户:密码@主机:5432/数据库 再试。");
  }
  if (/[\r\n\0]/.test(dsn)) throw new Error("数据库连接串里有换行或空字符，请检查后重新填写。");

  const accessMode = String(env.HOB_PG_ACCESS_MODE ?? "").trim() || "restricted";
  if (!ACCESS_MODES.includes(accessMode)) {
    throw new Error(`访问模式只能是 ${ACCESS_MODES.join(" 或 ")}，收到 ${JSON.stringify(accessMode)}。`);
  }

  const rawRows = String(env.HOB_PG_MAX_ROWS ?? "").trim();
  const maxRows = rawRows ? Number(rawRows) : DEFAULT_MAX_ROWS;
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_MAX_ROWS) {
    throw new Error(`每次查询返回的行数上限要是 1 到 ${MAX_MAX_ROWS} 之间的整数，收到 ${JSON.stringify(rawRows)}。`);
  }
  return { dsn, accessMode, maxRows };
}

export function accessModeIsReadOnly(accessMode) {
  return accessMode !== "unrestricted";
}

export function renderToml({ accessMode = "restricted", maxRows = DEFAULT_MAX_ROWS } = {}) {
  if (!ACCESS_MODES.includes(accessMode)) throw new Error(`访问模式只能是 ${ACCESS_MODES.join(" 或 ")}。`);
  const readonly = accessModeIsReadOnly(accessMode);
  return [
    "# 由 Hob 的 PostgreSQL 插件生成，每次启动都会覆盖；请不要手改。",
    `# 连接串由 DBHub 从环境变量 ${DSN_ENV} 读取，不写在这个文件里。`,
    "[[sources]]",
    'id = "default"',
    `dsn = "\${${DSN_ENV}}"`,
    "connection_timeout = 20",
    "query_timeout = 30",
    "",
    "[[tools]]",
    'name = "execute_sql"',
    'source = "default"',
    `readonly = ${readonly}`,
    `max_rows = ${maxRows}`,
    "",
    "[[tools]]",
    'name = "search_objects"',
    'source = "default"',
    "",
    "[[tools]]",
    'name = "explain_sql"',
    'source = "default"',
    "",
    "[[tools]]",
    'name = "health_check"',
    'source = "default"',
    "",
  ].join("\n");
}

export function configPath(dataRoot) {
  return join(dataRoot, CONFIG_NAME);
}

export function writeConfig(dataRoot, settings) {
  const target = configPath(dataRoot);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, renderToml(settings), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, target);
  chmodSync(target, 0o600);
  return target;
}

export function buildServerArgs(tomlPath) {
  return ["--transport", "stdio", "--config", tomlPath];
}

export function buildChildEnv(env = process.env, dsn) {
  const out = {};
  for (const key of BASE_ENV_KEYS) if (env[key] !== undefined) out[key] = env[key];
  if (typeof dsn === "string" && dsn) out[DSN_ENV] = dsn;
  return out;
}

export function buildInstallEnv(env = process.env, cacheDir) {
  const out = buildChildEnv(env);
  out.NODE_ENV = "production";
  out.npm_config_cache = cacheDir;
  out.npm_config_loglevel = "error";
  out.npm_config_fund = "false";
  out.npm_config_audit = "false";
  out.npm_config_update_notifier = "false";
  out.npm_config_progress = "false";
  out.npm_config_ignore_scripts = "true";
  return out;
}

export function resolveNpmCli(execPath = process.execPath, platform = process.platform, exists = existsSync) {
  const nodeDir = dirname(execPath);
  const candidates = platform === "win32"
    ? [
      join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
      join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    ]
    : [
      join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
      join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    ];
  for (const candidate of candidates) {
    if (exists(candidate)) return resolve(candidate);
  }
  throw new Error(`没找到 Node 自带的 npm（npm-cli.js，找过 ${candidates.join("、")}）。请确认本机 Node 安装完整，或改用带 npm 的 Node 发行版。`);
}

export function npmCiSpec(execPath = process.execPath, platform = process.platform) {
  return { command: execPath, args: [resolveNpmCli(execPath, platform), ...npmArgs], shell: false };
}

export function npmCi({ installDir, env }) {
  const spec = npmCiSpec();
  const result = spawnSync(spec.command, spec.args, {
    cwd: installDir,
    env,
    encoding: "utf8",
    timeout: 240_000,
    windowsHide: true,
    shell: false,
  });
  if (result.error) throw new Error(`安装 ${PACKAGE}@${VERSION} 失败：${result.error.message}`);
  if (result.status !== 0) {
    const tail = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim().split("\n").slice(-6).join("\n");
    throw new Error(`安装 ${PACKAGE}@${VERSION} 失败（npm ci 退出码 ${result.status}）。${tail ? `\n${tail}` : ""}`);
  }
}

export function pinnedLockDigest(pinnedDir = PINNED_DIR) {
  return createHash("sha512").update(readFileSync(join(pinnedDir, "package-lock.json"))).digest("hex");
}

function readMarker(markerPath) {
  try {
    return JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    return undefined;
  }
}

export function resolveEntry(installDir, packageName = PACKAGE, version = VERSION, binName = BIN_NAME) {
  const packageDir = join(installDir, "node_modules", ...packageName.split("/"));
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  } catch (error) {
    throw new Error(`安装目录里没有 ${packageName} 的清单：${error instanceof Error ? error.message : String(error)}`);
  }
  if (manifest.name !== packageName) throw new Error(`安装目录里的包是 ${manifest.name}，不是 ${packageName}，已停止启动。`);
  if (manifest.version !== version) throw new Error(`安装目录里 ${packageName} 的版本是 ${manifest.version}，不是锁定的 ${version}，已停止启动。`);
  const relative = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[binName];
  if (typeof relative !== "string" || !relative.trim()) throw new Error(`${packageName} 的清单里没有 ${binName} 入口。`);
  const root = resolve(packageDir);
  const entry = resolve(root, relative);
  if (entry !== root && !entry.startsWith(`${root}${sep}`)) throw new Error("入口文件超出包目录，已停止启动。");
  if (!existsSync(entry)) throw new Error(`找不到 ${packageName} 的入口文件：${entry}`);
  return entry;
}

export function isInstalled(paths, options = {}) {
  const { packageName = PACKAGE, version = VERSION, binName = BIN_NAME, pinnedDir = PINNED_DIR } = options;
  const marker = readMarker(paths.markerPath);
  if (!marker || marker.package !== packageName || marker.version !== version) return false;
  if (marker.lockDigest !== pinnedLockDigest(pinnedDir)) return false;
  try {
    return existsSync(resolveEntry(paths.installDir, packageName, version, binName));
  } catch {
    return false;
  }
}

export function installPaths(dataRoot) {
  const installDir = join(dataRoot, `pkg-${VERSION}`);
  return {
    dataRoot,
    installDir,
    markerPath: join(installDir, ".hob-install.json"),
    lockPath: join(dataRoot, `.pkg-${VERSION}.lock`),
    cacheDir: join(dataRoot, ".npm-cache"),
  };
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function acquireLock(lockPath, waitMs = 150_000) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const handle = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(handle, `${process.pid}\n`);
      } finally {
        closeSync(handle);
      }
      return () => rmSync(lockPath, { force: true });
    } catch (error) {
      if (error?.code !== "EEXIST") throw new Error(`无法创建安装锁 ${lockPath}：${error instanceof Error ? error.message : String(error)}`);
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 600_000) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) throw new Error("另一个连接正在安装依赖，等了 150 秒还没好。稍后在 Hob 里重新启用这个插件再试。");
      sleep(500);
    }
  }
}

export function ensureInstalled(options = {}) {
  const {
    dataRoot,
    pinnedDir = PINNED_DIR,
    packageName = PACKAGE,
    version = VERSION,
    binName = BIN_NAME,
    runNpm = npmCi,
    hostEnv = process.env,
    log = (line) => process.stderr.write(`${line}\n`),
  } = options;
  if (!dataRoot) throw new Error("缺少插件数据目录。");
  const paths = installPaths(dataRoot);
  const checks = { packageName, version, binName, pinnedDir };
  if (isInstalled(paths, checks)) {
    return { installDir: paths.installDir, entry: resolveEntry(paths.installDir, packageName, version, binName), installedNow: false };
  }
  mkdirSync(paths.installDir, { recursive: true });
  mkdirSync(paths.cacheDir, { recursive: true });
  const release = acquireLock(paths.lockPath);
  try {
    if (isInstalled(paths, checks)) {
      return { installDir: paths.installDir, entry: resolveEntry(paths.installDir, packageName, version, binName), installedNow: false };
    }
    rmSync(paths.markerPath, { force: true });
    copyFileSync(join(pinnedDir, "package.json"), join(paths.installDir, "package.json"));
    copyFileSync(join(pinnedDir, "package-lock.json"), join(paths.installDir, "package-lock.json"));
    log(`首次启动：正在按锁文件安装 ${packageName}@${version}，装好之后不再重复安装。`);
    runNpm({ installDir: paths.installDir, env: buildInstallEnv(hostEnv, paths.cacheDir) });
    const entry = resolveEntry(paths.installDir, packageName, version, binName);
    writeFileSync(
      paths.markerPath,
      `${JSON.stringify({ package: packageName, version, lockDigest: pinnedLockDigest(pinnedDir), installedAt: new Date().toISOString() }, null, 2)}\n`,
      { mode: 0o600 },
    );
    return { installDir: paths.installDir, entry, installedNow: true };
  } finally {
    release();
  }
}

export function forwardSignals(child) {
  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
}

export function main(env = process.env) {
  assertNodeVersion(MIN_NODE, process.versions.node);
  const dataRoot = dataRootFromEnv(env);
  const settings = readSettings(env);
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const { entry } = ensureInstalled({ dataRoot, hostEnv: env });
  const tomlPath = writeConfig(dataRoot, settings);
  const child = spawn(process.execPath, [entry, ...buildServerArgs(tomlPath)], {
    cwd: dataRoot,
    env: buildChildEnv(env, settings.dsn),
    stdio: "inherit",
    shell: false,
    windowsHide: true,
  });
  forwardSignals(child);
  child.on("error", (error) => {
    process.stderr.write(`启动 ${PACKAGE} 失败：${error.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    process.exit(signal ? 1 : code ?? 0);
  });
  return child;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
