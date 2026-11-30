const maxListNameLength = 128;
const normaliseListBatchSize = 1000;
const unknownStatusCacheSeconds = 60;

const listName = new RegExp(`^[a-zA-Z0-9_-]{1,${maxListNameLength}}$`);
const subredditName = /^[a-z0-9_]{2,21}$/;

// /health is the probe endpoint, so no list can use that name.
const reservedList = (name) => name.toLowerCase() === "health";

function normaliseSubreddits(input) {
  const tokens = String(input)
    .trim()
    .toLowerCase()
    .replace(/https?:\/\/[^\s/]+\/(?:r\/)?/g, "")
    .split(/[\s,+]+/)
    .filter(Boolean)
    .map((value) => value.replace(/^\/?r\//, "").replace(/\/$/, ""));
  const invalid = tokens.filter((value) => !subredditName.test(value));
  if (invalid.length)
    throw new Error(`Invalid subreddit: ${invalid[0]}. Use 2–21 letters, numbers or underscores.`);
  return [...new Set(tokens)].sort();
}

function multiredditUrl(subreddits, redlibUrl) {
  if (!subreddits.length) return null;
  return `${redlibUrl}/r/${subreddits.join("+")}`;
}

exports.listName = listName;
exports.maxListNameLength = maxListNameLength;
exports.multiredditUrl = multiredditUrl;
exports.normaliseListBatchSize = normaliseListBatchSize;
exports.normaliseSubreddits = normaliseSubreddits;
exports.reservedList = reservedList;
exports.subredditName = subredditName;
exports.unknownStatusCacheSeconds = unknownStatusCacheSeconds;
