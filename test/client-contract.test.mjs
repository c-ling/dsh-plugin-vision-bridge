import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

function extractObject(source, marker) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing marker ${marker}`);
  const brace = source.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(brace, i + 1);
    }
  }
  assert.fail(`unterminated object after ${marker}`);
}

test("client bundle identity matches package name and export face", () => {
  assert.match(source, /window\.__ModuleLoader__\.load\(\{\s*id: "dsh-plugin-vision-bridge"/);
  assert.match(source, /exports\.apply = apply;/);
  assert.match(source, /exports\.name = pluginName;/);
  assert.equal(packageJson.name, "dsh-plugin-vision-bridge");
  assert.match(source, /var inject = \["slots", "locale", "sessions", "conversation", "conversationEvents", "connection", "remote", "settingsScope"\];/);
});

test("package manifest is a dual-face web client plugin", () => {
  assert.equal(packageJson.main, "lib/index.js");
  assert.equal(packageJson.exports["."].default, "./lib/index.js");
  assert.equal(packageJson.exports["./client"].default, "./lib/client.js");
  assert.equal(packageJson.exports["./package.json"], "./package.json");
  assert.equal(packageJson.dsh.client.platform, "web");
  assert.equal(packageJson.dsh.client.immediately, true);
});

test("zh/en dictionaries are exactly key-equal", () => {
  const literal = extractObject(source, "var DICT = ");
  const dict = vm.runInNewContext(`(${literal})`);
  assert.deepEqual(Object.keys(dict.zh).sort(), Object.keys(dict.en).sort());
});

test("dictionary values keep {name}/{error}/{baseUrl} placeholders aligned", () => {
  const literal = extractObject(source, "var DICT = ");
  const dict = vm.runInNewContext(`(${literal})`);
  for (const key of Object.keys(dict.zh)) {
    const zhPlaceholders = [...dict.zh[key].matchAll(/\{([^}]+)\}/g)].map((match) => match[1]).sort();
    const enPlaceholders = [...dict.en[key].matchAll(/\{([^}]+)\}/g)].map((match) => match[1]).sort();
    assert.deepEqual(zhPlaceholders, enPlaceholders, `placeholder mismatch for ${key}`);
  }
});

test("text-bearing slot entries carry locale: NS and the send path is disposable", () => {
  const localeEntries = [...source.matchAll(/locale: NS,/g)];
  assert.ok(localeEntries.length >= 3, "settings/upload/chat-node entries must declare locale");
  assert.match(source, /installSendSessionWrapper\(ctx, conversation, t\);/);
  assert.match(source, /return function \(\) \{\s*conversation\.sendSession = original;/);
  assert.match(source, /conversationEvents\.register\(visionImageDefinition\)/);
  assert.match(source, /conversation\.sendSession = bridgedSendSession;/);
});

test("client CSS uses DSW alias tokens and no raw colors/grays", () => {
  const cssStart = source.indexOf("style.textContent = [");
  const cssEnd = source.indexOf("].join(\"\\n\")", cssStart);
  assert.notEqual(cssStart, -1, "missing css block");
  assert.ok(cssEnd > cssStart);
  const css = source.slice(cssStart, cssEnd);
  assert.match(css, /var\(--dsw-alias-/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(css, /\brgba?\(/);
  assert.doesNotMatch(css, /\bhsla?\(/);
});

test("host identity and storage path match the package identity", async () => {
  const hostSource = await readFile(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.match(hostSource, /export const name = "dsh-plugin-vision-bridge";/);
  assert.match(hostSource, /storages", name\)/);
  assert.match(hostSource, /"\/dsh-plugin-vision-bridge\/config"/);
  assert.match(hostSource, /"\/dsh-plugin-vision-bridge\/prepare"/);
});
