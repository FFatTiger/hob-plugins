// 把锁定的 @playwright/mcp 依赖树装进插件数据目录，再用干净环境启动上游的 MCP 服务。
// 只按包名和精确版本安装 pinned/ 里的锁文件，不读网络上的最新版本，也不经过 shell。
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE = "@playwright/mcp";
export const VERSION = "0.0.86";
export const BIN_NAME = "playwright-mcp";
export const MIN_NODE = [20, 0, 0];
export const BROWSERS = Object.freeze(["chromium", "chrome", "firefox", "webkit", "msedge"]);

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url));
const PINNED_DIR = join(PLUGIN_ROOT, "pinned");

// 子进程只拿到这些基础环境变量：别的（宿主密钥、PLAYWRIGHT_MCP_*、HOB_*）一律不往下传。
const BASE_ENV_KEYS = [
  "PATH", "Path",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "TMPDIR", "TEMP", "TMP",
  "SystemRoot", "windir", "ComSpec", "PATHEXT",
  "LANG", "LC_ALL", "LANGUAGE",
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR",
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

export function parseBoolean(raw, fallback, label) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return fallback;
  if (["true", "1", "yes", "on"].includes(value)) return true;
  if (["false", "0", "no", "off"].includes(value)) return false;
  throw new Error(`${label}只能是 true 或 false，收到 ${JSON.stringify(String(raw))}。`);
}

export function readOptions(env = process.env) {
  const browser = String(env.HOB_PLAYWRIGHT_BROWSER ?? "").trim() || "chromium";
  if (!BROWSERS.includes(browser)) {
    throw new Error(`浏览器只能是 ${BROWSERS.join("、")}，收到 ${JSON.stringify(browser)}。到「插件 → Playwright」改一下再试。`);
  }
  const headless = parseBoolean(env.HOB_PLAYWRIGHT_HEADLESS, true, "无头模式");
  const viewport = String(env.HOB_PLAYWRIGHT_VIEWPORT ?? "").trim();
  if (viewport && !/^\d{3,4}x\d{3,4}$/.test(viewport)) {
    throw new Error(`视口大小要写成「宽x高」，例如 1280x720，收到 ${JSON.stringify(viewport)}。`);
  }
  return { browser, headless, viewport };
}

export function dataRootFromEnv(env = process.env) {
  const raw = String(env.HOB_PLAYWRIGHT_DATA ?? "").trim();
  if (!raw) {
    throw new Error("缺少插件数据目录（HOB_PLAYWRIGHT_DATA）。请在 Hob 里停用再启用这个插件，让宿主重新注入数据目录。");
  }
  return resolve(raw);
}

export function installPaths(dataRoot) {
  const installDir = join(dataRoot, `pkg-${VERSION}`);
  return {
    dataRoot,
    installDir,
    markerPath: join(installDir, ".hob-install.json"),
    lockPath: join(dataRoot, `.pkg-${VERSION}.lock`),
    cacheDir: join(dataRoot, ".npm-cache"),
    profileDir: join(dataRoot, "browser-profile"),
  };
}

export function buildServerArgs(options, paths) {
  const args = ["--browser", options.browser];
  if (options.headless) args.push("--headless");
  if (options.viewport) args.push("--viewport-size", options.viewport);
  args.push("--user-data-dir", paths.profileDir);
  return args;
}

export function buildChildEnv(env = process.env) {
  const out = {};
  for (const key of BASE_ENV_KEYS) if (env[key] !== undefined) out[key] = env[key];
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
  const options = readOptions(env);
  const { entry } = ensureInstalled({ dataRoot, hostEnv: env });
  const args = buildServerArgs(options, installPaths(dataRoot));
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: dataRoot,
    env: buildChildEnv(env),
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
