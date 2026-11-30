import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const appDirectory = fileURLToPath(new URL("../", import.meta.url));
const hooksDirectory = fileURLToPath(new URL("../../pocketbase/", import.meta.url));
const password = randomBytes(24).toString("hex");

export function integrationTest(name, run) {
  const { REDLIB_NGINX_BINARY, REDLIB_POCKETBASE_BINARY } = process.env;
  assert.equal(
    Boolean(REDLIB_NGINX_BINARY),
    Boolean(REDLIB_POCKETBASE_BINARY),
    "Set both REDLIB_NGINX_BINARY and REDLIB_POCKETBASE_BINARY",
  );
  test(name, { skip: !REDLIB_POCKETBASE_BINARY }, run);
}

async function unusedPort() {
  const socket = createServer();
  await once(socket.listen(0, "127.0.0.1"), "listening");
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function startServer(name, binary, port, args, cwd, env, stdio = "ignore") {
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(resolve(binary), args, { cwd, env, stdio });
  const exited = once(child, "exit");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  };
  try {
    const timeout = AbortSignal.timeout(10_000);
    const started = async () => {
      while (!timeout.aborted) {
        try {
          const response = await fetch(base + "/health", { signal: timeout });
          if (response.ok) {
            await response.arrayBuffer();
            return;
          }
        } catch {}
        await setTimeout(25, undefined, { signal: timeout });
      }
      throw timeout.reason;
    };
    await Promise.race([
      started(),
      exited.then(([code]) => {
        throw new Error(`${name} exited before it was ready (${code}).`);
      }),
    ]);
    return { base, [Symbol.asyncDispose]: stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function startRedlib(
  dataDirectory,
  {
    checkUrl = "http://redlib.example:8080",
    redlibUrl = "https://feed.example",
    studioUrl = "",
    assets = join(appDirectory, "dist"),
  } = {},
) {
  const port = await unusedPort();
  const address = `127.0.0.1:${port}`;
  const backend = await startServer(
    "PocketBase",
    process.env.REDLIB_POCKETBASE_BINARY,
    port,
    [
      "serve",
      `--http=${address}`,
      `--dir=${dataDirectory}`,
      `--hooksDir=${hooksDirectory}`,
      "--dev=false",
      "--automigrate=false",
      "--hooksWatch=false",
    ],
    dataDirectory,
    {
      PATH: process.env.PATH,
      POCKETBASE_ADMIN_EMAIL: "redlib-test@example.invalid",
      POCKETBASE_ADMIN_PASSWORD: password,
      POCKETBASE_OIDC_CLIENT_ID: "pocketbase-test",
      POCKETBASE_OIDC_CLIENT_SECRET: password,
      POCKETBASE_OIDC_INTERNAL_URL: "http://id.example.invalid",
      POCKETBASE_OIDC_ISSUER: "https://id.example.invalid",
      POCKETBASE_PUBLIC_URL: "https://pocketbase.example.invalid",
      POCKETBASE_SMTP_FROM: "pocketbase@example.invalid",
      POCKETBASE_SMTP_HOST: "smtp.example.invalid",
      POCKETBASE_SMTP_PASSWORD: password,
      POCKETBASE_SMTP_PORT: "465",
      REDLIB_CHECK_URL: checkUrl,
      REDLIB_MULTI_HOST: "127.0.0.1",
    },
  );
  const nginxDirectory = mkdtempDisposableSync(join(tmpdir(), "redlib-multi-nginx-"));
  try {
    const nginxPort = await unusedPort();
    const config = join(nginxDirectory.path, "nginx.conf");
    const values = {
      POCKETBASE_HOST: address,
      REDLIB_STUDIO_URL: studioUrl,
      REDLIB_URL: redlibUrl,
    };
    const template = readFileSync(join(appDirectory, "nginx.conf"), "utf8")
      .replaceAll("/tmp", nginxDirectory.path)
      .replaceAll("/www", assets)
      .replace(/\b8080\b/, `127.0.0.1:${nginxPort}`)
      .replace(/\$\{(POCKETBASE_HOST|REDLIB_STUDIO_URL|REDLIB_URL)\}/g, (_, key) => values[key]);
    writeFileSync(config, template);
    const nginx = await startServer(
      "nginx",
      process.env.REDLIB_NGINX_BINARY,
      nginxPort,
      ["-c", config, "-p", nginxDirectory.path, "-e", "stderr", "-g", "daemon off;"],
      nginxDirectory.path,
      {},
      ["ignore", "ignore", "inherit"],
    );
    return {
      base: nginx.base,
      backend: backend.base,
      async [Symbol.asyncDispose]() {
        try {
          await nginx[Symbol.asyncDispose]();
        } finally {
          nginxDirectory.remove();
          await backend[Symbol.asyncDispose]();
        }
      },
    };
  } catch (error) {
    nginxDirectory.remove();
    await backend[Symbol.asyncDispose]();
    throw error;
  }
}
