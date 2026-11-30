import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdtempDisposableSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApp } from "../server.mjs";
import { multiredditUrl } from "../subreddits.mjs";

test("imports the server from standard input without starting it", () => {
  const moduleUrl = new URL("../server.mjs", import.meta.url);
  const result = spawnSync(process.execPath, ["--input-type=module", "-"], {
    encoding: "utf8",
    input: `import { createApp } from ${JSON.stringify(moduleUrl.href)}; console.log(typeof createApp);`,
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "function");
});

test("requires a configured Redlib endpoint before opening storage", () => {
  assert.throws(
    () =>
      createApp({
        checkUrl: "http://redlib.example:8080",
        dataDirectory: join(tmpdir(), "redlib-multi-unopened"),
        redlibUrl: "",
      }),
    { code: "ERR_INVALID_URL" },
  );
});

test("fails startup when any setting is missing or empty", () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "redlib-multi-settings-"));
  const settings = {
    DATA_DIRECTORY: join(directory.path, "data"),
    HOST: "127.0.0.1",
    PORT: "0",
    REDLIB_CHECK_URL: "http://redlib.example:8080",
    REDLIB_URL: "https://feed.example",
  };
  for (const name of Object.keys(settings))
    for (const value of [undefined, ""]) {
      const env = { ...process.env, ...settings, [name]: value };
      if (value === undefined) delete env[name];
      const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../server.mjs", import.meta.url))],
        { encoding: "utf8", env, timeout: 10000 },
      );
      assert.notEqual(result.status, 0, name);
      assert.match(result.stderr, new RegExp(`${name} is required`));
    }
});

test("opens an original database and merges its mixed-case identity into the lowercase list", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "redlib-compatibility-"));
  const database = new DatabaseSync(join(directory.path, "lists.sqlite"));
  database.exec(
    "CREATE TABLE lists (id TEXT PRIMARY KEY, subreddits TEXT NOT NULL, revision INTEGER NOT NULL)",
  );
  const id = "Fixture-Existing_List";
  database
    .prepare("INSERT INTO lists VALUES (?, ?, ?)")
    .run(createHash("sha256").update(id).digest("hex"), JSON.stringify(["australia", "sydney"]), 7);
  database.close();
  await using server = createApp({
    dataDirectory: directory.path,
    redlibUrl: "https://feed.example",
    checkUrl: "http://redlib.example:8080",
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const first = await (await fetch(`${base}/api/lists/${id}`)).json();
  assert.deepEqual(first, {
    subreddits: ["australia", "sydney"],
    revision: 8,
  });
  const page = await fetch(`${base}/${id}`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('name="redlib-url" content="https://feed.example"'));
  assert.equal(
    multiredditUrl(first.subreddits, "https://feed.example"),
    "https://feed.example/r/australia+sydney",
  );
  assert.deepEqual(await (await fetch(`${base}/api/lists/fixture-existing_list`)).json(), {
    subreddits: ["australia", "sydney"],
    revision: 8,
  });
  const update = await fetch(`${base}/api/lists/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subreddits: ["melbourne"], revision: 8 }),
  });
  assert.equal(update.status, 200);
  assert.deepEqual(await update.json(), {
    subreddits: ["melbourne"],
    revision: 9,
  });
  const home = await (await fetch(base)).text();
  assert.match(home, /<title>Redlib Multi<\/title>/);
  assert.match(home, /src="\/app\.js"/);
  assert.equal((await fetch(`${base}/server.mjs`)).status, 404);
  assert.equal((await fetch(`${base}/lists.sqlite`)).status, 404);
  assert.equal((await fetch(`${base}/invalid/list`)).status, 404);
});

test("starts normally through a Kubernetes-style source symlink", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "redlib-multi-source-"));
  const entry = join(directory.path, "server.mjs");
  symlinkSync(fileURLToPath(new URL("../server.mjs", import.meta.url)), entry);
  const reservation = createServer();
  await once(reservation.listen(0, "127.0.0.1"), "listening");
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      DATA_DIRECTORY: join(directory.path, "data"),
      HOST: "127.0.0.1",
      PORT: String(port),
      REDLIB_CHECK_URL: "http://redlib.example:8080",
      REDLIB_URL: "https://feed.example",
    },
    stdio: "ignore",
  });
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 30 && child.exitCode === null; attempt++) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(300),
        });
        healthy = response.ok;
        if (healthy) break;
      } catch {}
      await setTimeout(100);
    }
    assert.ok(healthy, `Symlinked server did not start (exit ${child.exitCode}).`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
  }
});
