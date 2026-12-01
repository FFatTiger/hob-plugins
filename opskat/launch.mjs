// 启动本机 opsctl mcp 并透传 stdio（标准 MCP 协议含 elicitation 由 Hob 原生处理）。
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function isRunnableFile(filePath, platform = process.platform) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    if (!statSync(filePath).isFile()) return false;
  } catch {
    return false;
  }
  if (platform === "win32") return true;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveOpsctlBinary(env = process.env, platform = process.platform) {
  const configured = (env.OPSCTL_PATH || "").trim();
  if (configured) {
    if (isRunnableFile(configured, platform)) return configured;
    throw new Error(`指定的 opsctl 路径不存在或不可执行：${configured}`);
  }

  const names = platform === "win32" ? ["opsctl.exe", "opsctl.cmd", "opsctl.bat", "opsctl"] : ["opsctl"];
  const pathDirs = (env.PATH || env.Path || "").split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isRunnableFile(candidate, platform)) return candidate;
    }
  }

  const home = homedir();
  const fallbacks = platform === "win32"
    ? [
      ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "opskat", "opsctl.exe"), join(env.LOCALAPPDATA, "OpsKat", "opsctl.exe"), join(env.LOCALAPPDATA, "Programs", "OpsKat", "opsctl.exe")] : []),
      join(home, ".opskat", "bin", "opsctl.exe"),
    ]
    : [
      join(home, ".opskat", "bin", "opsctl"),
      join(home, ".local", "bin", "opsctl"),
      "/opt/homebrew/bin/opsctl",
      "/usr/local/bin/opsctl",
      "/Applications/OpsKat.app/Contents/MacOS/opsctl",
    ];
  for (const candidate of fallbacks) {
    if (isRunnableFile(candidate, platform)) return candidate;
  }

  throw new Error("未在本机找到 opsctl，请先安装 OpsKat 并在插件设置中填写「opsctl 路径」或将其加入 PATH。");
}

export function buildOpsctlArgs(env = process.env) {
  const args = ["mcp"];
  const toolset = (env.OPSKAT_TOOLSET || "").trim();
  if (toolset) args.push("--toolset", toolset);

  const sessionId = (env.OPSKAT_SESSION_ID || "").trim();
  if (sessionId) args.push("--session", sessionId);

  const rawDirs = (env.OPSKAT_ALLOW_LOCAL_DIRS || "").trim();
  if (rawDirs) {
    for (const dir of rawDirs.split(/[\r\n,]+/).map((item) => item.trim()).filter(Boolean)) {
      args.push("--allow-local-dir", dir);
    }
  }
  return args;
}

function quoteCmdArg(value) {
  const str = String(value);
  if (/[\r\n%]/.test(str)) {
    throw new Error("Windows .cmd/.bat 启动参数不能包含换行或百分号");
  }
  if (!str) return '""';
  if (!/[\s"&|<>^()!%]/.test(str)) return str;
  return `"${str.replace(/"/g, '""')}"`;
}

export function buildSpawnSpec(binary, args, env = process.env, platform = process.platform) {
  const isJsScript = binary.endsWith(".mjs") || binary.endsWith(".js");
  if (isJsScript) {
    return { command: process.execPath, args: [binary, ...args], windowsVerbatimArguments: false };
  }
  if (platform === "win32" && /\.(cmd|bat)$/i.test(binary)) {
    // Node.js 22+ 在 Windows 上直接 spawn .cmd/.bat 会抛 EINVAL，改由 cmd.exe /d /s /c 显式启动。
    const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
    const cmdLine = [binary, ...args].map(quoteCmdArg).join(" ");
    return { command: comspec, args: ["/d", "/v:off", "/s", "/c", `"${cmdLine}"`], windowsVerbatimArguments: true };
  }
  return { command: binary, args, windowsVerbatimArguments: false };
}

export function launch(env = process.env) {
  const binary = resolveOpsctlBinary(env);
  const args = buildOpsctlArgs(env);
  const childEnv = { ...env };
  for (const key of ["OPSCTL_PATH", "OPSKAT_TOOLSET", "OPSKAT_SESSION_ID", "OPSKAT_ALLOW_LOCAL_DIRS"]) {
    delete childEnv[key];
  }

  const spec = buildSpawnSpec(binary, args, childEnv);
  const child = spawn(spec.command, spec.args, {
    env: childEnv,
    stdio: "inherit",
    windowsHide: true,
    ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });

  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);

  child.on("error", (error) => {
    process.stderr.write(`启动 opsctl 失败：${error.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (signal) process.exit(1);
    process.exit(code ?? 0);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    launch();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
