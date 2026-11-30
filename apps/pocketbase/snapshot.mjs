import { copyFile } from "node:fs/promises";
import { join } from "node:path";

const name = "minilab-restic.zip";
const backupPath = `/api/backups/${name}`;
const [source = "/pb/pb_data/backups", destination = "/backup/pb_data.zip"] = process.argv.slice(2);

function setting(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

async function snapshot() {
  const origin = new URL(setting("POCKETBASE_URL"));
  const identity = setting("POCKETBASE_ADMIN_EMAIL");
  const password = setting("POCKETBASE_ADMIN_PASSWORD");
  let token;

  async function request(method, path, body, timeout = 30_000) {
    let response;
    try {
      response = await fetch(new URL(path, origin), {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: {
          ...(token ? { Authorization: token } : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        redirect: "error",
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new Error(`PocketBase ${method} ${path} failed.`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`PocketBase ${method} ${path} returned HTTP ${response.status}.`);
    }
    return response;
  }

  async function readJSON(response, resource) {
    try {
      return await response.json();
    } catch {
      throw new Error(`PocketBase returned invalid JSON for ${resource}.`);
    }
  }

  const auth = await request("POST", "/api/collections/_superusers/auth-with-password", {
    identity,
    password,
  });
  token = (await readJSON(auth, "superuser authentication")).token;
  if (!token) throw new Error("PocketBase did not return a superuser token.");

  const backups = await readJSON(await request("GET", "/api/backups"), "backups");
  if (backups.some((backup) => backup.key === name)) await request("DELETE", backupPath);

  // PocketBase returns only after it has written a consistent archive.
  await request("POST", "/api/backups", { name }, 600_000);
  await copyFile(join(source, name), destination);
  await request("DELETE", backupPath);
}

try {
  process.umask(0o077);
  await snapshot();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
