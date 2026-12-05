import { strict as assert } from "node:assert";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startFakeGitHub } from "./fake-github.mjs";
import { startMcpTestClient } from "./mcp-client.mjs";

// Fake GitHub + App fixtures shared by these tests: the App is installed on corp-org/web only,
// own-org has the App on the account but not on the repo, and friend-org/demo is someone else's.
async function startFixture(slug = "corp-app") {
  const dir = mkdtempSync(join(tmpdir(), "hob-github-fallback-"));
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const keyPath = join(dir, "app.pem");
  writeFileSync(keyPath, privateKey, { mode: 0o600 });

  const fake = await startFakeGitHub({
    app: { id: 400, slug },
    installations: [
      { id: 4100, account: { login: "corp-org" } },
      { id: 4200, account: { login: "own-org" } },
    ],
    repoInstallations: { "corp-org/web": { id: 4100, account: { login: "corp-org" } } },
    ownerInstallations: {
      "own-org": { type: "org", installation: { id: 4200, account: { login: "own-org" } } },
    },
    accessTokenHandler(id) {
      return {
        status: 201,
        body: { token: `ghs_inst_${id}`, expires_at: new Date(Date.now() + 3600_000).toISOString() },
      };
    },
    usersByToken: {
      ghu_login_user: { id: 1001, login: "alice" },
      ghp_pat_user: { id: 1002, login: "bob" },
      ghp_local_gh: { id: 1003, login: "carol" },
    },
    usersByLogin: {
      [`${slug}[bot]`]: { id: 555, login: `${slug}[bot]` },
    },
  });

  return {
    fake,
    appEnv: {
      ...fake.env(),
      GITHUB_APP_ID: "400",
      GITHUB_APP_PRIVATE_KEY: readFileSync(keyPath, "utf8"),
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// A stand-in gh on PATH: `gh auth token` prints a token and every spawn is counted.
function makeFakeGh(token) {
  const dir = mkdtempSync(join(tmpdir(), "hob-fake-gh-"));
  const log = join(dir, "calls.log");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\nprintf 'call\\n' >> ${JSON.stringify(log)}\nif [ "$1" = "auth" ] && [ "$2" = "token" ]; then\n  printf '%s\\n' ${JSON.stringify(token)}\n  exit 0\nfi\nprintf 'unexpected: %s\\n' "$*" >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  chmodSync(join(dir, "gh"), 0o755);
  return {
    path: `${dir}:${process.env.PATH}`,
    calls() {
      try {
        return readFileSync(log, "utf8").split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

async function textOf(result) {
  return (result.content || []).map((part) => part.text || "").join("\n");
}

test("App 没装在这个仓库时，写操作依次落到 hob-bot 登录、个人访问令牌、本机 gh 登录", async () => {
  const fixture = await startFixture();
  const login = makeTempDir("hob-fallback-login-");
  writeFileSync(join(login.dir, "auth.json"), JSON.stringify({
    accessToken: "ghu_login_user",
    expiresAt: Date.now() + 60 * 60 * 1000,
  }), { mode: 0o600 });
  const fakeGh = makeFakeGh("ghp_local_gh");

  const withAll = await startMcpTestClient({
    ...fixture.appEnv,
    GITHUB_PLUGIN_DATA: login.dir,
    GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_pat_user",
    PATH: fakeGh.path,
  });
  const withPat = await startMcpTestClient({
    ...fixture.appEnv,
    GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_pat_user",
    PATH: fakeGh.path,
  });
  const withGhOnly = await startMcpTestClient({ ...fixture.appEnv, PATH: fakeGh.path });

  const writeToken = async (client) => {
    const res = await client.callTool("create_issue", { owner: "friend-org", repo: "demo", title: "T" });
    assert.equal(res.isError, undefined, await textOf(res));
    return JSON.parse(res.content[0].text).token;
  };

  try {
    assert.equal(await writeToken(withAll), "ghu_login_user", "登录排在个人访问令牌和本机 gh 前面");
    assert.equal(await writeToken(withPat), "ghp_pat_user", "个人访问令牌排在本机 gh 前面");
    assert.equal(await writeToken(withGhOnly), "ghp_local_gh");
    assert.equal(fakeGh.calls(), 1, "本机 gh 的令牌应缓存，不要每次都起进程");
  } finally {
    await withAll.close();
    await withPat.close();
    await withGhOnly.close();
    await fixture.fake.close();
    fixture.cleanup();
    login.cleanup();
    fakeGh.cleanup();
  }
});

test("配的 App 就是 hob-bot 时，它没装的仓库写操作跳过 hob-bot 登录（同一个 App 也写不进去），落到个人访问令牌", async () => {
  const fixture = await startFixture("hob-bot");
  const login = makeTempDir("hob-fallback-login-");
  writeFileSync(join(login.dir, "auth.json"), JSON.stringify({
    accessToken: "ghu_login_user",
    expiresAt: Date.now() + 60 * 60 * 1000,
  }), { mode: 0o600 });
  const client = await startMcpTestClient({
    ...fixture.appEnv,
    GITHUB_PLUGIN_DATA: login.dir,
    GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_pat_user",
  });
  try {
    const res = await client.callTool("create_issue", { owner: "friend-org", repo: "demo", title: "T" });
    assert.equal(res.isError, undefined, await textOf(res));
    assert.equal(JSON.parse(res.content[0].text).token, "ghp_pat_user");
  } finally {
    await client.close();
    await fixture.fake.close();
    fixture.cleanup();
    login.cleanup();
  }
});

test("只读请求在无可写凭据时用 App 装在其他仓库的令牌，写请求仍然报错", async () => {
  const fixture = await startFixture();
  const noGh = makeTempDir("hob-fallback-nogh-");
  const client = await startMcpTestClient({ ...fixture.appEnv, PATH: noGh.dir });

  try {
    // Read-only command: any installation of this App can read public repositories.
    const readCreds = await client.callTool("command_credentials", {
      owner: "friend-org",
      repo: "demo",
      read: true,
    });
    assert.equal(readCreds.isError, undefined, await textOf(readCreds));
    assert.equal(readCreds.structuredContent.token, "ghs_inst_4100");
    assert.equal(readCreds.structuredContent.authorName, "corp-app[bot]");

    // MCP tools the remote server marks read-only take the same route.
    await client.listTools();
    const readTool = await client.callTool("list_issues", { owner: "friend-org", repo: "demo" });
    assert.equal(readTool.isError, undefined, await textOf(readTool));
    assert.equal(JSON.parse(readTool.content[0].text).token, "ghs_inst_4100");

    // Writes still have no way in, and the error says so.
    const writeTool = await client.callTool("create_issue", { owner: "friend-org", repo: "demo", title: "T" });
    assert.equal(writeTool.isError, true);
    assert.match(await textOf(writeTool), /没有装在 friend-org\/demo 这个仓库上/);

    const writeCreds = await client.callTool("command_credentials", { owner: "friend-org", repo: "demo" });
    assert.equal(writeCreds.isError, true);
  } finally {
    await client.close();
    await fixture.fake.close();
    fixture.cleanup();
    noGh.cleanup();
  }
});

test("App 装在这个账号上但没选这个仓库：报错指向安装设置里把仓库加进去", async () => {
  const fixture = await startFixture();
  const noGh = makeTempDir("hob-fallback-nogh-");
  const client = await startMcpTestClient({ ...fixture.appEnv, PATH: noGh.dir });

  try {
    const res = await client.callTool("create_issue", { owner: "own-org", repo: "other", title: "T" });
    assert.equal(res.isError, true);
    const text = await textOf(res);
    assert.match(text, /没有装在 own-org\/other 这个仓库上/);
    assert.match(text, /装在这个账号上/);
    assert.match(text, /settings\/installations/);
    assert.equal(/另开一个 PR/.test(text), false, "自己的账号不需要绕道另开 PR");
  } finally {
    await client.close();
    await fixture.fake.close();
    fixture.cleanup();
    noGh.cleanup();
  }
});

test("状态说明写清 App 没装的仓库会用哪些兜底", async () => {
  const fixture = await startFixture();
  const client = await startMcpTestClient(fixture.appEnv);

  try {
    const status = await client.callTool("hob_login_status", {});
    const detail = status.structuredContent.detail;
    assert.match(detail, /hob-bot 登录/);
    assert.match(detail, /个人访问令牌/);
    assert.match(detail, /gh 登录/);
  } finally {
    await client.close();
    await fixture.fake.close();
    fixture.cleanup();
  }
});
