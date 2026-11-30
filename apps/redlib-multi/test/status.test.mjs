import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposableSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { integrationTest, startRedlib } from "./pocketbase.mjs";

integrationTest(
  "checks a fixed Redlib origin, recognises explicit statuses and caches results",
  async () => {
    using directory = mkdtempDisposableSync(join(tmpdir(), "redlib-status-"));
    const pages = {
      banned: ['<div id="error"><h1>r/Banned has been banned from Reddit</h1></div>', "banned"],
      private: ['<div id="error"><h1>r/private is a private community</h1></div>', "private"],
      quarantine: ['<div id="wall"><h1>r/quarantine is quarantined</h1></div>', "restricted"],
      gated: ['<div id=wall class="notice"><h1>r/Gated is\n gated</h1></div>', "restricted"],
      available: [
        '<p id="sub_name">r/Available</p><p>r/available has been banned from Reddit</p>',
        "available",
      ],
      titled: ['<p title="Members > 0" id=\'sub_name\' class="label"> r/Titled </p>', "available"],
      spaced: [
        '<div class="notice" id = \'error\'>\n<h1 class="title">\n  r/Spaced has been banned from Reddit\n</h1></div>',
        "banned",
      ],
      blocked: ["<h1>Blocked</h1>", "unknown"],
      article: ["<article><h1>r/article is quarantined</h1></article>", "unknown"],
      exceeded: ['<div id="error"><h1>Reddit rate limit exceeded</h1></div>', "unknown"],
      otherban: ['<div id="error"><h1>r/another has been banned from Reddit</h1></div>', "unknown"],
      othergate: ['<div id="wall"><h1>r/another is gated</h1></div>', "unknown"],
      dataid: ['<p data-id="sub_name">r/dataid</p>', "unknown"],
      fakeid: ["<p title='id=\"sub_name\"'>r/fakeid</p>", "unknown"],
      empty: ["<center>No posts were found.</center>", "unknown"],
    };
    const calls = [];
    const limitedClosed = Promise.withResolvers();
    await using upstream = createServer((request, response) => {
      const match = /^\/r\/([a-z]+)\?limit=1$/.exec(request.url);
      assert.ok(match, request.url);
      assert.equal(request.method, "GET");
      assert.equal(request.headers["user-agent"], "Redlib-Multi");
      const [, name] = match;
      calls.push(name);
      if (name === "offline") {
        request.socket.destroy();
      } else if (name === "limited") {
        response.once("close", limitedClosed.resolve);
        response.writeHead(429).flushHeaders();
        setTimeout(() => response.end(), 5000).unref();
      } else if (name === "redirect") {
        response.writeHead(302, { Location: "/r/banned?limit=1" }).end();
      } else {
        response.end(pages[name][0]);
      }
    });
    await once(upstream.listen(0, "127.0.0.1"), "listening");
    await using server = await startRedlib(directory.path, {
      checkUrl: `http://127.0.0.1:${upstream.address().port}/ignored`,
    });
    const { base } = server;
    const check = (subreddit, headers = {}) =>
      fetch(`${base}/api/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ subreddit }),
        signal: AbortSignal.timeout(3000),
      });
    const saved = await fetch(`${base}/api/lists/test`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision: 0, subreddits: ["banned"] }),
    });
    assert.equal(saved.status, 200);
    for (const [name, [, status]] of Object.entries(pages))
      assert.deepEqual(await (await check(name)).json(), { status }, name);
    assert.deepEqual(await (await check("banned")).json(), { status: "banned" });
    assert.equal((await check("banned", { "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await check("../example")).status, 400);
    for (const name of ["offline", "limited", "redirect"])
      assert.deepEqual(await (await check(name)).json(), { status: "unknown" }, name);
    const closed = await Promise.race([
      limitedClosed.promise.then(() => true),
      once(AbortSignal.timeout(3000), "abort").then(() => false),
    ]);
    assert.ok(closed, "The rate-limited upstream response was left open");
    assert.deepEqual(
      calls.filter((name) => name !== "offline"),
      [...Object.keys(pages), "limited", "redirect"],
    );
    assert.deepEqual(await (await fetch(`${base}/api/lists/test`)).json(), {
      revision: 1,
      subreddits: ["banned"],
    });
  },
);
