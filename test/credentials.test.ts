import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { test } from "bun:test";
import { ConfigError } from "../src/errors.js";
import {
  createCredentialsFile,
  escapeOptionValue,
  renderClientConfig,
} from "../src/mysql/credentials.js";

test("renderClientConfig escapes quotes and backslashes", () => {
  const content = renderClientConfig({
    host: "127.0.0.1",
    port: 3306,
    user: "server_user",
    password: 'pa"ss\\word',
  });

  assert.match(content, /^\[client\]\n/);
  assert.match(content, /host="127\.0\.0\.1"/);
  assert.match(content, /port=3306/);
  assert.match(content, /user="server_user"/);
  assert.match(content, /password="pa\\"ss\\\\word"/);
});

test("renderClientConfig omits an empty password", () => {
  const content = renderClientConfig({
    host: "localhost",
    port: 3306,
    user: "root",
    password: "",
  });
  assert.ok(!content.includes("password="));
});

test("renderClientConfig rejects newlines", () => {
  assert.throws(
    () =>
      renderClientConfig({
        host: "localhost",
        port: 3306,
        user: "root",
        password: "a\nb",
      }),
    ConfigError,
  );
});

test("escapeOptionValue escapes backslash and double quote", () => {
  assert.equal(escapeOptionValue('a\\b"c'), 'a\\\\b\\"c');
});

test("createCredentialsFile writes a 0600 file and cleans up", async () => {
  const credentials = await createCredentialsFile({
    host: "127.0.0.1",
    port: 3307,
    user: "backup_user",
    password: "secret",
  });

  const info = await stat(credentials.path);
  assert.equal(info.mode & 0o777, 0o600);

  const content = await readFile(credentials.path, "utf8");
  assert.match(content, /host="127\.0\.0\.1"/);
  assert.match(content, /port=3307/);
  assert.match(content, /user="backup_user"/);
  assert.match(content, /password="secret"/);

  await credentials.cleanup();
  await assert.rejects(stat(credentials.path));
  await credentials.cleanup();
});
