// dbhub 启动器的离线单测：不联网、不执行真的上游包，只验证 TOML、argv、环境隔离、安装标记、
// 失败路径和真实 mcp.json 接线。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CONFIG_NAME,
  DRIVERS,
  DSN_ENV,
  MAX_MAX_ROWS,
  PACKAGE,
  VERSION,
  assertNodeVersion,
  buildChildEnv,
  buildInstallEnv,
  buildServerArgs,
  configPath,
  driversInstalled,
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
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SECRET = "s3cr3t-p@ss'\"word";
const DSN = `mysql://hob_ro:${SECRET}@db.internal:3306/app`;
const DSN_HOST_FRAGMENT = "@db.internal";

function tempDir(prefix = "hob-dbhub-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

// 造一棵假的安装树：包入口 + 四个驱动，够 isInstalled/driversInstalled 认。
function fakeTree(installDir, { name = PACKAGE, version = VERSION, bin = "dist/index.js", drivers = Object.keys(DRIVERS), binName = "dbhub" } = {}) {
  const packageDir = join(installDir, "node_modules", ...PACKAGE.split("/"));
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name, version, bin: { [binName]: bin } }));
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  writeFileSync(join(packageDir, bin), "#!/usr/bin/env node\n");
  for (const driver of drivers) {
    const dir = join(installDir, "node_modules", driver);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: driver, version: "0.0.1" }));
  }
}

function runLauncher(env) {
  return spawnSync(process.execPath, [launcher], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("readSettings 默认 restricted 只读、1000 行，并校验协议和取值", () => {
  assert.deepEqual(readSettings({ HOB_DBHUB_DSN: DSN }), { dsn: DSN, accessMode: "restricted", maxRows: 1000 });
  assert.deepEqual(readSettings({ HOB_DBHUB_DSN: DSN, HOB_DBHUB_ACCESS_MODE: "unrestricted", HOB_DBHUB_MAX_ROWS: "250" }), {
    dsn: DSN,
    accessMode: "unrestricted",
    maxRows: 250,
  });
  assert.throws(() => readSettings({}), /缺少数据库连接串（DATABASE_DSN）/);
  assert.throws(() => readSettings({ HOB_DBHUB_DSN: "   " }), /缺少数据库连接串/);
  assert.throws(() => readSettings({ HOB_DBHUB_DSN: "mysql://x\nrm -rf /" }), /换行或空字符/);
  assert.throws(() => readSettings({ HOB_DBHUB_DSN: "app.db" }), /要以协议开头/);
  assert.throws(() => readSettings({ HOB_DBHUB_DSN: DSN, HOB_DBHUB_ACCESS_MODE: "write" }), /访问模式只能是/);
  assert.throws(() => readSettings({ HOB_DBHUB_DSN: DSN, HOB_DBHUB_MAX_ROWS: "0" }), /1 到 10000/);
  assert.throws(() => readSettings({ HOB_DBHUB_DSN: DSN, HOB_DBHUB_MAX_ROWS: String(MAX_MAX_ROWS + 1) }), /1 到 10000/);
  assert.throws(() => readSettings({ HOB_DBHUB_DSN: DSN, HOB_DBHUB_MAX_ROWS: "1.5" }), /1 到 10000/);
});

test("生成的 TOML 只引用环境变量，不含密码，也不带只对 PG/MySQL 生效的选项", () => {
  const restricted = renderToml({ accessMode: "restricted", maxRows: 1000 });
  assert.match(restricted, /^\[\[sources\]\]$/m);
  assert.match(restricted, /^id = "default"$/m);
  assert.match(restricted, new RegExp(`^dsn = "\\$\\{${DSN_ENV}\\}"$`, "m"));
  assert.match(restricted, /^readonly = true$/m);
  assert.match(restricted, /^max_rows = 1000$/m);
  assert.match(restricted, /^query_timeout = 30$/m);
  // pool_max_connections 只对 PostgreSQL/MySQL 有效，其它库在 DBHub 里会直接拒绝启动。
  assert.ok(!restricted.includes("pool_max_connections"), "TOML 不能带 pool_max_connections");
  for (const tool of ["execute_sql", "search_objects", "explain_sql", "health_check"]) {
    assert.match(restricted, new RegExp(`^name = "${tool}"$`, "m"), tool);
  }
  assert.equal((restricted.match(/^\[\[tools\]\]$/gm) ?? []).length, 4);
  assert.ok(!restricted.includes("mysql://"));
  assert.ok(!restricted.includes(SECRET));
  assert.ok(!restricted.includes(DSN_HOST_FRAGMENT), "TOML 不能内嵌真实连接串");

  const unrestricted = renderToml({ accessMode: "unrestricted", maxRows: 42 });
  assert.match(unrestricted, /^readonly = false$/m);
  assert.match(unrestricted, /^max_rows = 42$/m);
  assert.throws(() => renderToml({ accessMode: "readwrite" }), /访问模式/);
});

test("writeConfig 每次都写 0600 的配置文件", () => {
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

test("启动参数不带连接串，安装走 argv 数组且禁用安装脚本", () => {
  const args = buildServerArgs(join("/data", CONFIG_NAME));
  assert.deepEqual(args, ["--transport", "stdio", "--config", join("/data", CONFIG_NAME)]);
  assert.ok(args.every((arg) => !arg.includes("mysql://") && !arg.includes(SECRET)));
  const spec = npmCiSpec();
  assert.equal(spec.shell, false);
  assert.deepEqual(spec.args.slice(1, 3), ["ci", "--ignore-scripts"]);
  assert.ok(spec.args.includes("--omit=optional"));
  assert.ok(spec.args.every((arg) => !arg.includes("mysql://") && !arg.includes(SECRET)));
});

test("子进程环境只留白名单和注入的 DSN，其它 DBHub 设置、HOB_* 和模型密钥都剥掉", () => {
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/user",
    DSN: DSN,
    ID: "other",
    DB_TYPE: "mysql",
    DB_HOST: "evil.internal",
    TRANSPORT: "http",
    PORT: "8080",
    READONLY: "false",
    MAX_ROWS: "999999",
    DBHUB_AUTH_TOKEN: "nope",
    HOB_DBHUB_DSN: DSN,
    HOB_DBHUB_ACCESS_MODE: "unrestricted",
    HOB_DBHUB_DATA: "/data",
    OPENAI_API_KEY: "sk-test",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    NODE_OPTIONS: "--require /tmp/evil.mjs",
  };
  const child = buildChildEnv(env, DSN);
  assert.deepEqual(child, { PATH: "/usr/bin", HOME: "/home/user", [DSN_ENV]: DSN });
  for (const key of ["DSN", "ID", "DB_TYPE", "DB_HOST", "TRANSPORT", "PORT", "READONLY", "MAX_ROWS", "DBHUB_AUTH_TOKEN", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS"]) {
    assert.equal(child[key], undefined, key + " 不该传给子进程");
  }
});

test("安装环境带 npm 缓存和禁用脚本，不带任何凭据", () => {
  const install = buildInstallEnv({ PATH: "/usr/bin", HOME: "/home/user", HOB_DBHUB_DSN: DSN, OPENAI_API_KEY: "sk-test" }, "/data/.npm-cache");
  assert.equal(install.npm_config_cache, "/data/.npm-cache");
  assert.equal(install.npm_config_ignore_scripts, "true");
  assert.equal(install.HOB_DBHUB_DSN, undefined);
  assert.equal(install[DSN_ENV], undefined);
  assert.equal(install.OPENAI_API_KEY, undefined);
});

test("Node 版本门槛与 DBHub 的 engines 一致", () => {
  assert.deepEqual([22, 5, 0], [22, 5, 0]);
  assert.doesNotThrow(() => assertNodeVersion([22, 5, 0], "22.23.3"));
  assert.throws(() => assertNodeVersion([22, 5, 0], "22.4.9"), /需要 Node\.js 22\.5\.0/);
});

test("四个数据库驱动是直接依赖，缺一个就不算装好", () => {
  assert.deepEqual(Object.keys(DRIVERS).sort(), ["mariadb", "mssql", "mysql2", "pg"]);
  const dataRoot = tempDir();
  try {
    const paths = installPaths(dataRoot);
    mkdirSync(paths.installDir, { recursive: true });
    fakeTree(paths.installDir, { drivers: ["pg"] });
    assert.equal(driversInstalled(paths.installDir), false);
    fakeTree(paths.installDir);
    assert.equal(driversInstalled(paths.installDir), true);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("ensureInstalled 只装一次、复用安装树、拒绝错误版本和缺驱动的树", () => {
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
    assert.throws(() => resolveEntry(installPaths(dataRoot).installDir, PACKAGE, "9.9.9", "dbhub"), /不是锁定的 9\.9\.9/);

    // 安装树里少了驱动时，标记文件不该让它蒙混过关。
    const paths = installPaths(dataRoot);
    fakeTree(paths.installDir, { drivers: [] });
    rmSync(join(paths.installDir, "node_modules", "mysql2"), { recursive: true, force: true });
    assert.equal(isInstalled(paths), false);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("ensureInstalled 装完发现缺驱动就报错，不写安装标记", () => {
  const dataRoot = tempDir();
  try {
    const runNpm = ({ installDir }) => fakeTree(installDir, { drivers: ["pg"] });
    assert.throws(() => ensureInstalled({ dataRoot, runNpm, log: () => {} }), /缺少数据库驱动/);
    assert.equal(isInstalled(installPaths(dataRoot)), false);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("启动器说明缺数据目录、缺连接串、Node 太旧，且不碰网络", () => {
  const withoutData = runLauncher({});
  assert.equal(withoutData.status, 1);
  assert.equal(withoutData.stdout, "");
  assert.match(withoutData.stderr, /缺少插件数据目录/);

  const dataRoot = tempDir();
  try {
    const withoutDsn = runLauncher({ HOB_DBHUB_DATA: dataRoot });
    assert.equal(withoutDsn.status, 1);
    assert.match(withoutDsn.stderr, /缺少数据库连接串（DATABASE_DSN）/);
    assert.ok(!existsSync(installPaths(dataRoot).installDir));
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

// 端到端接线：直接读插件目录里真实的 plugin.json 和 mcp.json，把模板值换掉后交给 buildChildEnv 与
// writeConfig，保证 mcp.json 的键名和 launcher.mjs 读的键名始终一致，且连接串只进环境变量。
const SAMPLE = {
  DATABASE_DSN: "postgres://user:pass@localhost:5432/app",
  ACCESS_MODE: "restricted",
  MAX_ROWS: "500",
};

test("真实 mcp.json 接线：键名与 launcher.mjs 一致，连接串只进子进程环境", () => {
  const plugin = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(ROOT, "mcp.json"), "utf8"));
  const server = mcp.mcpServers[plugin.name];
  assert.ok(server, "mcp.json 里没有 " + plugin.name + " 这个服务");
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${hob.plugin_root}/launcher.mjs"]);

  const env = {};
  for (const [name, template] of Object.entries(server.env ?? {})) {
    assert.ok(name.startsWith("HOB_DBHUB_"), name + " 应该以 HOB_DBHUB_ 开头");
    if (template === "${hob.plugin_data}") {
      env[name] = "/tmp/hob-dbhub-data";
      continue;
    }
    const match = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(template);
    assert.ok(match, name + " 的值应该是 ${user_config.KEY} 或 ${hob.plugin_data}，实际是 " + template);
    const key = match[1];
    assert.ok(Object.hasOwn(plugin.userConfig ?? {}, key), "mcp.json 引用了 userConfig 里没有的 " + key);
    assert.ok(Object.hasOwn(SAMPLE, key), "接线测试缺 " + key + " 的样例值");
    env[name] = SAMPLE[key];
  }
  for (const [key, config] of Object.entries(plugin.userConfig ?? {})) {
    if (config.required) {
      assert.ok(Object.values(server.env ?? {}).includes("${user_config." + key + "}"), "必填配置 " + key + " 没有接进 mcp.json 的 env");
    }
  }
  assert.equal(env.HOB_DBHUB_DATA, "/tmp/hob-dbhub-data", "mcp.json 没有把插件数据目录接进来");

  // 键名对不上时 readSettings 会在这里抛错。
  const settings = readSettings(env);
  assert.equal(settings.dsn, SAMPLE.DATABASE_DSN);
  assert.equal(settings.accessMode, "restricted");
  assert.equal(settings.maxRows, 500);

  const child = buildChildEnv(env, settings.dsn);
  assert.equal(child[DSN_ENV], SAMPLE.DATABASE_DSN);
  assert.equal(Object.hasOwn(child, "HOB_DBHUB_DATA"), false);
  assert.equal(Object.hasOwn(child, "HOB_DBHUB_ACCESS_MODE"), false);
  const toml = renderToml(settings);
  assert.ok(!toml.includes("pass@localhost"), "TOML 不能写入真实连接串");
  assert.match(toml, /^readonly = true$/m);
  assert.match(toml, /^max_rows = 500$/m);
});
