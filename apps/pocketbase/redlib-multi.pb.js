const redlibHost = $os.getenv("REDLIB_MULTI_HOST");
if (!redlibHost) throw new Error("REDLIB_MULTI_HOST is required.");
if (!$os.getenv("REDLIB_CHECK_URL")) throw new Error("REDLIB_CHECK_URL is required.");
const redlibPath = redlibHost + "/api/redlib-multi";

onBootstrap((event) => {
  event.next();
  event.app
    .db()
    .newQuery(
      `CREATE TABLE IF NOT EXISTS lists (
        id TEXT PRIMARY KEY, subreddits TEXT NOT NULL, revision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deleted_lists (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL
      );`,
    )
    .execute();
});

routerAdd("GET", redlibPath + "/health", (event) => {
  const schema = new DynamicModel({ count: 0 });
  event.app
    .db()
    .newQuery(
      "SELECT COUNT(*) AS count FROM sqlite_schema WHERE name IN ('lists', 'deleted_lists')",
    )
    .one(schema);
  return event.json(schema.count === 2 ? 200 : 503, {
    status: schema.count === 2 ? "ok" : "unavailable",
  });
});

routerAdd("", redlibPath + "/lists", (event) =>
  require(__hooks + "/redlib-lists.js").handleList(event, false),
);

routerAdd("", redlibPath + "/transfer", (event) =>
  require(__hooks + "/redlib-lists.js").handleList(event, true),
);

routerAdd("", redlibPath + "/normalise-lists", (event) =>
  require(__hooks + "/redlib-lists.js").handleNormaliseLists(event),
);

routerAdd("", redlibPath + "/check", (event) => {
  if (event.request.method !== "POST") return event.json(404, { error: "Unknown list path." });
  return require(__hooks + "/redlib-status.js").checkStatus(event);
});

routerAdd("", redlibPath + "/legacy-page", (event) => {
  if (!["GET", "HEAD"].includes(event.request.method))
    return event.json(405, { error: "Method not allowed." });
  const name = event.request.header.get("X-Redlib-List");
  const { listName, reservedList } = require(__hooks + "/redlib-subreddits.cjs");
  if (!listName.test(name) || reservedList(name))
    return event.json(404, { error: "Page not found." });
  try {
    require(__hooks + "/redlib-lists.js").mergeLegacy(event.app, [name]);
  } catch {
    console.error("Unable to normalise a Redlib Multi edit link.");
    return event.json(500, { error: "Unable to process this request." });
  }
  const query = event.request.header.get("X-Redlib-Query");
  return event.redirect(308, "/" + name.toLowerCase() + (query ? "?" + query : ""));
});
