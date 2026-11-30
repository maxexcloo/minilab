import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

assert.ok(process.env.REDLIB_MULTI_BINARY, "REDLIB_MULTI_BINARY is required");

export const serverBinary = resolve(process.env.REDLIB_MULTI_BINARY);
export const serverDirectory = fileURLToPath(new URL("..", import.meta.url));

export function serverEnvironment(dataDirectory) {
  return {
    DATA_DIRECTORY: dataDirectory,
    HOST: "127.0.0.1",
    PORT: "0",
    REDLIB_CHECK_URL: "http://redlib.example:8080",
    REDLIB_URL: "https://feed.example",
  };
}

export async function startServer(dataDirectory, settings, cwd = serverDirectory) {
  const child = spawn(serverBinary, [], {
    cwd,
    env: { ...serverEnvironment(dataDirectory), ...settings },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (errors += chunk));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  };

  try {
    const timeout = AbortSignal.timeout(10_000);
    const listening = new Promise((resolve, reject) => {
      lines.on("line", (line) => {
        const address = line.match(/^Redlib Multi listening on (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
        if (address) resolve(address);
      });
      timeout.addEventListener("abort", () => reject(timeout.reason), { once: true });
    });
    const base = await Promise.race([
      listening,
      exited.then(() => {
        throw new Error(`Redlib Multi exited before listening. ${errors}`);
      }),
    ]);
    const response = await fetch(base + "/health", { signal: timeout });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
    return { base, [Symbol.asyncDispose]: stop };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    lines.close();
    child.stdout.resume();
  }
}
