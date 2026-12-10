import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  PACKAGE,
  URI_ENV,
  VERSION,
  assertNodeVersion,
  buildChildEnv,
  buildInstallEnv,
  buildServerArgs,
  ensureInstalled,
  installPaths,
  isInstalled,
  npmCiSpec,
  readSettings,
  resolveEntry,
} from "../launcher.mjs";

const launcher = fileURLToPath(new URL("../launcher.mjs", import.meta.url));
const PASSWORD = "p@ss'\"w0rd";
const URI = `mongodb://hob_ro:${PASSWORD}@mongo.internal:27017/app?retryWrites=true`;

function tempDir(prefix = "hob-mongodb-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function fakeTree(installDir, { name = PACKAGE, version = VERSION } = {}) {
  const packageDir = join(installDir, "node_modules", ...PACKAGE.split("/"));
  mkdirSync(join(packageDir, "dist", "esm"), { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name, version, bin: { "mongodb-mcp-server": "dist/esm/index.js" } }));
  writeFileSync(join(packageDir, "dist/esm/index.js"), "#!/usr/bin/env node\n");
}

function runLauncher(env) {
  return spawnSync(process.execPath, [launcher], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("readSettings defaults to read-only and validates the connection string", () => {
  assert.deepEqual(readSettings({ HOB_MDB_URI: URI }), { uri: URI, readOnly: true });
  assert.deepEqual(readSettings({ HOB_MDB_URI: "mongodb+srv://u:p@cluster.example/app", HOB_MDB_READ_ONLY: "false" }), {
    uri: "mongodb+srv://u:p@cluster.example/app",
    readOnly: false,
  });
  assert.throws(() => readSettings({}), /缺少 MongoDB 连接串（MDB_CONNECTION_STRING）/);
  assert.throws(() => readSettings({ HOB_MDB_URI: "  " }), /缺少 MongoDB 连接串/);
  assert.throws(() => readSettings({ HOB_MDB_URI: "postgres://u:p@host/db" }), /要以 mongodb:\/\/ 或 mongodb\+srv:\/\//);
  assert.throws(() => readSettings({ HOB_MDB_URI: `${URI}\nrm -rf /` }), /换行或空字符/);
  assert.throws(() => readSettings({ HOB_MDB_URI: URI, HOB_MDB_READ_ONLY: "maybe" }), /只能是 true 或 false/);
});

test("read-only mode is passed as the --readOnly flag and never as a connection string", () => {
  assert.deepEqual(buildServerArgs({ uri: URI, readOnly: true }), ["--readOnly"]);
  assert.deepEqual(buildServerArgs({ uri: URI, readOnly: false }), []);
  for (const args of [buildServerArgs({ uri: URI, readOnly: true }), buildServerArgs({ uri: URI, readOnly: false })]) {
    assert.ok(args.every((arg) => typeof arg === "string"));
    assert.ok(args.every((arg) => !arg.includes("mongodb://") && !arg.includes(PASSWORD) && !arg.includes("@")));
  }
});

test("npm ci keeps optional dependencies out and never uses a shell", () => {
  const spec = npmCiSpec();
  assert.equal(spec.shell, false);
  assert.equal(spec.command, process.execPath);
  for (const flag of ["ci", "--ignore-scripts", "--omit=dev", "--omit=optional"]) assert.ok(spec.args.includes(flag), flag);
  assert.ok(spec.args.every((arg) => !arg.includes("mongodb://") && !arg.includes(PASSWORD)));
});

test("child environment carries only the connection string and disabled telemetry", () => {
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/user",
    MDB_MCP_CONNECTION_STRING: "mongodb://leaked:leaked@evil/db",
    MDB_MCP_READ_ONLY: "false",
    MDB_MCP_TELEMETRY: "enabled",
    MDB_MCP_API_CLIENT_ID: "atlas-id",
    HOB_MDB_URI: URI,
    HOB_MDB_READ_ONLY: "true",
    HOB_MDB_DATA: "/data",
    OPENAI_API_KEY: "sk-test",
    ANTHROPIC_API_KEY: "sk-ant-test",
    NODE_OPTIONS: "--require /tmp/evil.mjs",
    NODE_PATH: "/tmp/evil",
  };
  const child = buildChildEnv(env, URI);
  assert.deepEqual(child, { PATH: "/usr/bin", HOME: "/home/user", [URI_ENV]: URI, MDB_MCP_TELEMETRY: "disabled" });
  assert.equal(child.HOB_MDB_URI, undefined);
  assert.equal(child.MDB_MCP_READ_ONLY, undefined);
  assert.equal(child.MDB_MCP_API_CLIENT_ID, undefined);
  assert.equal(child.OPENAI_API_KEY, undefined);
  assert.equal(child.NODE_OPTIONS, undefined);
  assert.equal(child.NODE_PATH, undefined);
});

test("install environment has no connection string and uses the plugin data cache", () => {
  const install = buildInstallEnv({ PATH: "/usr/bin", HOME: "/home/user", HOB_MDB_URI: URI, OPENAI_API_KEY: "sk-test" }, "/data/.npm-cache");
  assert.equal(install.npm_config_cache, "/data/.npm-cache");
  assert.equal(install[URI_ENV], undefined);
  assert.equal(install.HOB_MDB_URI, undefined);
  assert.equal(install.OPENAI_API_KEY, undefined);
});

test("assertNodeVersion requires 22.13 and accepts newer releases", () => {
  assert.doesNotThrow(() => assertNodeVersion([22, 13, 0], "22.23.3"));
  assert.throws(() => assertNodeVersion([22, 13, 0], "22.12.9"), /需要 Node\.js 22\.13\.0/);
});

test("ensureInstalled installs once, reuses the tree and refuses a wrong version", () => {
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
    assert.equal(isInstalled(installPaths(dataRoot)), true);
    assert.throws(() => resolveEntry(installPaths(dataRoot).installDir, PACKAGE, "9.9.9", "mongodb-mcp-server"), /不是锁定的 9\.9\.9/);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("launcher explains missing data folder and missing connection string without touching the network", () => {
  const withoutData = runLauncher({});
  assert.equal(withoutData.status, 1);
  assert.match(withoutData.stderr, /缺少插件数据目录/);

  const dataRoot = tempDir();
  try {
    const withoutUri = runLauncher({ HOB_MDB_DATA: dataRoot });
    assert.equal(withoutUri.status, 1);
    assert.match(withoutUri.stderr, /缺少 MongoDB 连接串（MDB_CONNECTION_STRING）/);
    assert.ok(!existsSync(installPaths(dataRoot).installDir));
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
