import assert from "node:assert/strict";
import test from "node:test";
import redirect from "../website/redirect.js";

test("only plain HTTP on the website apex redirects, preserving paths and queries", () => {
  for (const path of [
    "/",
    "/style.css?cache=one%20two&n=3",
    "//example.test/path",
  ]) {
    const response = redirect.fetch(new Request("http://loom.party" + path));
    assert.equal(response.status, 308);
    assert.equal(response.headers.get("location"), "https://loom.party" + path);
  }
  for (const url of ["https://loom.party/", "http://other.loom.party/"]) {
    assert.equal(redirect.fetch(new Request(url)).status, 404);
  }
});
