import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildOpsctlArgs, buildSpawnSpec, resolveOpsctlBinary } from "../launch.mjs";

const launchScript = fileURLToPath(new URL("../launch.mjs", import.meta.url));

test("buildOpsctlArgs builds mcp arguments from plugin env", () => {
  assert.deepEqual(buildOpsctlArgs({}), ["mcp"]);
  assert.deepEqual(
    buildOpsctlArgs({
      OPSKAT_TOOLSET: "full",
      OPSKAT_SESSION_ID: "hob_ops_1",
      OPSKAT_ALLOW_LOCAL_DIRS: "/tmp/a, /tmp/b\n/tmp/c",
    }),
    ["mcp", "--toolset", "full", "--session", "hob_ops_1", "--allow-local-dir", "/tmp/a", "--allow-local-dir", "/tmp/b", "--allow-local-dir", "/tmp/c"],
  );
});

test("resolveOpsctlBinary throws a clear error when explicit path is missing", () => {
  assert.throws(
    () => resolveOpsctlBinary({ OPSCTL_PATH: join(tmpdir(), "definitely-missing-opsctl-bin") }),
    /不存在或不可执行/,
  );
});

test("resolveOpsctlBinary rejects a directory configured as the binary", () => {
  const dir = mkdtempSync(join(tmpdir(), "opskat-plugin-dir-"));
  try {
    assert.throws(
      () => resolveOpsctlBinary({ OPSCTL_PATH: dir }),
      /不存在或不可执行/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("launch.mjs spawns opsctl mcp and forwards stdio cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "opskat-plugin-test-"));
  try {
    const fakeOpsctl = join(dir, "fake-opsctl.mjs");
    writeFileSync(
      fakeOpsctl,
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), hasInternalEnv: Boolean(process.env.OPSCTL_PATH) }));\n',
      { mode: 0o755 },
    );
    const stdout = execFileSync(process.execPath, [launchScript], {
      env: {
        ...process.env,
        OPSCTL_PATH: fakeOpsctl,
        OPSKAT_TOOLSET: "core",
        OPSKAT_SESSION_ID: "hob_test",
      },
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(stdout), {
      argv: ["mcp", "--toolset", "core", "--session", "hob_test"],
      hasInternalEnv: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildSpawnSpec wraps .cmd/.bat binaries via cmd.exe on Windows", () => {
  const spec = buildSpawnSpec("C:\\Program Files\\OpsKat\\opsctl.cmd", ["mcp", "--toolset", "core"], { ComSpec: "C:\\Windows\\System32\\cmd.exe" }, "win32");
  assert.equal(spec.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.deepEqual(spec.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.match(spec.args[4], /"C:\\Program Files\\OpsKat\\opsctl\.cmd"/);

  assert.throws(
    () => buildSpawnSpec("C:\\Ops Kat\\opsctl.cmd", ["mcp", "--session", "a%b"], { ComSpec: "cmd.exe" }, "win32"),
    /不能包含换行或百分号/,
  );
  assert.throws(
    () => buildSpawnSpec("C:\\Ops Kat\\opsctl.cmd", ["mcp", "--session", "a\nb"], { ComSpec: "cmd.exe" }, "win32"),
    /不能包含换行或百分号/,
  );

  if (process.platform === "win32") {
    const dir = mkdtempSync(join(tmpdir(), "opskat cmd test "));
    try {
      const fakeCmd = join(dir, "opsctl.cmd");
      writeFileSync(fakeCmd, "@echo off\r\necho %*\r\n");
      const stdout = execFileSync(process.execPath, [launchScript], {
        env: { ...process.env, OPSCTL_PATH: fakeCmd, OPSKAT_TOOLSET: "core" },
        encoding: "utf8",
      });
      assert.match(stdout.trim(), /^mcp --toolset core$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
