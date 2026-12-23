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
  return async (path, data) => {
    const response = await fetch("http://127.0.0.1:" + port + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(data),
      redirect: "error",
    });
    const value = await response.json();
    if (!response.ok)
      throw Object.assign(new Error(value.error ?? "Request failed"), {
        status: response.status,
      });
    return value;
  };
}
