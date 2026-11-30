import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import subredditTools from "../../pocketbase/redlib-subreddits.cjs";
import { integrationTest, startRedlib } from "./pocketbase.mjs";

test("normalises names, links and multi links without retaining duplicates", () => {
  const { multiredditUrl, normaliseSubreddits } = subredditTools;
  assert.deepEqual(
    normaliseSubreddits("Sydney, australia r/SYDNEY\nhttps://feed.example/r/Australia+Melbourne/"),
    ["australia", "melbourne", "sydney"],
  );
  assert.equal(
    multiredditUrl(normaliseSubreddits("Sydney+Australia"), "https://feed.example"),
    "https://feed.example/r/australia+sydney",
  );
  assert.equal(multiredditUrl([]), null);
  assert.deepEqual(normaliseSubreddits(""), []);
  assert.throws(() => normaliseSubreddits("bad<script>"), /Invalid subreddit/);
  assert.throws(() => normaliseSubreddits("../secrets"), /Invalid subreddit/);
});

integrationTest("saves isolated lists, rejects stale edits and survives restarts", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "redlib-multi-"));
  let server = await startRedlib(directory.path);
  const put = (id, body, headers = {}) =>
    fetch(`${server.base}/api/lists/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  try {
    assert.deepEqual(await (await fetch(`${server.base}/api/lists/mysecret`)).json(), {
      revision: 0,
      subreddits: [],
    });
    let response = await put("mysecret", {
      revision: 0,
      subreddits: ["Sydney", "Australia", "sydney"],
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      revision: 1,
      subreddits: ["australia", "sydney"],
    });
    assert.deepEqual(await (await fetch(`${server.base}/api/lists/anothersecret`)).json(), {
      revision: 0,
      subreddits: [],
    });
    response = await put("mysecret", {
      revision: 0,
      subreddits: ["melbourne"],
    });
    assert.equal(response.status, 409);
    assert.deepEqual((await response.json()).subreddits, ["australia", "sydney"]);
    assert.equal((await put("mysecret", { revision: 1, subreddits: ["bad/name"] })).status, 400);
    assert.equal(
      (
        await put(
          "mysecret",
          { revision: 1, subreddits: ["melbourne"] },
          { "Sec-Fetch-Site": "cross-site" },
        )
      ).status,
      403,
    );
    assert.equal((await put("mysecret", { revision: 1, subreddits: ["sydney"] })).status, 200);
    const page = await fetch(`${server.base}/mysecret`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.match(await page.text(), /Redlib Multi/);
    assert.equal((await fetch(`${server.base}/api/lists/secret/other`)).status, 404);
    assert.equal((await fetch(`${server.base}/app.css`)).status, 200);
    await server[Symbol.asyncDispose]();
    server = await startRedlib(directory.path);
    assert.deepEqual(await (await fetch(`${server.base}/api/lists/mysecret`)).json(), {
      revision: 2,
      subreddits: ["sydney"],
    });
    assert.equal((await put("mysecret", { revision: 2, subreddits: [] })).status, 200);
    assert.deepEqual(await (await fetch(`${server.base}/api/lists/mysecret`)).json(), {
      revision: 3,
      subreddits: [],
    });
  } finally {
    await server[Symbol.asyncDispose]();
  }
});
