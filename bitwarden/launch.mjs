// 登录并解锁 Bitwarden，启动常驻的 bw serve（通过匿名已连接 unix socket fd 通信），再在同一进程运行本插件的 MCP 服务。
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const VERSIONS = { "@bitwarden/cli": "2026.11.0", "@modelcontextprotocol/sdk": "1.32.2" };

function sanitizeReason(raw, hidden = []) {
  const lines = String(raw || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("at ") && !line.startsWith("node:"));
  let reason = lines.slice(-2).join(" ");
  for (const value of hidden) {
    if (value) reason = reason.split(String(value)).join("[已隐藏]");
  }
  return reason;
}

/**
 * 通过临时 0700 目录里的 0600 unix socket 完成一次连接握手并立刻删除路径，
 * 得到一对只属于父子进程的已连接 socket，传给 bw serve 的 fd+connected://3。
 */
export async function createServeConnection(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bw-"));
  chmodSync(dir, 0o700);
  const socketPath = join(dir, "s");
  const server = createServer();
  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(socketPath, resolveListen);
    });
    chmodSync(socketPath, 0o600);
    if (options.onListening) await options.onListening({ dir, socketPath });
    const accepted = new Promise((resolveConn, rejectConn) => {
      server.once("connection", resolveConn);
      server.once("error", rejectConn);
    });
    const clientSocket = await new Promise((resolveClient, rejectClient) => {
      const sock = connect(socketPath, () => resolveClient(sock));
      sock.once("error", rejectClient);
    });
    const serverSocket = await accepted;
    return { clientSocket, serverSocket };
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function collectTail(stream, maxLines = 20) {
  const lines = [];
  let buffer = "";
  let closed = false;
  let resolveClose;
  const done = new Promise((resolveDone) => { resolveClose = resolveDone; });
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const parts = buffer.split("\n");
    buffer = parts.pop() || "";
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed) {
        lines.push(trimmed);
        if (lines.length > maxLines) lines.shift();
      }
    }
  });
  stream.once("close", () => {
    if (buffer.trim()) {
      lines.push(buffer.trim());
      if (lines.length > maxLines) lines.shift();
    }
    closed = true;
    resolveClose();
  });
  return {
    text: () => lines.join("\n"),
    waitClosed: (ms = 150) => closed ? Promise.resolve() : Promise.race([done, new Promise((r) => setTimeout(r, ms).unref())]),
  };
}

async function waitForServeReady(child, client, stderrTail, secrets, timeoutMs = 30000) {
  const exitPromise = new Promise((resolveExit) => {
    child.once("error", (error) => resolveExit({ error }));
    child.once("exit", async (code, signal) => {
      await stderrTail.waitClosed();
      resolveExit({ code, signal });
    });
  });

  let timer;
  const timeoutPromise = new Promise((_, rejectTimeout) => {
    timer = setTimeout(() => rejectTimeout(new Error("等待 Bitwarden serve 启动超时")), timeoutMs);
    timer.unref();
  });

  try {
    const status = await Promise.race([
      client.request("GET", "/status"),
      exitPromise.then(({ code, signal, error }) => {
        if (error) throw error;
        const reason = sanitizeReason(stderrTail.text(), secrets);
        throw new Error(reason || `进程提前退出（${signal ? `信号 ${signal}` : `退出码 ${code}`}）`);
      }),
      timeoutPromise,
    ]);
    const state = status?.template?.status;
    if (state === "unauthenticated" || state === "locked") {
      throw new Error(`Bitwarden serve 状态异常：${state}`);
    }
  } catch (error) {
    // 若子进程刚退出但 client.request 先报错，等一小会儿拿全 stderr
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 80).unref())]);
    } else {
      await stderrTail.waitClosed();
    }
    const reason = sanitizeReason(stderrTail.text(), secrets) || sanitizeReason(error?.message, secrets) || "未知错误";
    throw new Error(`启动 Bitwarden serve 失败：${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const initialPpid = process.ppid;
  let shuttingDown = false;
  let child = null;
  let clientSocket = null;
  let parentWatchdog = null;

  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (parentWatchdog) clearInterval(parentWatchdog);
    if (clientSocket) clientSocket.destroy();
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGTERM"); } catch {}
      await new Promise((resolveKill) => {
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          resolveKill();
        }, 500);
        timer.unref();
        child.once("exit", () => {
          clearTimeout(timer);
          resolveKill();
        });
      });
    }
    process.exit(exitCode);
  };

  const parentGone = () => {
    if (process.ppid !== initialPpid) return true;
    if (initialPpid > 1) {
      try { process.kill(initialPpid, 0); }
      catch (error) { if (error?.code === "ESRCH") return true; }
    }
    return false;
  };
  parentWatchdog = setInterval(() => {
    if (parentGone()) void shutdown(0);
  }, 300);
  parentWatchdog.unref();

  process.on("SIGINT", () => { void shutdown(0); });
  process.on("SIGTERM", () => { void shutdown(0); });
  process.stdin.once("end", () => { void shutdown(0); });
  process.stdin.once("close", () => { void shutdown(0); });
  process.stdin.once("error", () => { void shutdown(0); });
  process.on("exit", () => {
    if (clientSocket) clientSocket.destroy();
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGTERM"); } catch {}
    }
  });

  const { BW_DATA, BW_SERVER, BW_CLIENTID, BW_CLIENTSECRET, BW_PASSWORD, BW_CLI_PATH: externalCli, BW_MCP_SDK_ROOT: externalSdk } = process.env;
  const prefix = join(BW_DATA, "node");
  const bin = (name) => join(prefix, "node_modules", ".bin", name);
  const fail = (message) => { console.error(message); process.exit(1); };
  // 测试可以外借一个 bw（比如假实现）和一份装好的 MCP SDK：给了就不安装、不覆盖
  const bwBin = externalCli || bin("bw");
  const sdkRoot = externalSdk || prefix;
  const needCli = !externalCli && !existsSync(bin("bw"));
  const needSdk = !externalSdk && !existsSync(join(prefix, "node_modules", "@modelcontextprotocol", "sdk", "package.json"));
  if (needCli || needSdk) {
    mkdirSync(prefix, { recursive: true });
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    try {
      execFileSync(npm, ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--omit=dev", ...Object.entries(VERSIONS).filter(([name]) => (name === "@bitwarden/cli" ? needCli : needSdk)).map(([n, v]) => `${n}@${v}`)], { stdio: ["ignore", "ignore", "inherit"] });
    } catch { fail("安装 Bitwarden 命令行和 MCP 服务失败，看上面 npm 的输出"); }
  }

  // 只把 bw 需要的变量交给它；主密码只在解锁那一步通过环境变量给
  const base = { ...process.env, BITWARDENCLI_APPDATA_DIR: join(BW_DATA, "bw") };
  for (const key of ["BW_SERVER", "BW_CLIENTID", "BW_CLIENTSECRET", "BW_PASSWORD", "BW_DATA", "BW_CLI_PATH", "BW_MCP_SDK_ROOT", "BW_DEFAULT_URI_MATCH", "BW_SESSION"]) delete base[key];
  const secrets = [BW_PASSWORD, BW_CLIENTSECRET];
  // 外来的 bw 如果是个 .mjs 脚本，用 node 跑它
  const bw = (args, env = {}) => execFileSync(bwBin.endsWith(".mjs") ? process.execPath : bwBin, bwBin.endsWith(".mjs") ? [bwBin, ...args] : args, { env: { ...base, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const run = (args, env, what) => {
    try { return bw(args, env); }
    catch (error) {
      const reason = sanitizeReason(error.stderr || error.message, secrets);
      fail(`${what}失败：${reason}`);
    }
  };

  const server = (BW_SERVER || "https://vault.bitwarden.com").replace(/\/+$/, "");
  let status = JSON.parse(run(["status"], {}, "读取 Bitwarden 状态"));
  if (status.status !== "unauthenticated" && (status.serverUrl || "https://vault.bitwarden.com").replace(/\/+$/, "") !== server) {
    run(["logout"], {}, "退出原来的服务器");
    status = { status: "unauthenticated" };
  }
  if (status.status === "unauthenticated") {
    run(["config", "server", server], {}, "设置服务器地址");
    run(["login", "--apikey"], { BW_CLIENTID, BW_CLIENTSECRET }, "用 API 密钥登录");
  }
  const session = run(["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], { BW_PASSWORD }, "用主密码解锁");
  secrets.push(session);

  for (const key of ["BW_SERVER", "BW_CLIENTID", "BW_CLIENTSECRET", "BW_PASSWORD", "BW_DATA", "BW_CLI_PATH", "BW_MCP_SDK_ROOT", "BW_SESSION"]) delete process.env[key];
  process.env.BW_MCP_SDK_ROOT = sdkRoot;

  let serverSocket;
  ({ clientSocket, serverSocket } = await createServeConnection());
  clientSocket.on("error", () => {});
  const command = bwBin.endsWith(".mjs") ? process.execPath : bwBin;
  const commandArgs = [...(bwBin.endsWith(".mjs") ? [bwBin] : []), "serve", "--hostname", "fd+connected://3"];
  try {
    child = spawn(command, commandArgs, {
      env: { ...base, BW_SESSION: session },
      stdio: ["ignore", "pipe", "pipe", serverSocket._handle.fd],
    });
  } catch (error) {
    serverSocket.destroy();
    clientSocket.destroy();
    fail(`启动 Bitwarden serve 失败：${sanitizeReason(error?.message, secrets)}`);
  }
  serverSocket.destroy();
  child.stdout.resume();
  const stderrTail = collectTail(child.stderr);

  const { createServeClient, startServer } = await import("./server.mjs");
  const client = createServeClient({ clientSocket, secrets });

  try {
    await waitForServeReady(child, client, stderrTail, secrets);
  } catch (error) {
    clientSocket.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGTERM"); } catch {}
    }
    fail(error.message);
  }

  child.once("exit", async (code, signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await stderrTail.waitClosed();
    const reason = sanitizeReason(stderrTail.text(), secrets);
    console.error(`Bitwarden serve 意外退出（${signal ? `信号 ${signal}` : `退出码 ${code}`}）${reason ? `：${reason}` : ""}`);
    clientSocket.destroy();
    process.exit(1);
  });

  clientSocket.once("close", () => {
    if (shuttingDown) return;
    const timer = setTimeout(() => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.error("Bitwarden serve 连接已断开");
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch {}
      }
      process.exit(1);
    }, 100);
    timer.unref();
  });

  try {
    await startServer({ client, sdkRoot });
  } catch (error) {
    console.error(`Bitwarden MCP 服务失败：${sanitizeReason(error?.message, secrets)}`);
    await shutdown(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
