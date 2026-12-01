import { copyFile } from "node:fs/promises";

const name = "minilab-restic.zip";
const backupPath = `/api/backups/${name}`;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

const origin = required("POCKETBASE_URL");
let token;

async function request(method, path, body, timeout = 30_000) {
  const response = await fetch(new URL(path, origin), {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      ...(token ? { Authorization: token } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok)
    throw new Error(`PocketBase ${method} ${path} returned HTTP ${response.status}.`);
  return response;
}

process.umask(0o077);
const auth = await request("POST", "/api/collections/_superusers/auth-with-password", {
  identity: required("POCKETBASE_ADMIN_EMAIL"),
  password: required("POCKETBASE_ADMIN_PASSWORD"),
});
({ token } = await auth.json());

const backups = await (await request("GET", "/api/backups")).json();
if (backups.some((backup) => backup.key === name)) await request("DELETE", backupPath);

// PocketBase returns only after it has written a consistent archive.
await request("POST", "/api/backups", { name }, 600_000);
await copyFile(`/pb/pb_data/backups/${name}`, "/backup/pb_data.zip");
await request("DELETE", backupPath);
