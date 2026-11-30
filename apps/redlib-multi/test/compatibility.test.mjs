import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempDisposableSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { multiredditUrl } from "../subreddits.mjs";
import { serverBinary, serverDirectory, serverEnvironment, startServer } from "./server.mjs";

test("fails startup when any setting is missing or empty", () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "redlib-multi-settings-"));
  const dataDirectory = join(directory.path, "data");
  const settings = serverEnvironment(dataDirectory);
  for (const name of Object.keys(settings))
    for (const value of [undefined, ""]) {
      const env = { ...settings, [name]: value };
      if (value === undefined) delete env[name];
      const result = spawnSync(serverBinary, [], {
        cwd: serverDirectory,
        encoding: "utf8",
        env,
        timeout: 10000,
      });
      assert.notEqual(result.status, 0, name);
      assert.match(result.stderr, new RegExp(`${name} is required`));
      assert.equal(existsSync(dataDirectory), false);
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
  await using server = await startServer(directory.path);
  const { base } = server;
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
  assert.equal((await fetch(`${base}/_/`)).status, 404);
  assert.equal((await fetch(`${base}/api/collections`)).status, 404);
  assert.equal((await fetch(`${base}/invalid/list`)).status, 404);
});

test("serves the browser bundle from Kubernetes-style file mounts", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "redlib-multi-assets-"));
  const dist = join(directory.path, "dist");
  mkdirSync(dist);
  for (const file of ["app.css", "app.js", "index.html", "third-party-licences.txt"])
    symlinkSync(join(serverDirectory, "dist", file), join(dist, file));
  await using server = await startServer(join(directory.path, "data"), {}, directory.path);
  const response = await fetch(server.base);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /src="\/app\.js"/);
  assert.equal((await fetch(server.base + "/app.js")).status, 200);
});

test("backs up committed lists and deletion revisions from an open WAL database", () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "redlib-multi-backup-"));
  const source = join(directory.path, "lists.sqlite");
  const destination = join(directory.path, "backup.sqlite");
  using writer = new DatabaseSync(source);
  writer.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE lists (id TEXT PRIMARY KEY, subreddits TEXT NOT NULL, revision INTEGER NOT NULL);
    CREATE TABLE deleted_lists (id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    INSERT INTO lists VALUES ('existing', '["sydney"]', 7);
    INSERT INTO deleted_lists VALUES ('deleted', 9);
    BEGIN IMMEDIATE;
    UPDATE lists SET revision = 8;
  `);
  const result = spawnSync(serverBinary, ["snapshot", source, destination], {
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  using backup = new DatabaseSync(destination, { readOnly: true });
  assert.deepEqual(
    { ...backup.prepare("SELECT * FROM lists").get() },
    {
      id: "existing",
      revision: 7,
      subreddits: '["sydney"]',
    },
  );
  assert.deepEqual(
    { ...backup.prepare("SELECT * FROM deleted_lists").get() },
    {
      id: "deleted",
      revision: 9,
    },
  );
  writer.exec("ROLLBACK");
});
