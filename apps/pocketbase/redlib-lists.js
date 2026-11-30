const {
  listName,
  normaliseListBatchSize,
  normaliseSubreddits,
  reservedList,
} = require("./redlib-subreddits.cjs");

const subredditLimit = 1000;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readJson(event, limit, tooLarge) {
  const headers = event.request.header;
  const site = headers.get("Sec-Fetch-Site");
  if (site && !["none", "same-origin"].includes(site))
    throw new RequestError(403, "Cross-site requests are not allowed.");
  const type = headers.get("Content-Type").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw new RequestError(415, "Use application/json.");

  const bytes = toBytes(event.request.body, limit + 1);
  if (bytes.length > limit) throw new RequestError(413, tooLarge);
  try {
    return JSON.parse(toString(bytes));
  } catch {
    throw new RequestError(400, "Invalid JSON.");
  }
}

function listKey(name) {
  return $security.sha256(name);
}

function readList(app, key) {
  const row = new DynamicModel({ revision: 0, subreddits: "" });
  app
    .db()
    .newQuery(
      `SELECT COALESCE(l.revision, d.revision, 0) AS revision,
              COALESCE(l.subreddits, '[]') AS subreddits
       FROM (SELECT {:id} AS id) AS lookup
       LEFT JOIN lists AS l ON l.id = lookup.id
       LEFT JOIN deleted_lists AS d ON d.id = lookup.id`,
    )
    .bind({ id: key })
    .one(row);
  return { revision: row.revision, subreddits: JSON.parse(row.subreddits) };
}

function execute(app, sql, params) {
  app.db().newQuery(sql).bind(params).execute();
}

function writeList(app, id, names, revision) {
  if (names.length) {
    execute(
      app,
      `INSERT INTO lists (id, subreddits, revision) VALUES ({:id}, {:subreddits}, {:revision})
       ON CONFLICT(id) DO UPDATE SET subreddits = excluded.subreddits, revision = excluded.revision`,
      { id, subreddits: JSON.stringify(names), revision: revision + 1 },
    );
    execute(app, "DELETE FROM deleted_lists WHERE id = {:id}", { id });
  } else {
    execute(app, "DELETE FROM lists WHERE id = {:id}", { id });
    execute(
      app,
      `INSERT INTO deleted_lists (id, revision) VALUES ({:id}, {:revision})
       ON CONFLICT(id) DO UPDATE SET revision = excluded.revision`,
      { id, revision: revision + 1 },
    );
  }
}

function transaction(app, change) {
  let result;
  app.runInTransaction((tx) => {
    result = change(tx);
  });
  return result;
}

function mergeLegacy(app, names) {
  const legacy = names.filter(
    (name) => name !== name.toLowerCase() && readList(app, listKey(name)).revision,
  );
  if (!legacy.length) return;
  app.runInTransaction((tx) => {
    for (const name of legacy) {
      const oldKey = listKey(name);
      const key = listKey(name.toLowerCase());
      const old = readList(tx, oldKey);
      if (old.revision) {
        const current = readList(tx, key);
        const merged = normaliseSubreddits([...current.subreddits, ...old.subreddits].join(" "));
        writeList(tx, key, merged, Math.max(current.revision, old.revision));
        execute(tx, "DELETE FROM lists WHERE id = {:id}", { id: oldKey });
        execute(tx, "DELETE FROM deleted_lists WHERE id = {:id}", { id: oldKey });
      }
    }
  });
}

function groupedCount(count) {
  return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function reply(event, handler) {
  try {
    return event.json(...handler());
  } catch (error) {
    if (error instanceof RequestError) return event.json(error.status, { error: error.message });
    console.error("Unable to process a Redlib Multi list request.");
    return event.json(500, { error: "Unable to process this request." });
  }
}

function handleNormaliseLists(event) {
  return reply(event, () => {
    if (event.request.method !== "POST") return [404, { error: "Unknown list path." }];
    const names = readJson(event, 150000, "Too many list names.")?.names;
    if (
      !Array.isArray(names) ||
      names.length > normaliseListBatchSize ||
      names.some((name) => typeof name !== "string" || !listName.test(name))
    )
      return [
        400,
        { error: `Provide up to ${groupedCount(normaliseListBatchSize)} valid list names.` },
      ];
    mergeLegacy(event.app, names);
    return [
      200,
      {
        names: [...new Set(names.map((name) => name.toLowerCase()))]
          .filter((name) => readList(event.app, listKey(name)).subreddits.length)
          .sort(),
      },
    ];
  });
}

function transferEntries(app, name, key, input, names) {
  const originalDestination = typeof input.destination === "string" ? input.destination.trim() : "";
  const destination = originalDestination.toLowerCase();
  if (!listName.test(destination) || reservedList(destination) || destination === name)
    return [400, { error: "Choose a different valid destination list name." }];
  if (!["copy", "move"].includes(input.action) || !names.length)
    return [400, { error: "Select subreddits to copy or move." }];
  mergeLegacy(app, [originalDestination]);
  return transaction(app, (tx) => {
    const source = readList(tx, key);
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
    const target = readList(tx, destinationKey);
    const combined = [...new Set([...target.subreddits, ...names])].sort();
    if (combined.length > subredditLimit)
      return [
        400,
        { error: `The destination would exceed ${groupedCount(subredditLimit)} subreddits.` },
      ];
    if (combined.length !== target.subreddits.length)
      writeList(tx, destinationKey, combined, target.revision);
    if (input.action === "move") {
      const selected = new Set(names);
      writeList(
        tx,
        key,
        source.subreddits.filter((name) => !selected.has(name)),
        source.revision,
      );
    }
    return [200, readList(tx, key)];
  });
}

function handleList(event, transfer) {
  return reply(event, () => {
    const original = event.request.header.get("X-Redlib-List");
    if (!listName.test(original)) return [404, { error: "Unknown list path." }];
    const name = original.toLowerCase();
    if (reservedList(name))
      return [400, { error: "This name is reserved. Choose another list name." }];
    const app = event.app;
    mergeLegacy(app, [original]);
    const key = listKey(name);
    const stored = readList(app, key);
    if (!transfer && event.request.method === "GET") return [200, stored];
    if (event.request.method !== (transfer ? "POST" : "PUT"))
      return [405, { error: "Method not allowed." }];

    const input = readJson(
      event,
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
      return [
        400,
        { error: `Provide a revision and up to ${groupedCount(limit)} subreddit names.` },
      ];
    let names;
    try {
      names = normaliseSubreddits(input.subreddits.join(" "));
    } catch (error) {
      return [400, { error: error.message }];
    }
    if (names.length > limit)
      return [400, { error: `Use up to ${groupedCount(limit)} subreddits.` }];
    if (transfer) return transferEntries(app, name, key, input, names);

    return transaction(app, (tx) => {
      const latest = readList(tx, key);
      if (latest.revision !== input.revision)
        return [
          409,
          {
            ...latest,
            error: "This list changed elsewhere. The latest list is loaded; try your change again.",
          },
        ];
      writeList(tx, key, names, input.revision);
      return [200, readList(tx, key)];
    });
  });
}

exports.handleList = handleList;
exports.handleNormaliseLists = handleNormaliseLists;
exports.mergeLegacy = mergeLegacy;
exports.readJson = readJson;
exports.RequestError = RequestError;
