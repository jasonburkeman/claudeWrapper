import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveProjectFile } from "../src/files.ts";

// A real folder, so symlink checks work: <tmp>/demo (project), <tmp>/outside (secret).
const top = realpathSync.native(mkdtempSync(join(tmpdir(), "cw-files-")));
const root = join(top, "demo");
mkdirSync(join(root, "src"), { recursive: true });
mkdirSync(join(top, "outside"));
writeFileSync(join(top, "outside", "secret.txt"), "x");
writeFileSync(join(root, "src", "a.ts"), "x");
// "junction" works on Windows without admin rights and is ignored elsewhere.
symlinkSync(join(top, "outside"), join(root, "link"), "junction");

test("normal paths resolve inside root", () => {
  assert.equal(resolveProjectFile(root, "src/a.ts"), join(root, "src", "a.ts"));
  assert.equal(resolveProjectFile(root, "./src/a.ts"), join(root, "src", "a.ts"));
  assert.equal(resolveProjectFile(root, "src/../src/a.ts"), join(root, "src", "a.ts"));
});

test("a file that doesn't exist yet inside root is fine", () => {
  assert.equal(resolveProjectFile(root, "src/new.ts"), join(root, "src", "new.ts"));
});

test("escapes are refused", () => {
  for (const rel of ["../outside/secret.txt", "src/../../outside/secret.txt", "src/../../../etc/passwd", "..", "../demo-evil/x", "../demo2/file"]) {
    assert.equal(resolveProjectFile(root, rel), null, JSON.stringify(rel));
  }
});

test("absolute paths are refused", () => {
  assert.equal(resolveProjectFile(root, "/etc/passwd"), null);
  assert.equal(resolveProjectFile(root, resolve(top, "outside", "secret.txt")), null);
});

test("null byte is refused", () => {
  assert.equal(resolveProjectFile(root, "src/a.ts\0.png"), null);
});

test("symlink or junction leading outside is refused", () => {
  assert.equal(resolveProjectFile(root, "link/secret.txt"), null);
  assert.equal(resolveProjectFile(root, "link"), null);
});

test("root itself is not a file", () => {
  assert.equal(resolveProjectFile(root, ""), null);
  assert.equal(resolveProjectFile(root, "."), null);
});
