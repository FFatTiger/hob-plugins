import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BROWSERS,
  PACKAGE,
  VERSION,
  assertNodeVersion,
  buildChildEnv,
  buildInstallEnv,
  buildServerArgs,
  ensureInstalled,
  installPaths,
  isInstalled,
  npmCiSpec,
  parseBoolean,
  readOptions,
  resolveEntry,
  resolveNpmCli,
} from "../launcher.mjs";

const launcher = fileURLToPath(new URL("../launcher.mjs", import.meta.url));

function tempDir(prefix = "hob-playwright-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 在安装目录里造一份假的依赖树，代替真的 npm ci。 */
function fakeTree(installDir, { name = PACKAGE, dirName = PACKAGE, version = VERSION, bin = "cli.js" } = {}) {
  const packageDir = join(installDir, "node_modules", ...dirName.split("/"));
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name, version, bin: { "playwright-mcp": bin } }));
  writeFileSync(join(packageDir, bin), "#!/usr/bin/env node\n");
}

function runLauncher(env) {
  return spawnSync(process.execPath, [launcher], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("readOptions defaults to chromium, headless and no viewport", () => {
  assert.deepEqual(readOptions({}), { browser: "chromium", headless: true, viewport: "" });
  assert.deepEqual(readOptions({ HOB_PLAYWRIGHT_BROWSER: " chrome ", HOB_PLAYWRIGHT_HEADLESS: "false", HOB_PLAYWRIGHT_VIEWPORT: " 1280x720 " }), {
    browser: "chrome",
    headless: false,
    viewport: "1280x720",
  });
  assert.deepEqual(BROWSERS, ["chromium", "chrome", "firefox", "webkit", "msedge"]);
});

test("readOptions rejects anything that is not a known browser, boolean or viewport size", () => {
  assert.throws(() => readOptions({ HOB_PLAYWRIGHT_BROWSER: "chromium; rm -rf /" }), /浏览器只能是/);
  assert.throws(() => readOptions({ HOB_PLAYWRIGHT_BROWSER: "chromium\n--headless" }), /浏览器只能是/);
  assert.throws(() => readOptions({ HOB_PLAYWRIGHT_VIEWPORT: "1280x720; touch /tmp/x" }), /宽x高/);
  assert.throws(() => readOptions({ HOB_PLAYWRIGHT_VIEWPORT: "128x72" }), /宽x高/);
  assert.throws(() => readOptions({ HOB_PLAYWRIGHT_HEADLESS: "sure" }), /只能是 true 或 false/);
  assert.equal(parseBoolean("", true, "无头模式"), true);
  assert.equal(parseBoolean("false", true, "无头模式"), false);
});

test("buildServerArgs builds an argv array from validated options, never through a shell", () => {
  const paths = { profileDir: join("/data", "browser-profile") };
  assert.deepEqual(buildServerArgs({ browser: "chromium", headless: true, viewport: "" }, paths), [
    "--browser",
    "chromium",
    "--headless",
    "--user-data-dir",
    paths.profileDir,
  ]);
  const headed = buildServerArgs({ browser: "msedge", headless: false, viewport: "800x600" }, paths);
  assert.deepEqual(headed, ["--browser", "msedge", "--viewport-size", "800x600", "--user-data-dir", paths.profileDir]);
  assert.ok(headed.every((arg) => typeof arg === "string"));
  assert.ok(headed.every((arg) => !arg.includes(";") && !arg.includes("$(")));
});

test("npm ci spec uses the Node-bundled npm with an argv array and no shell", () => {
  const spec = npmCiSpec();
  assert.equal(spec.command, process.execPath);
  assert.equal(spec.shell, false);
  assert.ok(spec.args[0].endsWith("npm-cli.js"), spec.args[0]);
  for (const flag of ["ci", "--ignore-scripts", "--omit=dev", "--omit=optional"]) assert.ok(spec.args.includes(flag), flag);
  assert.ok(spec.args.every((arg) => typeof arg === "string"));
});

test("resolveNpmCli picks an existing candidate and explains when npm is missing", () => {
  const execPath = join("/opt", "node", "bin", "node");
  const found = resolveNpmCli(execPath, "linux", (candidate) => candidate === join("/opt", "node", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  assert.equal(found, join("/opt", "node", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  assert.throws(() => resolveNpmCli(execPath, "linux", () => false), /没找到 Node 自带的 npm/);
});

test("buildChildEnv keeps only the base environment and drops secrets, NODE_OPTIONS and plugin variables", () => {
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/user",
    LANG: "zh_CN.UTF-8",
    DISPLAY: ":0",
    NODE_OPTIONS: "--require /tmp/evil.mjs",
    NODE_PATH: "/tmp/evil",
    OPENAI_API_KEY: "host-value",
    ANTHROPIC_API_KEY: "host-value-2",
    GOOGLE_APPLICATION_CREDENTIALS: "/home/user/key.json",
    HOB_PLAYWRIGHT_DATA: "/data",
    HOB_PLAYWRIGHT_BROWSER: "chromium",
    PLAYWRIGHT_MCP_HEADLESS: "false",
    PLAYWRIGHT_BROWSERS_PATH: "/tmp/browsers",
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    npm_config_registry: "https://evil.example",
  };
  const child = buildChildEnv(env);
  assert.deepEqual(child, { PATH: "/usr/bin", HOME: "/home/user", LANG: "zh_CN.UTF-8", DISPLAY: ":0" });
  for (const key of Object.keys(child)) assert.ok(!key.startsWith("HOB_") && !key.startsWith("PLAYWRIGHT_"), key);
});

test("buildInstallEnv adds the npm cache from the plugin data folder and no credentials", () => {
  const env = { PATH: "/usr/bin", HOME: "/home/user", OPENAI_API_KEY: "host-value", HOB_PLAYWRIGHT_DATA: "/data" };
  const install = buildInstallEnv(env, "/data/.npm-cache");
  assert.equal(install.npm_config_cache, "/data/.npm-cache");
  assert.equal(install.npm_config_ignore_scripts, "true");
  assert.equal(install.NODE_ENV, "production");
  assert.equal(install.OPENAI_API_KEY, undefined);
  assert.equal(install.HOB_PLAYWRIGHT_DATA, undefined);
});

test("assertNodeVersion accepts newer Node and refuses older ones with the required version", () => {
  assert.doesNotThrow(() => assertNodeVersion([20, 0, 0], "20.11.1"));
  assert.doesNotThrow(() => assertNodeVersion([20, 0, 0], "22.23.3"));
  assert.throws(() => assertNodeVersion([20, 0, 0], "18.19.0"), /需要 Node\.js 20\.0\.0/);
});

test("ensureInstalled installs once, reuses the tree and verifies name and exact version", () => {
  const dataRoot = tempDir();
  try {
    let runs = 0;
    const runNpm = ({ installDir }) => {
      runs += 1;
      fakeTree(installDir);
    };
    const first = ensureInstalled({ dataRoot, runNpm, log: () => {} });
    assert.equal(first.installedNow, true);
    assert.equal(runs, 1);
    assert.ok(existsSync(first.entry));
    const marker = JSON.parse(readFileSync(installPaths(dataRoot).markerPath, "utf8"));
    assert.equal(marker.package, PACKAGE);
    assert.equal(marker.version, VERSION);

    const second = ensureInstalled({ dataRoot, runNpm, log: () => {} });
    assert.equal(second.installedNow, false);
    assert.equal(runs, 1);
    assert.equal(second.entry, first.entry);
    assert.ok(isInstalled(installPaths(dataRoot)));

    const wrongVersion = tempDir();
    try {
      assert.throws(
        () => ensureInstalled({ dataRoot: wrongVersion, runNpm: ({ installDir }) => fakeTree(installDir, { version: "0.0.1" }), log: () => {} }),
        /不是锁定的 0\.0\.86/,
      );
      assert.equal(isInstalled(installPaths(wrongVersion)), false);
    } finally {
      rmSync(wrongVersion, { recursive: true, force: true });
    }

    const wrongName = tempDir();
    try {
      assert.throws(
        () => ensureInstalled({ dataRoot: wrongName, runNpm: ({ installDir }) => fakeTree(installDir, { name: "left-pad" }), log: () => {} }),
        /不是 @playwright\/mcp/,
      );
    } finally {
      rmSync(wrongName, { recursive: true, force: true });
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("resolveEntry refuses entries that escape the package folder", () => {
  const dataRoot = tempDir();
  try {
    const installDir = installPaths(dataRoot).installDir;
    const packageDir = join(installDir, "node_modules", "@playwright", "mcp");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: PACKAGE, version: VERSION, bin: { "playwright-mcp": "../../../outside.js" } }));
    assert.throws(() => resolveEntry(installDir), /超出包目录/);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("launcher exits with a clear message when the plugin data folder is missing", () => {
  const result = runLauncher({});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /缺少插件数据目录/);
  assert.equal(result.stdout, "");
});

test("launcher fails fast on a bad browser value before installing anything", () => {
  const dataRoot = tempDir();
  try {
    const result = runLauncher({ HOB_PLAYWRIGHT_DATA: dataRoot, HOB_PLAYWRIGHT_BROWSER: "chromium; echo pwned" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /浏览器只能是/);
    assert.ok(!existsSync(installPaths(dataRoot).installDir));
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
