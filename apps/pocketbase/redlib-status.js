const { readJson, RequestError } = require("./redlib-lists.js");
const { subredditName, unknownStatusCacheSeconds } = require("./redlib-subreddits.cjs");

const cacheKey = "redlib.status";
const tagAttributes = String.raw`(?:[^<>"']|"[^"]*"|'[^']*')*`;

function statusMarker(tag, id, heading = false) {
  const opening = String.raw`<${tag}(?=[\s>])${tagAttributes}\sid\s*=\s*(?:"${id}"|'${id}'|${id})(?=[\s>])${tagAttributes}>`;
  const content = heading ? String.raw`\s*<h1(?=[\s>])${tagAttributes}>` : "";
  return new RegExp(String.raw`${opening}${content}([^<]*)</${heading ? "h1" : tag}\s*>`, "i");
}

const errorHeading = statusMarker("div", "error", true);
const wallHeading = statusMarker("div", "wall", true);
const subredditLabel = statusMarker("p", "sub_name");

function subredditStatus(html, name) {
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

function fetchStatus(origin, name) {
  // PocketBase's HTTP helper follows redirects. Curl's header dump arrives before its body.
  const command = $os.cmd(
    "curl",
    "--disable",
    "--silent",
    "--compressed",
    "--dump-header",
    "-",
    "--no-buffer",
    "--noproxy",
    "*",
    "--proto",
    "=http,https",
    "--max-time",
    "10",
    "--user-agent",
    "Redlib-Multi",
    "--url",
    `${origin}/r/${name}?limit=1`,
  );
  command.env = [];
  let running = false;
  try {
    const stdout = command.stdoutPipe();
    command.start();
    running = true;

    const status = /^HTTP\/\S+ (\d{3})\b/;
    let start = toString(stdout, 12);
    let code = Number(status.exec(start)?.[1]);
    while (code >= 100 && code < 200 && code !== 101) {
      // Discard interim headers before inspecting the next response.
      let separator = start.slice(-4);
      while (separator !== "\r\n\r\n") {
        const byte = toString(stdout, 1);
        if (!byte) return "unknown";
        separator = (separator + byte).slice(-4);
      }
      start = toString(stdout, 12);
      code = Number(status.exec(start)?.[1]);
    }
    if (!(code >= 200 && code < 500) || code === 429 || [301, 302, 303, 307, 308].includes(code))
      return "unknown";

    const response = start + toString(stdout);
    running = false;
    command.wait();
    const separator = response.indexOf("\r\n\r\n");
    if (separator >= 0) return subredditStatus(response.slice(separator + 4), name);
  } catch {
    // A timeout, network block or upstream failure cannot establish a ban.
  } finally {
    if (running) {
      try {
        command.process.kill();
      } catch {
        // Curl may have already exited.
      }
      try {
        command.wait();
      } catch {
        // Curl reports cancellation as a failed exit.
      }
    }
  }
  return "unknown";
}

function checkStatus(e) {
  let name;
  try {
    name = readJson(e, 1024, "Check one subreddit at a time.")?.subreddit;
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    return e.json(error.status, { error: error.message });
  }
  if (typeof name !== "string" || !subredditName.test(name))
    return e.json(400, { error: "Provide a valid subreddit name." });

  const store = e.app.store();
  const cached = Array.from(store.get(cacheKey) || []).find((entry) => entry.name === name);
  if (cached && cached.expires > Date.now()) return e.json(200, { status: cached.status });

  const checkUrl = $os.getenv("REDLIB_CHECK_URL").trim();
  const origin = /^(https?:)\/\/(?:[^/?#@]*@)?([^/?#@]+)/i.exec(checkUrl);
  if (!origin) throw new Error("REDLIB_CHECK_URL must be an HTTP or HTTPS origin.");
  const status = fetchStatus(`${origin[1]}//${origin[2]}`, name);
  const expires = Date.now() + (status === "unknown" ? unknownStatusCacheSeconds * 1000 : 900000);

  store.setFunc(cacheKey, (previous) => {
    const entries = Array.from(previous || []);
    if (entries.length >= 1000) entries.shift();
    const index = entries.findIndex((entry) => entry.name === name);
    const entry = { name, status, expires };
    if (index < 0) entries.push(entry);
    else entries[index] = entry;
    return entries;
  });

  return e.json(200, { status });
}

module.exports = { checkStatus, subredditStatus };
