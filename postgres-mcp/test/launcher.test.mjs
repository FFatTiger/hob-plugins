import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CONFIG_NAME,
  DSN_ENV,
  MAX_MAX_ROWS,
  PACKAGE,
  VERSION,
  assertNodeVersion,
  buildChildEnv,
  buildInstallEnv,
  buildServerArgs,
  configPath,
  ensureInstalled,
  installPaths,
  isInstalled,
  npmCiSpec,
  readSettings,
  renderToml,
  resolveEntry,
  writeConfig,
} from "../launcher.mjs";

const launcher = fileURLToPath(new URL("../launcher.mjs", import.meta.url));
const SECRET = "s3cr3t-p@ss'\"word";
const DSN = `postgres://hob_ro:${SECRET}@db.internal:5432/app`;
const DSN_HOST_FRAGMENT = "@db.internal";

function tempDir(prefix = "hob-postgres-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function fakeTree(installDir, { name = PACKAGE, version = VERSION, bin = "dist/index.js" } = {}) {
  const packageDir = join(installDir, "node_modules", ...PACKAGE.split("/"));
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name, version, bin: { dbhub: bin } }));
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  writeFileSync(join(packageDir, bin), "#!/usr/bin/env node\n");
}

function runLauncher(env) {
  return spawnSync(process.execPath, [launcher], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("readSettings defaults to the restricted read-only mode with 1000 rows", () => {
  assert.deepEqual(readSettings({ HOB_PG_DSN: DSN }), { dsn: DSN, accessMode: "restricted", maxRows: 1000 });
  assert.deepEqual(readSettings({ HOB_PG_DSN: DSN, HOB_PG_ACCESS_MODE: "unrestricted", HOB_PG_MAX_ROWS: "250" }), {
    dsn: DSN,
    accessMode: "unrestricted",
    maxRows: 250,
  });
  assert.throws(() => readSettings({}), /缺少数据库连接串（DATABASE_URI）/);
  assert.throws(() => readSettings({ HOB_PG_DSN: "   " }), /缺少数据库连接串/);
  assert.throws(() => readSettings({ HOB_PG_DSN: "postgres://x\nrm -rf /" }), /换行或空字符/);
  assert.throws(() => readSettings({ HOB_PG_DSN: DSN, HOB_PG_ACCESS_MODE: "write" }), /访问模式只能是/);
  assert.throws(() => readSettings({ HOB_PG_DSN: DSN, HOB_PG_MAX_ROWS: "0" }), /1 到 10000/);
  assert.throws(() => readSettings({ HOB_PG_DSN: DSN, HOB_PG_MAX_ROWS: String(MAX_MAX_ROWS + 1) }), /1 到 10000/);
  assert.throws(() => readSettings({ HOB_PG_DSN: DSN, HOB_PG_MAX_ROWS: "1.5" }), /1 到 10000/);
});

test("generated TOML references the environment variable and never contains the password", () => {
  const restricted = renderToml({ accessMode: "restricted", maxRows: 1000 });
  assert.match(restricted, /^\[\[sources\]\]$/m);
  assert.match(restricted, /^id = "default"$/m);
  assert.match(restricted, new RegExp(`^dsn = "\\$\\{${DSN_ENV}\\}"$`, "m"));
  assert.match(restricted, /^readonly = true$/m);
  assert.match(restricted, /^max_rows = 1000$/m);
  assert.match(restricted, /^query_timeout = 30$/m);
  for (const tool of ["execute_sql", "search_objects", "explain_sql", "health_check"]) {
    assert.match(restricted, new RegExp(`^name = "${tool}"$`, "m"), tool);
  }
  assert.equal((restricted.match(/^\[\[tools\]\]$/gm) ?? []).length, 4);
  assert.ok(!restricted.includes("postgres://"));
  assert.ok(!restricted.includes(SECRET));
  assert.ok(!restricted.includes(DSN_HOST_FRAGMENT), "TOML must not embed the raw DSN value");

  const unrestricted = renderToml({ accessMode: "unrestricted", maxRows: 42 });
  assert.match(unrestricted, /^readonly = false$/m);
  assert.match(unrestricted, /^max_rows = 42$/m);
  assert.throws(() => renderToml({ accessMode: "readwrite" }), /访问模式/);
});

test("writeConfig writes a 0600 file with the current settings every time", () => {
  const dataRoot = tempDir();
  try {
    const path = writeConfig(dataRoot, { accessMode: "restricted", maxRows: 1000 });
    assert.equal(path, configPath(dataRoot));
    assert.equal(path, join(dataRoot, CONFIG_NAME));
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.match(readFileSync(path, "utf8"), /readonly = true/);
    writeConfig(dataRoot, { accessMode: "unrestricted", maxRows: 5 });
    const updated = readFileSync(path, "utf8");
    assert.match(updated, /readonly = false/);
    assert.match(updated, /max_rows = 5/);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("server argv carries no connection string and is spawned without a shell", () => {
  const args = buildServerArgs(join("/data", CONFIG_NAME));
  assert.deepEqual(args, ["--transport", "stdio", "--config", join("/data", CONFIG_NAME)]);
  assert.ok(args.every((arg) => !arg.includes("postgres://") && !arg.includes(SECRET) && !arg.includes("@")));
  const spec = npmCiSpec();
  assert.equal(spec.shell, false);
  assert.ok(spec.args.every((arg) => !arg.includes("postgres://") && !arg.includes(SECRET)));
  assert.ok(spec.args.includes("--omit=optional") && spec.args.includes("--ignore-scripts"));
});

test("child environment drops DBHub's own settings, HOB_ variables and model keys, and injects only the DSN", () => {
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/user",
    DSN: DSN,
    ID: "other",
    DB_TYPE: "postgres",
    DB_HOST: "evil.internal",
    TRANSPORT: "http",
    PORT: "8080",
    READONLY: "false",
    MAX_ROWS: "999999",
    DSN_ENV: "should-not-be-used",
    HOB_DBHUB_DSN: "postgres://leaked:leaked@evil/db",
    HOB_PG_DSN: DSN,
    HOB_PG_ACCESS_MODE: "unrestricted",
    HOB_PG_DATA: "/data",
    OPENAI_API_KEY: "sk-test",
    ANTHROPIC_API_KEY: "sk-ant-test",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    NODE_OPTIONS: "--require /tmp/evil.mjs",
  };
  const child = buildChildEnv(env, DSN);
  assert.deepEqual(child, { PATH: "/usr/bin", HOME: "/home/user", [DSN_ENV]: DSN });
  assert.equal(child.DSN, undefined);
  assert.equal(child.TRANSPORT, undefined);
  assert.equal(child.READONLY, undefined);
  assert.equal(child.MAX_ROWS, undefined);
  assert.equal(child.OPENAI_API_KEY, undefined);
  assert.equal(child.NODE_OPTIONS, undefined);
  assert.equal(child.HOB_PG_DSN, undefined);
});

test("install environment keeps the npm cache and nothing sensitive", () => {
  const install = buildInstallEnv({ PATH: "/usr/bin", HOME: "/home/user", HOB_PG_DSN: DSN, OPENAI_API_KEY: "sk-test" }, "/data/.npm-cache");
  assert.equal(install.npm_config_cache, "/data/.npm-cache");
  assert.equal(install.HOB_PG_DSN, undefined);
  assert.equal(install[DSN_ENV], undefined);
  assert.equal(install.OPENAI_API_KEY, undefined);
});

test("assertNodeVersion requires 22.5 and accepts newer releases", () => {
  assert.doesNotThrow(() => assertNodeVersion([22, 5, 0], "22.23.3"));
  assert.throws(() => assertNodeVersion([22, 5, 0], "22.4.9"), /需要 Node\.js 22\.5\.0/);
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
    const second = ensureInstalled({ dataRoot, runNpm, log: () => {} });
    assert.equal(second.installedNow, false);
    assert.equal(runs, 1);
    assert.equal(isInstalled(installPaths(dataRoot)), true);
    assert.throws(
      () => resolveEntry(installPaths(dataRoot).installDir, PACKAGE, "9.9.9", "dbhub"),
      /不是锁定的 9\.9\.9/,
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("launcher explains missing data folder and missing DSN without touching the network", () => {
  const withoutData = runLauncher({});
  assert.equal(withoutData.status, 1);
  assert.match(withoutData.stderr, /缺少插件数据目录/);

  const dataRoot = tempDir();
  try {
    const withoutDsn = runLauncher({ HOB_PG_DATA: dataRoot });
    assert.equal(withoutDsn.status, 1);
    assert.match(withoutDsn.stderr, /缺少数据库连接串（DATABASE_URI）/);
    assert.ok(!existsSync(installPaths(dataRoot).installDir));
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
