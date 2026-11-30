import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  listName,
  normaliseListBatchSize,
  normaliseSubreddits,
  reservedList,
  subredditName,
  unknownStatusCacheSeconds,
} from "./subreddits.mjs";

const subredditLimit = 1000;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(request, limit, tooLarge) {
  const site = request.headers["sec-fetch-site"];
  if (site && !["none", "same-origin"].includes(site))
    throw new RequestError(403, "Cross-site requests are not allowed.");
  const type = request.headers["content-type"]?.split(";")[0].trim();
  if (type?.toLowerCase() !== "application/json")
    throw new RequestError(415, "Use application/json.");
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new RequestError(413, tooLarge);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "Invalid JSON.");
  }
}

const tagAttributes = String.raw`(?:[^<>"']|"[^"]*"|'[^']*')*`;

function statusMarker(tag, id, heading = false) {
  const opening = String.raw`<${tag}(?=[\s>])${tagAttributes}\sid\s*=\s*(?:"${id}"|'${id}'|${id})(?=[\s>])${tagAttributes}>`;
  const content = heading ? String.raw`\s*<h1(?=[\s>])${tagAttributes}>` : "";
  return new RegExp(String.raw`${opening}${content}([^<]*)</${heading ? "h1" : tag}\s*>`, "i");
}

const errorHeading = statusMarker("div", "error", true);
const wallHeading = statusMarker("div", "wall", true);
const subredditLabel = statusMarker("p", "sub_name");

export function subredditStatus(html, name) {
  // Redlib shows the canonical spelling, such as r/AskReddit for a lowercase request.
  const read = (marker) => marker.exec(html)?.[1].trim().replace(/\s+/g, " ").toLowerCase();
  const error = read(errorHeading);
  if (error === `r/${name} has been banned from reddit`) return "banned";
  if (error === `r/${name} is a private community`) return "private";
  if (error !== undefined) return "unknown";
  const wall = read(wallHeading);
  if (wall === `r/${name} is quarantined` || wall === `r/${name} is gated`) return "restricted";
  if (read(subredditLabel) === `r/${name}`) return "available";
  return "unknown";
}

// Every setting is required; Flux leaves a missing substitution variable empty.
function setting(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

export function createApp({
  dataDirectory = setting("DATA_DIRECTORY"),
  redlibUrl = setting("REDLIB_URL"),
  studioUrl = process.env.REDLIB_STUDIO_URL,
  checkUrl = setting("REDLIB_CHECK_URL"),
  fetchStatus = fetch,
} = {}) {
  const origin = new URL(redlibUrl).origin;
  const checkOrigin = new URL(checkUrl).origin;
  const statusCache = new Map();
  mkdirSync(dataDirectory, { mode: 0o700, recursive: true });
  // Retain the original filename, schema and hashed keys for existing lists.
  const database = new DatabaseSync(resolve(dataDirectory, "lists.sqlite"));
  // Keep only revision metadata for deleted lists, so stale editors cannot revive old data.
  database.exec(
    "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS lists (id TEXT PRIMARY KEY, subreddits TEXT NOT NULL, revision INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS deleted_lists (id TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
  );
  const sql = {
    deleteDeleted: database.prepare("DELETE FROM deleted_lists WHERE id = ?"),
    deleteList: database.prepare("DELETE FROM lists WHERE id = ?"),
    ping: database.prepare("SELECT 1"),
    select: database.prepare("SELECT subreddits, revision FROM lists WHERE id = ?"),
    selectDeleted: database.prepare("SELECT revision FROM deleted_lists WHERE id = ?"),
    upsertDeleted: database.prepare(
      "INSERT INTO deleted_lists (id, revision) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision",
    ),
    upsertList: database.prepare(
      "INSERT INTO lists (id, subreddits, revision) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET subreddits = excluded.subreddits, revision = excluded.revision",
    ),
  };
  function readList(key) {
    const row = sql.select.get(key);
    return row
      ? { revision: row.revision, subreddits: JSON.parse(row.subreddits) }
      : { revision: sql.selectDeleted.get(key)?.revision || 0, subreddits: [] };
  }
  function writeList(key, names, revision) {
    if (names.length) {
      sql.upsertList.run(key, JSON.stringify(names), revision + 1);
      sql.deleteDeleted.run(key);
    } else {
      sql.deleteList.run(key);
      sql.upsertDeleted.run(key, revision + 1);
    }
  }
  // Commits whatever the callback wrote, including on an early return; a throw rolls back.
  function transaction(run) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      database.exec("COMMIT");
      return result;
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
    }
  }
  const listKey = (name) => createHash("sha256").update(name).digest("hex");
  function migrateLegacyLists(names) {
    const legacy = names.filter(
      (name) => name !== name.toLowerCase() && readList(listKey(name)).revision,
    );
    if (legacy.length)
      transaction(() => {
        for (const name of legacy) {
          const oldKey = listKey(name);
          const key = listKey(name.toLowerCase());
          const old = readList(oldKey);
          if (old.revision) {
            const current = readList(key);
            const merged = normaliseSubreddits(
              [...current.subreddits, ...old.subreddits].join(" "),
            );
            writeList(key, merged, Math.max(current.revision, old.revision));
            sql.deleteList.run(oldKey);
            sql.deleteDeleted.run(oldKey);
          }
        }
      });
  }
  const readAsset = (file, type) => ({
    content: readFileSync(new URL(file, import.meta.url)),
    type,
  });
  const assets = new Map([
    ["/", readAsset("dist/index.html", "text/html; charset=utf-8")],
    ["/app.css", readAsset("dist/app.css", "text/css; charset=utf-8")],
    ["/app.js", readAsset("dist/app.js", "text/javascript; charset=utf-8")],
    [
      "/third-party-licences.txt",
      readAsset("dist/third-party-licences.txt", "text/plain; charset=utf-8"),
    ],
  ]);
  const page = assets.get("/");
  const html = page.content
    .toString()
    .replace("%REDLIB_URL%", origin)
    .replace("%STUDIO_URL%", studioUrl ? new URL(studioUrl).origin : "");
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    // Mantine's style elements carry this per-request nonce, written into the page's meta tag.
    const nonce = randomBytes(16).toString("base64");
    response.setHeader(
      "Content-Security-Policy",
      `default-src 'none'; connect-src 'self'; font-src data:; img-src 'self' data:; script-src 'self'; style-src 'self' 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    );
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Robots-Tag", "noindex, nofollow");
    const json = (status, value) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    try {
      const path = new URL(request.url, "http://localhost").pathname;
      if (path === "/health" && request.method === "GET") {
        sql.ping.get();
        return json(200, { status: "ok" });
      }
      if (path === "/api/normalise-lists" && request.method === "POST") {
        const names = (await readJson(request, 150000, "Too many list names."))?.names;
        if (
          !Array.isArray(names) ||
          names.length > normaliseListBatchSize ||
          names.some((name) => typeof name !== "string" || !listName.test(name))
        )
          return json(400, {
            error: `Provide up to ${normaliseListBatchSize.toLocaleString("en-AU")} valid list names.`,
          });
        migrateLegacyLists(names);
        return json(200, {
          names: [...new Set(names.map((name) => name.toLowerCase()))]
            .filter((name) => readList(listKey(name)).subreddits.length)
            .sort(),
        });
      }
      if (path === "/api/check" && request.method === "POST") {
        const name = (await readJson(request, 1024, "Check one subreddit at a time."))?.subreddit;
        if (typeof name !== "string" || !subredditName.test(name))
          return json(400, { error: "Provide a valid subreddit name." });
        const cached = statusCache.get(name);
        if (cached && cached.expires > Date.now()) return json(200, { status: cached.status });
        let status = "unknown";
        try {
          const upstream = await fetchStatus(`${checkOrigin}/r/${name}?limit=1`, {
            headers: { "User-Agent": "Redlib-Multi" },
            redirect: "error",
            signal: AbortSignal.timeout(10000),
          });
          if (upstream.status !== 429 && upstream.status < 500)
            status = subredditStatus(await upstream.text(), name);
          else await upstream.body?.cancel();
        } catch {
          // A timeout, network block or upstream failure cannot establish a ban.
        }
        if (statusCache.size >= 1000) statusCache.delete(statusCache.keys().next().value);
        statusCache.set(name, {
          status,
          expires: Date.now() + (status === "unknown" ? unknownStatusCacheSeconds * 1000 : 900000),
        });
        return json(200, { status });
      }
      const match = /^\/api\/lists\/([^/]+)(\/transfer)?$/.exec(path);
      if (match && listName.test(match[1])) {
        const name = match[1].toLowerCase();
        if (reservedList(name))
          return json(400, {
            error: "This name is reserved. Choose another list name.",
          });
        migrateLegacyLists([match[1]]);
        const key = listKey(name);
        const stored = readList(key);
        const transfer = Boolean(match[2]);
        if (!transfer && request.method === "GET") return json(200, stored);
        if (request.method !== (transfer ? "POST" : "PUT"))
          return json(405, { error: "Method not allowed." });
        const input = await readJson(
          request,
          Math.max(65536, stored.subreddits.length * 24 + 1024),
          "List is too large.",
        );
        const limit = Math.max(subredditLimit, stored.subreddits.length);
        if (
          !input ||
          !Number.isSafeInteger(input.revision) ||
          input.revision < 0 ||
          !Array.isArray(input.subreddits) ||
          input.subreddits.length > limit ||
          input.subreddits.some((value) => typeof value !== "string")
        )
          return json(400, {
            error: `Provide a revision and up to ${limit.toLocaleString("en-AU")} subreddit names.`,
          });
        let names;
        try {
          names = normaliseSubreddits(input.subreddits.join(" "));
        } catch (error) {
          return json(400, { error: error.message });
        }
        if (names.length > limit)
          return json(400, { error: `Use up to ${limit.toLocaleString("en-AU")} subreddits.` });
        if (transfer) {
          const originalDestination =
            typeof input.destination === "string" ? input.destination.trim() : "";
          const destination = originalDestination.toLowerCase();
          if (!listName.test(destination) || reservedList(destination) || destination === name)
            return json(400, {
              error: "Choose a different valid destination list name.",
            });
          if (!["copy", "move"].includes(input.action) || !names.length)
            return json(400, { error: "Select subreddits to copy or move." });
          migrateLegacyLists([originalDestination]);
          return json(
            ...transaction(() => {
              const source = readList(key);
              if (source.revision !== input.revision)
                return [
                  409,
                  {
                    ...source,
                    error:
                      "This list changed elsewhere. The latest list is loaded; select entries and try again.",
                  },
                ];
              if (names.some((name) => !source.subreddits.includes(name)))
                return [400, { error: "Select entries that belong to this list." }];
              const destinationKey = listKey(destination);
              const destinationList = readList(destinationKey);
              const existing = destinationList.subreddits;
              const combined = [...new Set([...existing, ...names])].sort();
              if (combined.length > subredditLimit)
                return [
                  400,
                  {
                    error: `The destination would exceed ${subredditLimit.toLocaleString("en-AU")} subreddits.`,
                  },
                ];
              if (combined.length !== existing.length)
                writeList(destinationKey, combined, destinationList.revision);
              if (input.action === "move") {
                const selected = new Set(names);
                writeList(
                  key,
                  source.subreddits.filter((name) => !selected.has(name)),
                  source.revision,
                );
              }
              return [200, readList(key)];
            }),
          );
        }
        return json(
          ...transaction(() => {
            const latest = readList(key);
            if (latest.revision !== input.revision)
              return [
                409,
                {
                  ...latest,
                  error:
                    "This list changed elsewhere. The latest list is loaded; try your change again.",
                },
              ];
            writeList(key, names, input.revision);
            return [200, readList(key)];
          }),
        );
      }
      if (path.startsWith("/api/")) return json(404, { error: "Unknown list path." });
      if (request.method !== "GET" && request.method !== "HEAD")
        return json(405, { error: "Method not allowed." });
      const listPage = listName.test(path.slice(1));
      if (listPage && !assets.has(path)) {
        migrateLegacyLists([path.slice(1)]);
        if (path !== path.toLowerCase() && !reservedList(path.slice(1))) {
          response.writeHead(308, {
            Location: path.toLowerCase() + new URL(request.url, "http://localhost").search,
          });
          return response.end();
        }
      }
      const asset = assets.get(path) || (listPage ? page : null);
      if (!asset) return json(404, { error: "Page not found." });
      response.writeHead(200, { "Content-Type": asset.type });
      const content = asset === page ? html.replace("%STYLE_NONCE%", nonce) : asset.content;
      response.end(request.method === "HEAD" ? undefined : content);
    } catch (error) {
      if (!(error instanceof RequestError)) console.error(error);
      json(error instanceof RequestError ? error.status : 500, {
        error: error instanceof RequestError ? error.message : "Unable to process this request.",
      });
    }
  });
  server.on("close", () => database.close());
  return server;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const port = Number(setting("PORT"));
  const host = setting("HOST");
  const server = createApp();
  server.listen(port, host);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close());
}
