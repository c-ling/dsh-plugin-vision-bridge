import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_CONFIG,
  MAX_CONFIG_BYTES,
  VisionBridgeError,
  apply,
  buildVisionContextMessage,
  buildVisionImageData,
  decodeCanonicalBase64,
  describeImageWithApi,
  findVisionImage,
  findVisionImagesByDraftId,
  mergeSecrets,
  normalizeConfig,
  parsePreparePayload,
  redactConfig,
  sniffImage,
  visionDir,
} from "../lib/index.js";

// ── image fixtures ─────────────────────────────────────────────────────────

function pngBuf(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  Buffer.from("IHDR").copy(buf, 12);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function gifBuf(width, height) {
  const buf = Buffer.alloc(16);
  Buffer.from("GIF89a").copy(buf, 0);
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function jpegBuf(width, height) {
  const buf = Buffer.alloc(20);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(17, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  return buf;
}

function webpBuf(width, height) {
  const buf = Buffer.alloc(30);
  Buffer.from("RIFF").copy(buf, 0);
  buf.writeUInt32LE(22, 4);
  Buffer.from("WEBP").copy(buf, 8);
  Buffer.from("VP8X").copy(buf, 12);
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >>> 8) & 0xff;
  buf[26] = (w >>> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >>> 8) & 0xff;
  buf[29] = (h >>> 16) & 0xff;
  return buf;
}

function imagePayload(draftId, buf, mediaType, name = "shot.png") {
  return { draftId, mediaType, data: buf.toString("base64"), name };
}

// ── config / image pure functions ─────────────────────────────────────────

test("normalizeConfig falls back to defaults for corrupt input", () => {
  assert.deepEqual(normalizeConfig(null), DEFAULT_CONFIG);
  const config = normalizeConfig({
    vision: { baseUrl: " https://example.com/v1/ ", model: " qwen-vl-max ", apiKey: "sk", prompt: "p", timeoutMs: 99 },
    limits: { maxImageBytes: -1, maxImagesPerMessage: 999, maxMessageImageBytes: "big", maxImagePixels: Number.NaN },
  });
  assert.equal(config.vision.baseUrl, "https://example.com/v1/");
  assert.equal(config.vision.model, "qwen-vl-max");
  assert.equal(config.vision.timeoutMs, 99);
  assert.equal(config.limits.maxImageBytes, 1024); // clamped to the lower bound
  assert.equal(config.limits.maxImagesPerMessage, 50);
});

test("redactConfig blanks apiKey and mergeSecrets keeps/clears stored keys", () => {
  const redacted = redactConfig({ vision: { baseUrl: "https://x", model: "m", apiKey: "sk-secret" } });
  assert.equal(redacted.config.vision.apiKey, "");
  assert.equal(redacted.secretSet["vision.apiKey"], true);

  const stored = { vision: { baseUrl: "https://x", model: "m", apiKey: "old" } };
  const kept = mergeSecrets(stored, { vision: { baseUrl: "https://x", model: "m", apiKey: "" } }, []);
  assert.equal(kept.vision.apiKey, "old");

  const replaced = mergeSecrets(stored, { vision: { baseUrl: "https://x", model: "m", apiKey: "new" } }, []);
  assert.equal(replaced.vision.apiKey, "new");

  const cleared = mergeSecrets(stored, { vision: { baseUrl: "https://x", model: "m", apiKey: "" } }, ["vision.apiKey"]);
  assert.equal(cleared.vision.apiKey, "");
});

test("sniffImage reads PNG/GIF/JPEG/WebP dimensions and rejects other bytes", () => {
  assert.deepEqual(sniffImage(pngBuf(64, 32)), { mediaType: "image/png", width: 64, height: 32 });
  assert.deepEqual(sniffImage(gifBuf(20, 10)), { mediaType: "image/gif", width: 20, height: 10 });
  assert.deepEqual(sniffImage(jpegBuf(1280, 720)), { mediaType: "image/jpeg", width: 1280, height: 720 });
  assert.deepEqual(sniffImage(webpBuf(640, 480)), { mediaType: "image/webp", width: 640, height: 480 });
  assert.equal(sniffImage(Buffer.from("not an image")), null);
});

test("decodeCanonicalBase64 rejects non-canonical base64", () => {
  const png = pngBuf(8, 8);
  const canonical = png.toString("base64");
  assert.deepEqual(decodeCanonicalBase64(canonical), png);
  assert.deepEqual(decodeCanonicalBase64("SGVsbG8="), Buffer.from("Hello"));
  assert.equal(decodeCanonicalBase64("SGVsbG8"), null); // missing padding
  assert.equal(decodeCanonicalBase64("SGVsbG8==="), null); // excessive padding
  assert.equal(decodeCanonicalBase64("not base64"), null);
  assert.equal(decodeCanonicalBase64(""), null);
});

test("parsePreparePayload maps every stable validation code", () => {
  const limits = { maxImageBytes: 64, maxImagesPerMessage: 2, maxMessageImageBytes: 64, maxImagePixels: 100 };
  const png = pngBuf(8, 8);
  const payload = { sessionId: "s1", text: "", images: [imagePayload("d1", png, "image/png")] };

  assert.throws(() => parsePreparePayload(null, limits), (error) => error.code === "invalid-content");
  assert.throws(() => parsePreparePayload({ ...payload, images: [] }, limits), (error) => error.code === "invalid-content");

  const bad64 = { ...payload, images: [{ ...imagePayload("d1", png, "image/png"), data: "!!!" }] };
  assert.throws(() => parsePreparePayload(bad64, limits), (error) => error.code === "invalid-image-base64");

  const badType = { ...payload, images: [imagePayload("d1", png, "image/svg+xml")] };
  assert.throws(() => parsePreparePayload(badType, limits), (error) => error.code === "unsupported-image-type");

  const mismatched = { ...payload, images: [imagePayload("d1", gifBuf(8, 8), "image/png")] };
  assert.throws(() => parsePreparePayload(mismatched, limits), (error) => error.code === "unsupported-image-type");

  const paddedPng = Buffer.concat([pngBuf(8, 8), Buffer.alloc(80)]);
  const large = { ...payload, images: [imagePayload("d1", paddedPng, "image/png")] };
  assert.throws(() => parsePreparePayload(large, { ...limits, maxImagePixels: 100000 }), (error) => error.code === "image-too-large");

  const tooManyPixels = { ...payload, images: [imagePayload("d1", pngBuf(20, 20), "image/png")] };
  assert.throws(() => parsePreparePayload(tooManyPixels, { ...limits, maxImageBytes: 4096 }), (error) => error.code === "image-pixels-exceeded");

  const tooMany = { ...payload, images: ["d1", "d2", "d3"].map((id) => imagePayload(id, png, "image/png")) };
  assert.throws(() => parsePreparePayload(tooMany, limits), (error) => error.code === "too-many-images");

  const aggregate = {
    ...payload,
    images: [imagePayload("d1", png, "image/png"), imagePayload("d2", png, "image/png")],
  };
  assert.throws(() => parsePreparePayload(aggregate, { ...limits, maxImageBytes: 64, maxMessageImageBytes: 40 }), (error) => error.code === "images-too-large");
});

test("buildVisionImageData keeps the standard image block and buildVisionContextMessage is English", () => {
  const ref = { attachmentId: "att-1", mediaType: "image/png", bytes: 33, width: 8, height: 8, name: "shot.png" };
  const image = { draftId: "d1", attachment: ref, name: "shot.png", description: "A small screenshot" };
  const data = buildVisionImageData(image);
  assert.equal(data.message.content[0].type, "image");
  assert.equal(data.message.content[0].attachment.attachmentId, "att-1");
  assert.equal(data.images[0].draftId, "d1");
  assert.equal(data.images[0].description, "A small screenshot");

  const context = buildVisionContextMessage(0, image, "A small screenshot");
  assert.equal(context.role, "user");
  assert.match(context.content[0].text, /image 1/);
  assert.match(context.content[0].text, /8×8/);
  assert.match(context.content[0].text, /attachmentId: att-1/);
  assert.match(context.content[0].text, /A small screenshot/);
  assert.equal(context.source.plugin, "dsh-plugin-vision-bridge");
});

// ── route/apply fixtures ──────────────────────────────────────────────────

function makeReq(method, url, body) {
  const chunks = body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(body)];
  return {
    method,
    url,
    [Symbol.asyncIterator]() {
      let i = 0;
      return { next: async () => (i < chunks.length ? { value: chunks[i++], done: false } : { done: true }) };
    },
  };
}

function makeRes() {
  return {
    status: 0,
    headers: {},
    body: Buffer.alloc(0),
    writeHead(status, headers) {
      this.status = status;
      Object.assign(this.headers, headers);
    },
    end(body) {
      this.body = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""));
    },
  };
}

function makeSession(id, seedEvents = []) {
  const events = seedEvents.map((event, index) => Object.assign({}, event, { seq: index }));
  return {
    id,
    sessionId: id,
    get events() { return events; },
    append(type, data, opts) {
      const event = {
        type,
        seq: events.length,
        time: Date.now(),
        data: JSON.parse(JSON.stringify(data)),
      };
      if (opts && opts.surfaceOp !== undefined) event.surfaceOp = opts.surfaceOp;
      events.push(event);
      return event;
    },
  };
}

function makeAttachments() {
  const byId = new Map();
  let counter = 0;
  return {
    byId,
    saved: [],
    async saveImage(input) {
      const info = sniffImage(Buffer.from(input.data));
      if (info === null || info.mediaType !== input.mediaType) {
        const error = new Error("invalid image");
        error.code = "INVALID_IMAGE";
        throw error;
      }
      counter += 1;
      const ref = {
        attachmentId: `att-${counter}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: info.width,
        height: info.height,
        ...input.name === undefined ? {} : { name: input.name },
      };
      byId.set(ref.attachmentId, { ref, data: Buffer.from(input.data) });
      this.saved.push(ref);
      return ref;
    },
    async readImage(ref) {
      const found = byId.get(ref.attachmentId);
      if (found === undefined) throw new Error(`missing attachment ${ref.attachmentId}`);
      return { ref, data: found.data };
    },
  };
}

function visionFetch(description) {
  const calls = [];
  async function impl(url, options) {
    const body = JSON.parse(options.body);
    calls.push({ url, options, prompt: body.messages[0].content[0].text });
    assert.equal(body.stream, false);
    assert.equal(body.max_tokens, 1024);
    assert.equal(body.messages[0].content[0].type, "text");
    assert.equal(body.messages[0].content[1].type, "image_url");
    assert.match(body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
    return {
      ok: true,
      status: 200,
      async text() { return JSON.stringify({ choices: [{ message: { content: description } }] }); },
    };
  }
  impl.calls = calls;
  return impl;
}

function makeContext(directory, { sessions = new Map(), attachments = makeAttachments(), fetchImpl = visionFetch("A small screenshot.") } = {}) {
  const routes = [];
  const registeredTools = [];
  const ctx = {
    logger: { warn() {}, error() {} },
    effect(fn) {
      const dispose = fn();
      return typeof dispose === "function" ? dispose : () => {};
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    tools: {
      register(definition) {
        registeredTools.push(definition);
        return () => {};
      },
    },
    sessions: { get: (id) => sessions.get(id) },
    attachments,
  };
  apply(ctx, { directory, fetchImpl });
  return { ctx, routes, registeredTools, sessions, attachments, fetchImpl };
}

async function call(routes, method, path, body) {
  const route = routes.find((entry) => entry.path === path);
  assert.ok(route, `route not registered: ${path}`);
  const res = makeRes();
  await route.handler(makeReq(method, path, body), res);
  return res;
}

const json = (res) => JSON.parse(res.body.toString("utf8"));

let directory;
let context;
let session;
const png = pngBuf(32, 16);

test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), "dsh-plugin-vision-bridge-test-"));
  session = makeSession("session-1");
  context = makeContext(directory, {
    sessions: new Map([["session-1", session]]),
    fetchImpl: visionFetch("A small screenshot."),
  });
});

test.after(async () => {
  await rm(directory, { recursive: true, force: true });
});

test("registers one route per path with GET/POST config, GET logs and POST prepare", () => {
  const paths = context.routes.map((route) => route.path).sort();
  assert.deepEqual(paths, [
    "/dsh-plugin-vision-bridge/config",
    "/dsh-plugin-vision-bridge/logs",
    "/dsh-plugin-vision-bridge/prepare",
  ]);
  assert.equal(context.registeredTools[0].name, "describe_image");
});

test("wrong method returns 405 with the stable envelope", async () => {
  const res = await call(context.routes, "PATCH", "/dsh-plugin-vision-bridge/config");
  assert.equal(res.status, 405);
  assert.equal(json(res).ok, false);
  assert.equal(json(res).error.code, "method-not-allowed");
});

test("config GET returns defaults, POST stores redacted key, empty keeps it, clear removes it", async () => {
  const initial = await call(context.routes, "GET", "/dsh-plugin-vision-bridge/config");
  assert.equal(initial.status, 200);
  assert.equal(json(initial).config.vision.apiKey, "");
  assert.equal(json(initial).secretSet["vision.apiKey"], false);

  const saved = await call(context.routes, "POST", "/dsh-plugin-vision-bridge/config", JSON.stringify({
    config: { vision: { baseUrl: "https://vision.example/v1", model: "qwen-vl-max", apiKey: "sk-first" } },
  }));
  assert.equal(saved.status, 200);
  assert.equal(json(saved).config.vision.baseUrl, "https://vision.example/v1");
  assert.equal(json(saved).config.vision.apiKey, "");
  assert.equal(json(saved).secretSet["vision.apiKey"], true);

  const kept = await call(context.routes, "POST", "/dsh-plugin-vision-bridge/config", JSON.stringify({
    config: { vision: { baseUrl: "https://vision.example/v1", model: "qwen-vl-max", apiKey: "" } },
  }));
  assert.equal(json(kept).secretSet["vision.apiKey"], true);
  const rawConfig = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
  assert.equal(rawConfig.vision.apiKey, "sk-first");

  const cleared = await call(context.routes, "POST", "/dsh-plugin-vision-bridge/config", JSON.stringify({
    config: { vision: { baseUrl: "https://vision.example/v1", model: "qwen-vl-max", apiKey: "" } },
    clearSecrets: ["vision.apiKey"],
  }));
  assert.equal(json(cleared).secretSet["vision.apiKey"], false);
});

test("prepare success appends one vision/image + one context message and describes each image", async () => {
  const res = await call(context.routes, "POST", "/dsh-plugin-vision-bridge/prepare", JSON.stringify({
    sessionId: "session-1",
    text: "What is in this image?",
    images: [imagePayload("draft-1", png, "image/png")],
  }));
  assert.equal(res.status, 200);
  const data = json(res);
  assert.equal(data.ok, true);
  assert.equal(data.text, "What is in this image?");
  assert.equal(data.images.length, 1);
  assert.equal(data.images[0].draftId, "draft-1");
  assert.equal(data.images[0].description, "A small screenshot.");
  assert.equal(data.images[0].width, 32);
  assert.equal(data.images[0].height, 16);

  const events = session.events;
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "vision/image");
  assert.equal(events[0].surfaceOp, undefined);
  assert.equal(events[0].data.message.content[0].type, "image");
  assert.equal(events[1].type, "user/message");
  assert.equal(events[1].surfaceOp, "append");
  assert.equal(events[1].data.role, "user");
  assert.match(events[1].data.content[0].text, /A small screenshot\./);
  assert.equal(context.fetchImpl.calls.length, 1);
  assert.equal(context.attachments.saved.length, 1);
});

test("deferred prepare with multiple images writes attachment ids into model-visible context", async () => {
  const deferSession = makeSession("session-defer");
  const deferContext = makeContext(directory, {
    sessions: new Map([["session-defer", deferSession]]),
    fetchImpl: async () => { throw new Error("defer must not call vision API"); },
  });
  const res = await call(deferContext.routes, "POST", "/dsh-plugin-vision-bridge/prepare", JSON.stringify({
    sessionId: "session-defer",
    text: "描述这两张图片",
    defer: true,
    images: [
      imagePayload("draft-1", png, "image/png", "2 (1).jpg"),
      imagePayload("draft-2", png, "image/png", "2 (2).jpg"),
    ],
  }));
  assert.equal(res.status, 200);
  const data = json(res);
  assert.equal(data.images.length, 2);
  assert.equal(data.images[0].description, "");
  assert.equal(data.images[1].description, "");
  const events = deferSession.events;
  assert.equal(events.length, 4);
  const contextMessages = events.filter((event) => event.type === "user/message" && event.data?.source?.plugin === "dsh-plugin-vision-bridge");
  assert.equal(contextMessages.length, 2);
  assert.match(contextMessages[0].data.content[0].text, /imageId "att-1"/);
  assert.match(contextMessages[1].data.content[0].text, /imageId "att-2"/);
  assert.match(contextMessages[0].data.content[0].text, /2 \(1\)\.jpg/);
  assert.match(contextMessages[1].data.content[0].text, /2 \(2\)\.jpg/);
  assert.doesNotMatch(contextMessages[0].data.content[0].text, /undefined/);
});


test("GET logs returns recorded vision API calls newest first", async () => {
  const res = await call(context.routes, "GET", "/dsh-plugin-vision-bridge/logs");
  assert.equal(res.status, 200);
  const data = json(res);
  assert.equal(data.ok, true);
  assert.ok(Array.isArray(data.logs));
  assert.ok(data.logs.length >= 1);
  assert.equal(data.logs[0].kind, "prepare");
  assert.equal(data.logs[0].ok, true);
  assert.equal(data.logs[0].model, "qwen-vl-max");
  assert.equal(data.logs[0].baseUrl, "https://vision.example/v1");
  assert.equal(data.logs[0].sessionId, "session-1");
  assert.equal(data.logs[0].image.draftId, "draft-1");
});

test("same draftId retry is idempotent and skips API + event append", async () => {
  const before = session.events.length;
  const attachmentsBefore = context.attachments.saved.length;
  const fetchCallsBefore = context.fetchImpl.calls.length;
  const res = await call(context.routes, "POST", "/dsh-plugin-vision-bridge/prepare", JSON.stringify({
    sessionId: "session-1",
    text: "Retry after prompt failure",
    images: [imagePayload("draft-1", png, "image/png")],
  }));
  assert.equal(res.status, 200);
  assert.equal(json(res).images[0].description, "A small screenshot.");
  assert.equal(session.events.length, before);
  assert.equal(context.attachments.saved.length, attachmentsBefore);
  assert.equal(context.fetchImpl.calls.length, fetchCallsBefore);
});

test("vision API failure returns vision-api-failed and appends zero events", async () => {
  const failing = makeContext(directory, {
    sessions: new Map([["session-fail", makeSession("session-fail")]]),
    fetchImpl: async () => ({ ok: false, status: 500, async text() { return "nope"; } }),
  });
  const res = await call(failing.routes, "POST", "/dsh-plugin-vision-bridge/prepare", JSON.stringify({
    sessionId: "session-fail",
    text: "hello",
    images: [imagePayload("draft-fail", png, "image/png")],
  }));
  assert.equal(res.status, 502);
  assert.equal(json(res).error.code, "vision-api-failed");
  assert.equal(failing.sessions.get("session-fail").events.length, 0);

  const logsRes = await call(failing.routes, "GET", "/dsh-plugin-vision-bridge/logs");
  const logsData = json(logsRes);
  assert.equal(logsData.ok, true);
  assert.ok(logsData.logs.length >= 1);
  assert.equal(logsData.logs[0].ok, false);
  assert.equal(logsData.logs[0].error.code, "vision-api-failed");
});

test("invalid session and invalid prepare payload keep history untouched", async () => {
  const missing = await call(context.routes, "POST", "/dsh-plugin-vision-bridge/prepare", JSON.stringify({
    sessionId: "missing-session",
    text: "hello",
    images: [imagePayload("draft-x", png, "image/png")],
  }));
  assert.equal(missing.status, 404);
  assert.equal(json(missing).error.code, "invalid-session");

  const before = session.events.length;
  const bad = await call(context.routes, "POST", "/dsh-plugin-vision-bridge/prepare", JSON.stringify({
    sessionId: "session-1",
    text: "hello",
    images: [imagePayload("draft-x", png, "image/svg+xml")],
  }));
  assert.equal(bad.status, 415);
  assert.equal(json(bad).error.code, "unsupported-image-type");
  assert.equal(session.events.length, before);
});

test("unconfigured vision returns vision-not-configured before appending", async () => {
  const freshDir = await mkdtemp(join(tmpdir(), "dsh-plugin-vision-bridge-unconfigured-"));
  try {
    const fresh = makeContext(freshDir, {
      sessions: new Map([["s", makeSession("s")]]),
      fetchImpl: async () => { throw new Error("must not be called"); },
    });
    const res = await call(fresh.routes, "POST", "/dsh-plugin-vision-bridge/prepare", JSON.stringify({
      sessionId: "s",
      text: "hello",
      images: [imagePayload("d1", png, "image/png")],
    }));
    assert.equal(res.status, 400);
    assert.equal(json(res).error.code, "vision-not-configured");
    assert.equal(fresh.sessions.get("s").events.length, 0);
  } finally {
    await rm(freshDir, { recursive: true, force: true });
  }
});

test("corrupt config.json logs and falls back to defaults without failing GET", async () => {
  const corruptDir = await mkdtemp(join(tmpdir(), "dsh-plugin-vision-bridge-corrupt-"));
  try {
    await writeFile(join(corruptDir, "config.json"), "{not json");
    const corrupt = makeContext(corruptDir);
    const res = await call(corrupt.routes, "GET", "/dsh-plugin-vision-bridge/config");
    assert.equal(res.status, 200);
    assert.equal(json(res).config.vision.baseUrl, "");
  } finally {
    await rm(corruptDir, { recursive: true, force: true });
  }
});

// ── describe_image tool ────────────────────────────────────────────────────

test("describe_image tool describes latest or a selected image and fails when none exists", async () => {
  const tool = context.registeredTools[0];
  assert.equal(tool.name, "describe_image");
  const latest = await tool.execute({}, { agent: { session } });
  assert.equal(latest.description, "A small screenshot.");

  const attachmentId = session.events.find((event) => event.type === "vision/image").data.images[0].attachment.attachmentId;
  const selected = await tool.execute({ imageId: attachmentId }, { agent: { session } });
  assert.equal(selected.description, "A small screenshot.");

  const byName = await tool.execute({ imageId: "shot.png" }, { agent: { session } });
  assert.equal(byName.description, "A small screenshot.");

  const byNumber = await tool.execute({ imageId: "1" }, { agent: { session } });
  assert.equal(byNumber.description, "A small screenshot.");

  await assert.rejects(() => tool.execute({ imageId: "att-missing" }, { agent: { session } }), /no uploaded image/);
});

test("describe_image tool passes a custom prompt to the vision API and logs it", async () => {
  const tool = context.registeredTools[0];
  const attachmentId = session.events.find((event) => event.type === "vision/image").data.images[0].attachment.attachmentId;
  const callsBefore = context.fetchImpl.calls.length;

  const result = await tool.execute(
    { imageId: attachmentId, prompt: "  What color is the button in the top-right corner?  " },
    { agent: { session } },
  );
  assert.equal(result.description, "A small screenshot.");
  assert.equal(context.fetchImpl.calls.length, callsBefore + 1);
  // The override is trimmed and replaces the configured prompt for this call only.
  assert.equal(context.fetchImpl.calls[callsBefore].prompt, "What color is the button in the top-right corner?");

  const logsRes = await call(context.routes, "GET", "/dsh-plugin-vision-bridge/logs");
  const logs = json(logsRes).logs;
  assert.equal(logs[0].kind, "describe_image");
  assert.equal(logs[0].customPrompt, true);
  assert.equal(logs[0].prompt, "What color is the button in the top-right corner?");
});

test("describe_image tool falls back to the configured default prompt for a blank prompt", async () => {
  const tool = context.registeredTools[0];
  const callsBefore = context.fetchImpl.calls.length;
  const result = await tool.execute({ prompt: "   " }, { agent: { session } });
  assert.equal(result.description, "A small screenshot.");
  assert.equal(context.fetchImpl.calls.length, callsBefore + 1);
  assert.equal(context.fetchImpl.calls[callsBefore].prompt, DEFAULT_CONFIG.vision.prompt);
});

test("findVisionImage prefers the latest vision/image entry and accepts filename, draftId, or image number", () => {
  const firstRef = { attachmentId: "att-1", mediaType: "image/png", bytes: 1, width: 1, height: 1 };
  const secondRef = { attachmentId: "att-2", mediaType: "image/png", bytes: 1, width: 1, height: 1 };
  const sessionWithImages = makeSession("s", [
    { type: "vision/image", data: { images: [{ draftId: "a", attachment: firstRef, name: "first.png", description: "one" }] } },
    { type: "vision/image", data: { images: [{ draftId: "b", attachment: secondRef, name: "second.png", description: "two" }] } },
  ]);
  assert.equal(findVisionImage(sessionWithImages).image.attachment.attachmentId, "att-2");
  assert.equal(findVisionImage(sessionWithImages, "att-1").image.attachment.attachmentId, "att-1");
  assert.equal(findVisionImage(sessionWithImages, "first.png").image.attachment.attachmentId, "att-1");
  assert.equal(findVisionImage(sessionWithImages, "SECOND.PNG").image.attachment.attachmentId, "att-2");
  assert.equal(findVisionImage(sessionWithImages, "a").image.attachment.attachmentId, "att-1");
  assert.equal(findVisionImage(sessionWithImages, "2").image.attachment.attachmentId, "att-2");
  assert.equal(findVisionImagesByDraftId(sessionWithImages).get("a").description, "one");
});

// ── vision API parsing ─────────────────────────────────────────────────────

test("describeImageWithApi parses OpenAI-compatible success and rejects bad shapes", async () => {
  const cfg = { baseUrl: "https://api.example.com/v1/", model: "qwen-vl-max", prompt: "Describe.", timeoutMs: 10000 };
  const image = { mediaType: "image/png", data: pngBuf(2, 2) };

  const ok = await describeImageWithApi(cfg, image, async (url, options) => {
    assert.equal(url, "https://api.example.com/v1/chat/completions");
    assert.equal(options.headers.authorization, undefined);
    assert.equal(JSON.parse(options.body).model, "qwen-vl-max");
    return { ok: true, status: 200, async text() { return JSON.stringify({ choices: [{ message: { content: "  A photo.  " } }] }); } };
  });
  assert.equal(ok, "A photo.");

  await assert.rejects(
    () => describeImageWithApi(cfg, image, async () => ({ ok: false, status: 401, async text() { return "{}"; } })),
    (error) => error instanceof VisionBridgeError && error.code === "vision-api-failed",
  );
  await assert.rejects(
    () => describeImageWithApi(cfg, image, async () => ({ ok: true, status: 200, async text() { return "not json"; } })),
    (error) => error.code === "vision-api-failed",
  );
  await assert.rejects(
    () => describeImageWithApi(cfg, image, async () => ({ ok: true, status: 200, async text() { return JSON.stringify({ choices: [] }); } })),
    (error) => error.code === "vision-api-failed",
  );
  await assert.rejects(
    () => describeImageWithApi({ baseUrl: "", model: "m" }, image, async () => ({})),
    (error) => error.code === "vision-not-configured",
  );
});

test("describeImageWithApi uses a per-call prompt override and defaults to the config prompt otherwise", async () => {
  const cfg = { baseUrl: "https://api.example.com/v1", model: "qwen-vl-max", prompt: "Default prompt.", timeoutMs: 10000 };
  const image = { mediaType: "image/png", data: pngBuf(2, 2) };
  let sent;

  const capture = async (_url, options) => {
    sent = JSON.parse(options.body).messages[0].content[0].text;
    return { ok: true, status: 200, async text() { return JSON.stringify({ choices: [{ message: { content: "ok" } }] }); } };
  };

  const overridden = await describeImageWithApi(cfg, image, capture, "  What color is the car?  ");
  assert.equal(overridden, "ok");
  assert.equal(sent, "What color is the car?");

  const defaulted = await describeImageWithApi(cfg, image, capture, "   ");
  assert.equal(defaulted, "ok");
  assert.equal(sent, "Default prompt.");
});

test("describeImageWithApi times out via AbortController", async () => {
  const cfg = { baseUrl: "https://api.example.com/v1", model: "m", timeoutMs: 20 };
  await assert.rejects(
    () => describeImageWithApi(cfg, { mediaType: "image/png", data: pngBuf(2, 2) }, async (_url, options) => {
      await new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
      return { ok: true, status: 200, async text() { return "{}"; } };
    }),
    (error) => error.code === "vision-api-timeout",
  );
});
