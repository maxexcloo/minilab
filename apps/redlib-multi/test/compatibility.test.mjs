import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import subredditTools from "../../pocketbase/redlib-subreddits.cjs";
import { integrationTest, startRedlib } from "./pocketbase.mjs";

integrationTest("opens original tables in PocketBase and preserves old link access", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "redlib-compatibility-"));
  using database = new DatabaseSync(join(directory.path, "data.db"));
  database.exec(`
    CREATE TABLE lists (id TEXT PRIMARY KEY, subreddits TEXT NOT NULL, revision INTEGER NOT NULL);
    CREATE TABLE deleted_lists (id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
  `);
  const key = (name) => createHash("sha256").update(name).digest("hex");
  const id = "Fixture-Existing_List";
  database
    .prepare("INSERT INTO lists VALUES (?, ?, ?)")
    .run(key(id), JSON.stringify(["australia", "sydney"]), 7);
  database.prepare("INSERT INTO deleted_lists VALUES (?, ?)").run(key("deleted"), 12);
  {
    await using server = await startRedlib(directory.path);
    const { base } = server;
    const page = await fetch(`${base}/${id}`);
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes('name="redlib-url" content="https://feed.example"'));
    const first = await (await fetch(`${base}/api/lists/${id}`)).json();
    assert.deepEqual(first, { subreddits: ["australia", "sydney"], revision: 8 });
    assert.equal(
      subredditTools.multiredditUrl(first.subreddits, "https://feed.example"),
      "https://feed.example/r/australia+sydney",
    );
    assert.deepEqual(await (await fetch(`${base}/api/lists/fixture-existing_list`)).json(), first);
    assert.deepEqual(await (await fetch(`${base}/api/lists/deleted`)).json(), {
      revision: 12,
      subreddits: [],
    });
    assert.deepEqual(
      await (
        await fetch(`${base}/api/lists/${id}`, { headers: { "X-Redlib-List": "deleted" } })
      ).json(),
      first,
    );
    const update = await fetch(`${base}/api/lists/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subreddits: ["melbourne"], revision: 8 }),
    });
    assert.equal(update.status, 200);
    assert.deepEqual(await update.json(), { subreddits: ["melbourne"], revision: 9 });
    const home = await (await fetch(base)).text();
    assert.match(home, /<title>Redlib Multi<\/title>/);
    for (const path of [
      "/server.mjs",
      "/lists.sqlite",
      "/invalid/list",
      "/_/",
      "/api/collections",
      "/api/redlib-multi/lists",
      "/api/lists/%64eleted",
    ])
      assert.equal((await fetch(base + path)).status, 404, path);
  }
  using logs = new DatabaseSync(join(directory.path, "auxiliary.db"), { readOnly: true });
  assert.equal(
    logs
      .prepare("SELECT count(*) AS count FROM _logs WHERE instr(lower(data), ?) > 0")
      .get(id.toLowerCase()).count,
    0,
  );
});

integrationTest("serves the browser bundle from Kubernetes-style file mounts", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "redlib-multi-assets-"));
  const data = join(directory.path, "data");
  const assets = join(directory.path, "dist");
  mkdirSync(data);
  mkdirSync(assets);
  const dist = fileURLToPath(new URL("../dist/", import.meta.url));
  for (const file of ["app.css", "app.js", "index.html", "third-party-licences.txt"])
    symlinkSync(join(dist, file), join(assets, file));
  await using server = await startRedlib(data, { assets });
  const response = await fetch(server.base);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /src="\/app\.js"/);
  assert.equal((await fetch(server.base + "/app.js")).status, 200);
});
