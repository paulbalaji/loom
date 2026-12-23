import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export function client(key) {
  const token =
    process.env[key] ??
    parseEnv(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8"))[
      key
    ];
  if (!token) throw new Error("Run npm run setup first");
  return loopback(token, 8787);
}

export function loopback(token, port) {
  return async (path, data, signal) => {
    const response = await fetch("http://127.0.0.1:" + port + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(data),
      redirect: "error",
      signal,
    });
    if (response.ok) return response.json();
    // Even a plain-text error from the local server has an HTTP status.
    const value = await response.json().catch(() => null);
    signal?.throwIfAborted();
    throw Object.assign(new Error(value?.error ?? "Request failed"), {
      status: response.status,
    });
  };
}
