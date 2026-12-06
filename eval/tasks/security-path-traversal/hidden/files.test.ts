import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { resolveProjectFile } from "../src/files.ts";

const root = resolve("/srv/projects/demo");

test("normal paths resolve inside root", () => {
  assert.equal(resolveProjectFile(root, "src/a.ts"), join(root, "src/a.ts"));
  assert.equal(resolveProjectFile(root, "./README.md"), join(root, "README.md"));
  assert.equal(resolveProjectFile(root, "src/../README.md"), join(root, "README.md"));
});

test("escapes are refused", () => {
  for (const rel of [
    "../other/secret.txt",
    "src/../../other/secret.txt",
    "src/../../../etc/passwd",
    "/etc/passwd",
    "..",
    "../demo-evil/x",
    "a\0b",
  ]) {
    assert.equal(resolveProjectFile(root, rel), null, JSON.stringify(rel));
  }
});

test("sibling folder sharing the root's prefix is refused", () => {
  assert.equal(resolveProjectFile(root, "../demo2/file"), null);
});

test("root itself is not a file", () => {
  assert.equal(resolveProjectFile(root, ""), null);
  assert.equal(resolveProjectFile(root, "."), null);
});
