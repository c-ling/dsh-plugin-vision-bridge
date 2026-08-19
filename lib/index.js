/**
 * dsh-plugin-vision-bridge host half.
 *
 * The browser keeps the native paste/drop image experience, but before a
 * text-only model route can reject the image content this plugin takes over
 * the image send path:
 *
 *   POST /dsh-plugin-vision-bridge/prepare
 *     1. validate session / payload / plugin limits
 *     2. persist each image through ctx.attachments
 *     3. when `defer: true` (client send path): append a non-surface
 *        `vision/image` display event and a surface `user/message` tool-context
 *        event, then return immediately so the UI never blocks on vision API
 *     4. otherwise: call the configured OpenAI-compatible vision API for new
 *        images only, then append `vision/image` + described context events
 *     5. return the original text so the client can prompt with text only
 *
 * It also registers the model-facing `describe_image` tool and owns the
 * plugin configuration. On DSH 1.0.7 this is stored through `ctx.settings`
 * (falling back to `$DSH_HOME/storages/dsh-plugin-vision-bridge/config.json`
 * when the settings provider is unavailable).
 * Vision API calls are recorded as JSONL logs under the same storage directory
 * and can be viewed from the settings UI (`GET /dsh-plugin-vision-bridge/logs`).
 * Host responses carry stable machine error codes; the client translates copy.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The `vision/image` event is a plugin-private session event. Newer harness
// builds refuse unknown event types during history load unless the event is
// marked `ignorable` in the envelope or the type is part of the harness's
// known session-event vocabulary. `Session.append()` does not yet expose an
// `ignorable` option for non-surface events, so register the plugin event
// with the host's known-event set at load time. This also lets sessions that
// were written before the harness update load again.
async function registerVisionImageEventType() {
  const attempts = ["@deepseek-ai/dsh-session"];
  try {
    attempts.push(pathToFileURL(join(
      dshHome(),
      "profiles",
      "node_modules",
      "@deepseek-ai",
      "dsh-session",
      "lib",
      "index.js",
    )).href);
  } catch {
    // dshHome is best-effort; the bare import below is the primary path.
  }
  for (const specifier of attempts) {
    try {
      const mod = await import(specifier);
      if (mod.KNOWN_SESSION_EVENT_TYPES && typeof mod.KNOWN_SESSION_EVENT_TYPES.add === "function") {
        mod.KNOWN_SESSION_EVENT_TYPES.add("vision/image");
        return;
      }
    } catch {
      // Try the next candidate. Standalone/test runs may not have the host
      // package; the mock session does not enforce the persistence vocabulary.
    }
  }
}

await registerVisionImageEventType();

// Optional DSH 1.0.7 settings integration. Out-of-tree plugins cannot rely on
// profile node_modules being resolvable from the plugin path, so try the bare
// import first and fall back to the shared profile path for local `link:`
// development. When the packages are absent the plugin keeps using the classic
// config.json path exactly as before.
let settingsApi = null;
let schemastery = null;
async function loadOptionalSettings() {
  const shared = join(dshHome(), "profiles", "node_modules", "@deepseek-ai");
  const settingsCandidates = [
    "@deepseek-ai/dsh-settings",
    pathToFileURL(join(shared, "dsh-settings", "lib", "index.js")).href,
  ];
  for (const specifier of settingsCandidates) {
    try {
      settingsApi = await import(specifier);
      break;
    } catch {
      settingsApi = null;
    }
  }
  if (settingsApi === null) return;
  const schemasteryCandidates = [
    "@deepseek-ai/schemastery",
    pathToFileURL(join(shared, "schemastery", "lib", "index.mjs")).href,
  ];
  for (const specifier of schemasteryCandidates) {
    try {
      const mod = await import(specifier);
      schemastery = mod.default ?? mod;
      break;
    } catch {
      schemastery = null;
    }
  }
}

await loadOptionalSettings();

export const name = "dsh-plugin-vision-bridge";
export const inject = ["webServer", "tools", "attachments", "sessions", "settings"];

// ── constants ──────────────────────────────────────────────────────────────

export const IMAGE_MEDIA_TYPES = Object.freeze(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export const DEFAULT_CONFIG = Object.freeze({
  vision: Object.freeze({
    baseUrl: "",
    model: "",
    apiKey: "",
    prompt: "Describe the image in detail in English. Preserve all visible text, UI labels, code, numbers, diagrams, and spatial relationships. Do not invent details. Respond in English only.",
    timeoutMs: 60000,
  }),
  limits: Object.freeze({
    maxImageBytes: 5242880,
    maxImagesPerMessage: 20,
    maxMessageImageBytes: 104857600,
    maxImagePixels: 40000000,
  }),
});

const SETTINGS_NS = "dsh-plugin-vision-bridge";
const CONFIG_FILE = "config.json";
const LOG_FILE = "vision-logs.jsonl";
const MAX_VISION_LOGS = 500;
export const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_PREPARE_BYTES = 512 * 1024 * 1024;
const VISION_MAX_TOKENS = 1024;
const STR_LIMIT = 8192;
const NAME_LIMIT = 255;
const DRAFT_ID_LIMIT = 512;
const SECRET_PATH = "vision.apiKey";

// ── errors ─────────────────────────────────────────────────────────────────

/** Stable host failure carrying the HTTP status and the machine error code. */
export class VisionBridgeError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "VisionBridgeError";
    this.code = code;
    this.statusCode = options.statusCode ?? 400;
    this.details = options.details;
  }
}

function fail(code, message, options = {}) {
  throw errorWithStatus(code, message, options);
}

const STATUS_OF_CODE = Object.freeze({
  "invalid-session": 404,
  "invalid-content": 400,
  "invalid-image-base64": 400,
  "unsupported-image-type": 415,
  "too-many-images": 400,
  "image-too-large": 413,
  "images-too-large": 413,
  "image-pixels-exceeded": 400,
  "vision-not-configured": 400,
  "vision-api-failed": 502,
  "vision-api-timeout": 504,
  "payload-too-large": 413,
});

function errorWithStatus(code, message, options = {}) {
  return new VisionBridgeError(code, message, {
    ...options,
    statusCode: options.statusCode ?? STATUS_OF_CODE[code] ?? 400,
  });
}

// ── paths ──────────────────────────────────────────────────────────────────

/** Resolve the DSH home directory (same rule as @deepseek-ai/dsh-home-paths). */
export function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}

/** Default plugin state directory. */
export function visionDir() {
  return join(dshHome(), "storages", name);
}

// ── config normalization ───────────────────────────────────────────────────

function str(value, limit = STR_LIMIT) {
  return typeof value === "string" ? value.slice(0, limit) : "";
}

function trimStr(value, limit = STR_LIMIT) {
  return str(value, limit).trim();
}

function num(value, min, max, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Normalize an arbitrary parsed/stored value into a valid plugin config.
 * Never throws; invalid fields fall back to defaults.
 */
export function normalizeConfig(value) {
  const source = typeof value === "object" && value !== null ? value : {};
  const vision = typeof source.vision === "object" && source.vision !== null ? source.vision : {};
  const limits = typeof source.limits === "object" && source.limits !== null ? source.limits : {};
  return {
    vision: {
      baseUrl: trimStr(vision.baseUrl),
      model: trimStr(vision.model, 256),
      apiKey: str(vision.apiKey),
      prompt: typeof vision.prompt === "string" ? str(vision.prompt, STR_LIMIT) : DEFAULT_CONFIG.vision.prompt,
      timeoutMs: Math.round(num(vision.timeoutMs, 1, 300000, DEFAULT_CONFIG.vision.timeoutMs)),
    },
    limits: {
      maxImageBytes: Math.round(num(limits.maxImageBytes, 1024, 1073741824, DEFAULT_CONFIG.limits.maxImageBytes)),
      maxImagesPerMessage: Math.round(num(limits.maxImagesPerMessage, 1, 50, DEFAULT_CONFIG.limits.maxImagesPerMessage)),
      maxMessageImageBytes: Math.round(num(limits.maxMessageImageBytes, 1024, 2147483647, DEFAULT_CONFIG.limits.maxMessageImageBytes)),
      maxImagePixels: Math.round(num(limits.maxImagePixels, 1, 1000000000, DEFAULT_CONFIG.limits.maxImagePixels)),
    },
  };
}

function readPath(config, path) {
  const keys = path.split(".");
  let node = config;
  for (const key of keys) {
    if (node === null || typeof node !== "object") return undefined;
    node = node[key];
  }
  return node;
}

/** Wire view: apiKey is always blank plus a `secretSet` sidecar. */
export function redactConfig(config) {
  const normalized = normalizeConfig(config);
  const value = JSON.parse(JSON.stringify(normalized));
  const secretSet = {};
  secretSet[SECRET_PATH] = value.vision.apiKey !== "";
  value.vision.apiKey = "";
  return { config: value, secretSet };
}

/** Merge a write: empty apiKey keeps the stored secret, listed paths clear. */
export function mergeSecrets(stored, incoming, clearSecrets) {
  const base = typeof stored === "object" && stored !== null ? stored : {};
  const next = normalizeConfig(incoming);
  const clears = new Set(
    Array.isArray(clearSecrets) ? clearSecrets.filter((entry) => typeof entry === "string") : [],
  );
  const incomingKey = readPath(incoming, SECRET_PATH);
  if (clears.has(SECRET_PATH)) next.vision.apiKey = "";
  else if (typeof incomingKey === "string" && incomingKey !== "") next.vision.apiKey = incomingKey;
  else next.vision.apiKey = str(readPath(base, SECRET_PATH));
  return next;
}

// ── image sniffing (zero-dependency, magic bytes + dimensions) ─────────────

function pngInfo(buf) {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mediaType: "image/png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return null;
}

function gifInfo(buf) {
  if (buf.length >= 10 && (buf.toString("ascii", 0, 3) === "GIF")) {
    return { mediaType: "image/gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  return null;
}

/** Parse JPEG dimensions by walking SOF markers (no full decode). */
function jpegInfo(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (offset + 4 > buf.length) return null;
    const segmentLength = buf.readUInt16BE(offset + 2);
    if (segmentLength < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof && offset + 9 <= buf.length) {
      return { mediaType: "image/jpeg", height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    offset += 2 + segmentLength;
  }
  return null;
}

function webpInfo(buf) {
  if (buf.length < 16 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") return null;
  const fourcc = buf.toString("ascii", 12, 16);
  if (fourcc === "VP8X" && buf.length >= 30) {
    return { mediaType: "image/webp", width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  }
  if (fourcc === "VP8 " && buf.length >= 30) {
    return { mediaType: "image/webp", width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (fourcc === "VP8L" && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    return { mediaType: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}

/**
 * Identify a supported raster by magic bytes and read its intrinsic size.
 * @param buf image bytes.
 * @returns {mediaType, width, height} or null when unsupported/too short.
 */
export function sniffImage(buf) {
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []);
  return pngInfo(buffer) ?? gifInfo(buffer) ?? jpegInfo(buffer) ?? webpInfo(buffer);
}

/** Canonical base64 only: decode + re-encode must be byte-identical. */
export function decodeCanonicalBase64(value) {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0) return null;
  if (/[^A-Za-z0-9+/=]/.test(value)) return null;
  const buf = Buffer.from(value, "base64");
  if (buf.length === 0 || buf.toString("base64") !== value) return null;
  return buf;
}

/** Map common MIME aliases to the canonical media types used by this plugin. */
function canonicalImageMediaType(value) {
  if (value === "image/jpg" || value === "image/pjpeg") return "image/jpeg";
  if (value === "image/x-png") return "image/png";
  return value;
}

// ── prepare payload validation ─────────────────────────────────────────────

function cleanName(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail("invalid-content", "image name must be a string");
  const cleaned = value.trim().slice(0, NAME_LIMIT);
  return cleaned === "" ? undefined : cleaned;
}

/**
 * Validate the wire payload and return the normalized request. Throws
 * VisionBridgeError with a stable code; no events are touched here.
 */
export function parsePreparePayload(body, limits = DEFAULT_CONFIG.limits) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    fail("invalid-content", "prepare body must be a JSON object");
  }
  const sessionId = body.sessionId;
  if (typeof sessionId !== "string" || sessionId.trim() === "") fail("invalid-content", "sessionId is required");
  if (typeof body.text !== "string") fail("invalid-content", "text must be a string");
  if (!Array.isArray(body.images)) fail("invalid-content", "images must be an array");
  if (body.images.length === 0) fail("invalid-content", "images must not be empty");

  const sourceLimits = typeof limits === "object" && limits !== null ? limits : {};
  const limit = {
    maxImageBytes: typeof sourceLimits.maxImageBytes === "number" && sourceLimits.maxImageBytes > 0
      ? sourceLimits.maxImageBytes
      : DEFAULT_CONFIG.limits.maxImageBytes,
    maxImagesPerMessage: typeof sourceLimits.maxImagesPerMessage === "number" && sourceLimits.maxImagesPerMessage > 0
      ? sourceLimits.maxImagesPerMessage
      : DEFAULT_CONFIG.limits.maxImagesPerMessage,
    maxMessageImageBytes: typeof sourceLimits.maxMessageImageBytes === "number" && sourceLimits.maxMessageImageBytes > 0
      ? sourceLimits.maxMessageImageBytes
      : DEFAULT_CONFIG.limits.maxMessageImageBytes,
    maxImagePixels: typeof sourceLimits.maxImagePixels === "number" && sourceLimits.maxImagePixels > 0
      ? sourceLimits.maxImagePixels
      : DEFAULT_CONFIG.limits.maxImagePixels,
  };
  if (body.images.length > limit.maxImagesPerMessage) {
    fail("too-many-images", `at most ${limit.maxImagesPerMessage} images per message`);
  }

  const seenDraftIds = new Set();
  const images = [];
  let totalBytes = 0;
  for (const entry of body.images) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      fail("invalid-content", "each image must be a JSON object");
    }
    if (typeof entry.draftId !== "string" || entry.draftId === "" || entry.draftId.length > DRAFT_ID_LIMIT) {
      fail("invalid-content", "image draftId is required");
    }
    if (seenDraftIds.has(entry.draftId)) fail("invalid-content", `duplicate draftId "${entry.draftId}"`);
    seenDraftIds.add(entry.draftId);

    const declaredType = canonicalImageMediaType(entry.mediaType);
    if (!IMAGE_MEDIA_TYPES.includes(declaredType)) {
      fail("unsupported-image-type", `unsupported media type "${String(entry.mediaType ?? "")}"`);
    }
    const data = decodeCanonicalBase64(entry.data);
    if (data === null) fail("invalid-image-base64", "image data is not canonical base64");
    const info = sniffImage(data);
    if (info === null) {
      fail("unsupported-image-type", "image bytes are not a supported image format");
    }
    // Some platforms report `.jpg` files as image/jpeg even when the actual
    // bytes are another supported raster (PNG/WebP/GIF). Trust the sniffed
    // type when JPEG is involved so renamed files still work; other mismatches
    // remain a validation error.
    if (info.mediaType !== declaredType && declaredType !== "image/jpeg" && info.mediaType !== "image/jpeg") {
      fail("unsupported-image-type", "image bytes do not match the declared media type");
    }
    if (data.length > limit.maxImageBytes) fail("image-too-large", `image exceeds ${limit.maxImageBytes} bytes`);
    if (info.width > 0 && info.height > 0 && info.width * info.height > limit.maxImagePixels) {
      fail("image-pixels-exceeded", `image exceeds ${limit.maxImagePixels} pixels`);
    }
    totalBytes += data.length;
    if (totalBytes > limit.maxMessageImageBytes) {
      fail("images-too-large", `images exceed ${limit.maxMessageImageBytes} bytes in total`);
    }

    const name = cleanName(entry.name);
    images.push({
      draftId: entry.draftId,
      mediaType: info.mediaType,
      data,
      name,
      bytes: data.length,
      width: info.width,
      height: info.height,
    });
  }
  return { sessionId, text: body.text, images };
}

// ── session event builders ─────────────────────────────────────────────────

/** Find previously appended images keyed by browser draftId (latest wins). */
export function findVisionImagesByDraftId(session) {
  const map = new Map();
  for (const event of session?.events ?? []) {
    if (event?.type !== "vision/image") continue;
    const images = Array.isArray(event.data?.images) ? event.data.images : [];
    for (const image of images) {
      if (image === null || typeof image !== "object" || typeof image.draftId !== "string" || image.draftId === "") continue;
      map.set(image.draftId, image);
    }
  }
  return map;
}

function attachmentRecord(ref) {
  return {
    attachmentId: ref.attachmentId,
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    width: ref.width,
    height: ref.height,
    ...ref.name === undefined ? {} : { name: ref.name },
  };
}

/** Build the non-surface `vision/image` event data for one new image. */
export function buildVisionImageData(image) {
  const attachment = attachmentRecord(image.attachment);
  const name = image.name ?? image.attachment?.name ?? "";
  const contentAttachment = { ...attachment, ...name === "" ? {} : { name } };
  return {
    message: {
      content: [{ type: "image", attachment: contentAttachment }],
    },
    images: [{
      draftId: image.draftId,
      attachment,
      name,
      description: image.description,
    }],
  };
}

/** Build the model-visible plugin context message describing one image. */
export function buildVisionContextMessage(index, image, description) {
  const attachment = image?.attachment ?? image ?? {};
  const attachmentName = typeof attachment?.name === "string" && attachment.name.trim() !== "" ? attachment.name : "image";
  const displayName = typeof image?.name === "string" && image.name.trim() !== "" ? image.name : attachmentName;
  const width = attachment.width ?? image?.width;
  const height = attachment.height ?? image?.height;
  const attachmentId = attachment.attachmentId ?? image?.attachmentId ?? "";
  const size = width === undefined || height === undefined ? "" : `, ${width}×${height}`;
  const id = attachmentId === "" ? "" : `, attachmentId: ${attachmentId}`;
  const text = `The user attached image ${index + 1} (${displayName}${size}${id}).\nThe following is an English description of that image:\n\n${description}`;
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: {
      kind: "plugin",
      plugin: name,
      form: "notice",
      summary: `Image ${index + 1} described`,
    },
  };
}

/** Build the model-visible context that asks the agent to inspect the image. */
function buildVisionToolContextMessage(index, image) {
  const attachment = image?.attachment ?? image ?? {};
  const attachmentName = typeof attachment?.name === "string" && attachment.name.trim() !== "" ? attachment.name : "image";
  const displayName = typeof image?.name === "string" && image.name.trim() !== "" ? image.name : attachmentName;
  const width = attachment.width ?? image?.width;
  const height = attachment.height ?? image?.height;
  const attachmentId = attachment.attachmentId ?? image?.attachmentId ?? "";
  const size = width === undefined || height === undefined ? "" : `, ${width}×${height}`;
  const id = attachmentId === "" ? "" : `, attachmentId: ${attachmentId}`;
  const toolHint = attachmentId === ""
    ? " Use the describe_image tool to inspect this image before answering."
    : ` Use the describe_image tool with imageId "${attachmentId}" to inspect this image before answering.`;
  const text = `The user attached image ${index + 1} (${displayName}${size}${id}).${toolHint}`;
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: {
      kind: "plugin",
      plugin: name,
      form: "notice",
      summary: `Image ${index + 1} attached`,
    },
  };
}

/** Locate a `vision/image` entry by attachmentId, filename, draftId, image number, or the latest entry. */
export function findVisionImage(session, imageId) {
  const events = session?.events ?? [];
  const wanted = typeof imageId === "string" ? imageId.trim() : "";
  const byId = wanted !== "";
  const allImages = [];
  for (const event of events) {
    if (event?.type !== "vision/image") continue;
    const images = Array.isArray(event.data?.images) ? event.data.images : [];
    for (const image of images) allImages.push(image);
  }

  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "vision/image") continue;
    const images = Array.isArray(event.data?.images) ? event.data.images : [];
    if (byId) {
      const match = images.find((entry) => {
        const attachmentId = entry?.attachment?.attachmentId;
        const rawName = typeof entry?.name === "string" && entry.name.trim() !== "" ? entry.name : entry?.attachment?.name;
        const name = typeof rawName === "string" ? rawName.trim() : "";
        const draftId = entry?.draftId;
        return attachmentId === wanted
          || (name !== "" && name.toLowerCase() === wanted.toLowerCase())
          || draftId === wanted;
      });
      if (match !== undefined) return { event, image: match };
    } else if (images.length > 0) {
      return { event, image: images[images.length - 1] };
    }
  }

  // Also accept a 1-based image number as a convenience for models that see
  // "image 1 / image 2" in the plugin context.
  if (byId && /^[1-9]\d*$/.test(wanted)) {
    const ordinal = Number(wanted);
    const image = allImages[ordinal - 1];
    if (image !== undefined) {
      const event = events.find((entry) => entry?.type === "vision/image"
        && Array.isArray(entry.data?.images)
        && entry.data.images.includes(image));
      if (event !== undefined) return { event, image };
    }
  }

  return null;
}

/** Resolve one or more uploaded images by id/name/number; empty input means latest. */
export function findVisionImages(session, imageIds) {
  const selectors = [];
  if (Array.isArray(imageIds)) {
    for (const value of imageIds) {
      if (typeof value === "string" && value.trim() !== "") selectors.push(value.trim());
    }
  } else if (typeof imageIds === "string" && imageIds.trim() !== "") {
    selectors.push(imageIds.trim());
  }

  if (selectors.length === 0) {
    const found = findVisionImage(session, undefined);
    return found === null ? [] : [found.image];
  }

  const images = [];
  const seen = new Set();
  for (const selector of selectors) {
    const found = findVisionImage(session, selector);
    if (found === null) {
      throw new Error(`no uploaded image with attachmentId "${selector}"`);
    }
    const attachmentId = found.image.attachment?.attachmentId;
    if (attachmentId !== undefined) {
      if (seen.has(attachmentId)) continue;
      seen.add(attachmentId);
    }
    images.push(found.image);
  }
  return images;
}

// ── OpenAI-compatible vision API ───────────────────────────────────────────

function visionUrl(baseUrl) {
  return `${String(baseUrl ?? "").replace(/\/+$/, "")}/chat/completions`;
}

/**
 * Call an OpenAI-compatible vision endpoint and return the description.
 * Accepts a single image or an array of images so the vision model can
 * understand several uploaded images together in one request.
 * @param cfg vision config (apiKey is consumed here, never logged).
 * @param images {mediaType, data} or an array of such image objects.
 * @param fetchImpl injectable fetch (tests).
 * @param promptOverride optional per-call prompt (describe_image tool); when
 *   non-empty after trimming it replaces cfg.vision.prompt for this call only.
 */
export async function describeImageWithApi(cfg, images, fetchImpl = globalThis.fetch, promptOverride) {
  const config = normalizeConfig({ vision: cfg ?? {} }).vision;
  if (config.baseUrl === "" || config.model === "") {
    throw errorWithStatus("vision-not-configured", "vision baseUrl and model are required");
  }
  if (typeof fetchImpl !== "function") {
    throw errorWithStatus("vision-api-failed", "no fetch implementation available");
  }
  const prompt = typeof promptOverride === "string" && promptOverride.trim() !== ""
    ? promptOverride.slice(0, STR_LIMIT).trim()
    : config.prompt;
  const imageList = Array.isArray(images) ? images : [images];
  if (imageList.length === 0) {
    throw errorWithStatus("vision-api-failed", "no images provided");
  }
  const imageParts = imageList.map((image) => {
    const data = Buffer.isBuffer(image.data) ? image.data : Buffer.from(image.data ?? []);
    return { type: "image_url", image_url: { url: `data:${image.mediaType};base64,${data.toString("base64")}` } };
  });
  const headers = { "content-type": "application/json" };
  if (config.apiKey !== "") headers.authorization = `Bearer ${config.apiKey}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, config.timeoutMs));
  let response;
  try {
    response = await fetchImpl(visionUrl(config.baseUrl), {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: config.model,
        stream: false,
        max_tokens: VISION_MAX_TOKENS,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: prompt },
            ...imageParts,
          ],
        }],
      }),
    });
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") {
      throw errorWithStatus("vision-api-timeout", "vision API timed out", { cause: error });
    }
    throw errorWithStatus("vision-api-failed", "vision API request failed", { cause: error });
  } finally {
    clearTimeout(timer);
  }

  let text;
  try {
    text = await response.text();
  } catch (error) {
    throw errorWithStatus("vision-api-failed", "could not read vision API response", { cause: error });
  }
  if (!response.ok) {
    throw errorWithStatus("vision-api-failed", `vision API returned HTTP ${response.status}`, { details: { status: response.status } });
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw errorWithStatus("vision-api-failed", "vision API returned unparseable JSON");
  }
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim() === "") {
    throw errorWithStatus("vision-api-failed", "vision API returned no usable description");
  }
  return content.trim();
}

function mapAttachmentFailure(error) {
  const code = error?.code;
  if (code === "IMAGE_TOO_LARGE") return errorWithStatus("image-too-large", error.message, { cause: error });
  if (code === "IMAGE_TOO_MANY_PIXELS") return errorWithStatus("image-pixels-exceeded", error.message, { cause: error });
  if (code === "IMAGE_TYPE_MISMATCH" || code === "INVALID_IMAGE") return errorWithStatus("unsupported-image-type", error.message, { cause: error });
  return errorWithStatus("invalid-content", error instanceof Error ? error.message : "image could not be saved", { cause: error, statusCode: 500 });
}

// ── the plugin ─────────────────────────────────────────────────────────────

async function writeAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, data);
  await rename(tmp, file);
}

/** Serialize concurrent writes through one in-process chain. */
export function createMutex() {
  let chain = Promise.resolve();
  return (fn) => {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  };
}

export function apply(ctx, config = {}) {
  const directory = typeof config.directory === "string" ? config.directory : visionDir();
  const configPath = join(directory, CONFIG_FILE);
  const mutex = createMutex();
  const fetchImpl = typeof config.fetchImpl === "function" ? config.fetchImpl : globalThis.fetch;
  const logger = ctx.logger;

  let current = normalizeConfig(config);
  let currentSource = () => current;

  // Keep the classic config.json as the starting base when present, so existing
  // users keep their settings during the 1.0.7 transition. Once settings is
  // available, the user layer overrides this base; without settings packages this
  // file remains the source of truth for local/link development and older profiles.
  try {
    if (existsSync(configPath)) {
      current = normalizeConfig(JSON.parse(readFileSync(configPath, "utf8")));
    }
  } catch (error) {
    logger?.warn?.(`dsh-plugin-vision-bridge: ignoring unreadable config at ${configPath}: ${String(error?.message ?? error)}`);
  }

  const NS = settingsApi !== null && typeof settingsApi.settingsNamespace === "function"
    ? settingsApi.settingsNamespace(SETTINGS_NS)
    : SETTINGS_NS;

  // 1.0.7: register the plugin-owned settings namespace when the optional
  // settings/schemastery packages are available. installSettingsSection uses
  // the entry config as the composition base and falls back to it when no
  // settings provider is mounted.
  if (settingsApi !== null && schemastery !== null && typeof ctx.inject === "function") {
    const SCHEMA = schemastery.object({
      vision: schemastery.object({
        baseUrl: schemastery.string().default(DEFAULT_CONFIG.vision.baseUrl),
        model: schemastery.string().default(DEFAULT_CONFIG.vision.model),
        apiKey: schemastery.string().role("secret").default(""),
        prompt: schemastery.string().default(DEFAULT_CONFIG.vision.prompt),
        timeoutMs: schemastery.number().default(DEFAULT_CONFIG.vision.timeoutMs),
      }),
      limits: schemastery.object({
        maxImageBytes: schemastery.number().default(DEFAULT_CONFIG.limits.maxImageBytes),
        maxImagesPerMessage: schemastery.number().default(DEFAULT_CONFIG.limits.maxImagesPerMessage),
        maxMessageImageBytes: schemastery.number().default(DEFAULT_CONFIG.limits.maxMessageImageBytes),
        maxImagePixels: schemastery.number().default(DEFAULT_CONFIG.limits.maxImagePixels),
      }),
    });
    try {
      settingsApi.installSettingsSection(ctx, NS, SCHEMA, current, {
        setSource: (next) => {
          currentSource = next;
          current = normalizeConfig(next());
        },
        onChange: () => {
          current = normalizeConfig(currentSource());
        },
      });
    } catch (error) {
      logger?.warn?.(`dsh-plugin-vision-bridge: settings integration unavailable: ${String(error?.message ?? error)}`);
    }
  }

  const canUseSettings = () => settingsApi !== null
    && typeof ctx.settings?.update === "function"
    && typeof ctx.settings?.get === "function"
    && ctx.settings.get(NS) !== undefined;

  const sendJson = (res, status, payload) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache" });
    res.end(JSON.stringify(payload));
  };

  const handleError = (res, error) => {
    if (error instanceof VisionBridgeError) {
      sendJson(res, error.statusCode, {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          ...error.details === undefined ? {} : { details: error.details },
        },
      });
      return;
    }
    if (error instanceof SyntaxError) {
      sendJson(res, 400, { ok: false, error: { code: "invalid-content", message: "request body must be valid JSON" } });
      return;
    }
    const status = error?.statusCode ?? 500;
    const message = status === 500 ? "internal error" : String(error?.message ?? error);
    if (status === 500) logger?.warn?.(`dsh-plugin-vision-bridge: request failed: ${String(error?.stack ?? error)}`);
    sendJson(res, status, { ok: false, error: { code: status === 413 ? "payload-too-large" : "internal", message } });
  };

  /** Read the current effective config (settings-backed when available). */
  async function readConfig() {
    if (canUseSettings()) return current;
    try {
      const raw = await readFile(configPath, "utf8");
      return normalizeConfig(JSON.parse(raw));
    } catch (error) {
      if (error?.code !== "ENOENT") {
        logger?.warn?.(`dsh-plugin-vision-bridge: ignoring unreadable config at ${configPath}: ${String(error?.message ?? error)}`);
      }
      return normalizeConfig(null);
    }
  }

  /** Persist config to settings when available, otherwise to config.json. */
  async function writeConfig(next) {
    const normalized = normalizeConfig(next);
    if (canUseSettings()) {
      try {
        await ctx.settings.update(NS, normalized);
        current = normalized;
        return normalized;
      } catch (error) {
        logger?.warn?.(`dsh-plugin-vision-bridge: settings write failed, falling back to config.json: ${String(error?.message ?? error)}`);
      }
    }
    await mkdir(directory, { recursive: true });
    await writeAtomic(configPath, JSON.stringify(normalized, null, 2));
    current = normalized;
    return normalized;
  }

  const ready = Promise.resolve();
  const logsPath = join(directory, LOG_FILE);

  async function appendVisionLog(entry) {
    try {
      await mkdir(directory, { recursive: true });
      await appendFile(logsPath, JSON.stringify(entry) + "\n", "utf8");
    } catch (error) {
      logger?.warn?.(`dsh-plugin-vision-bridge: failed to write vision log: ${String(error?.message ?? error)}`);
    }
  }

  async function readVisionLogs() {
    try {
      const raw = await readFile(logsPath, "utf8");
      const logs = [];
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        try {
          logs.push(JSON.parse(trimmed));
        } catch (error) {
          // Skip malformed lines; never let a bad log break the settings UI.
        }
      }
      return logs.slice(-MAX_VISION_LOGS).reverse();
    } catch (error) {
      if (error?.code !== "ENOENT") {
        logger?.warn?.(`dsh-plugin-vision-bridge: failed to read vision logs: ${String(error?.message ?? error)}`);
      }
      return [];
    }
  }

  async function withVisionLog(kind, sessionId, meta, fn) {
    const startedAt = Date.now();
    const entry = {
      id: randomUUID(),
      time: new Date().toISOString(),
      kind,
      sessionId,
      baseUrl: current.vision.baseUrl,
      model: current.vision.model,
      ...(meta || {}),
    };
    try {
      const result = await fn();
      await appendVisionLog({ ...entry, ok: true, durationMs: Date.now() - startedAt });
      return result;
    } catch (error) {
      await appendVisionLog({
        ...entry,
        ok: false,
        durationMs: Date.now() - startedAt,
        error: {
          code: error?.code ?? (error instanceof Error ? "vision-api-failed" : "unknown"),
          message: error?.message ?? String(error ?? "vision API failed"),
          ...error?.statusCode === undefined ? {} : { status: error.statusCode },
          ...error?.details === undefined ? {} : { details: error.details },
        },
      });
      throw error;
    }
  }

  /** Consume a request body with a hard size cap. */
  async function readBody(req, maxBytes) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBytes) {
        throw errorWithStatus("payload-too-large", "body too large");
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  const webServer = ctx.webServer;
  const tools = ctx.tools;
  const sessions = ctx.sessions;
  const attachments = ctx.attachments;

  const handlers = {
    // GET /dsh-plugin-vision-bridge/logs — recent vision API call logs (newest first).
    async getLogs(req, res) {
      await ready;
      const logs = await readVisionLogs();
      sendJson(res, 200, { ok: true, logs });
    },
    // GET /dsh-plugin-vision-bridge/config — redacted current config + secretSet.
    async getConfig(req, res) {
      await ready;
      sendJson(res, 200, { ok: true, ...redactConfig(current) });
    },
    // POST /dsh-plugin-vision-bridge/config — replace editable config; apiKey
    // keeps the stored value on "" and clears only the listed secret path.
    async postConfig(req, res) {
      try {
        await ready;
        const body = JSON.parse((await readBody(req, MAX_CONFIG_BYTES)).toString("utf8"));
        const merged = mergeSecrets(current, body?.config, body?.clearSecrets);
        const normalized = await mutex(() => writeConfig(merged));
        sendJson(res, 200, { ok: true, ...redactConfig(normalized) });
      } catch (error) {
        handleError(res, error);
      }
    },
    // POST /dsh-plugin-vision-bridge/prepare — persist + describe + append context.
    async postPrepare(req, res) {
      try {
        await ready;
        const bodyLimit = Math.max(1024 * 1024, Math.min(
          MAX_PREPARE_BYTES,
          Math.ceil(current.limits.maxMessageImageBytes * 4 / 3) + 1024 * 1024,
        ));
        const body = JSON.parse((await readBody(req, bodyLimit)).toString("utf8"));
        const requested = parsePreparePayload(body, current.limits);
        const defer = body.defer === true;
        const session = sessions.get(requested.sessionId);
        if (session === undefined) fail("invalid-session", `unknown session "${requested.sessionId}"`);

        const existing = findVisionImagesByDraftId(session);
        const newEntries = [];
        const finalImages = [];

        for (let index = 0; index < requested.images.length; index += 1) {
          const image = requested.images[index];
          const previous = existing.get(image.draftId);
          if (previous !== undefined) {
            finalImages.push({
              draftId: image.draftId,
              attachmentId: previous.attachment?.attachmentId,
              mediaType: previous.attachment?.mediaType,
              bytes: previous.attachment?.bytes,
              width: previous.attachment?.width,
              height: previous.attachment?.height,
              name: previous.name ?? "",
              description: previous.description ?? "",
            });
            continue;
          }

          let ref;
          try {
            ref = await attachments.saveImage({
              data: image.data,
              mediaType: image.mediaType,
              ...image.name === undefined ? {} : { name: image.name },
            });
          } catch (error) {
            throw mapAttachmentFailure(error);
          }
          newEntries.push({ index, requested: image, ref });
        }

        // Deferred mode: show the image + a “use describe_image” context right
        // away and let the agent call the tool, so the UI never blocks on the
        // vision API before the user can see their submission.
        if (defer) {
          for (const entry of newEntries) {
            const image = {
              draftId: entry.requested.draftId,
              attachment: entry.ref,
              name: entry.ref.name ?? entry.requested.name ?? "",
              description: "",
            };
            session.append("vision/image", buildVisionImageData(image));
            session.append("user/message", buildVisionToolContextMessage(entry.index, image), { surfaceOp: "append" });
            finalImages.push({
              draftId: image.draftId,
              attachmentId: entry.ref.attachmentId,
              mediaType: entry.ref.mediaType,
              bytes: entry.ref.bytes,
              width: entry.ref.width,
              height: entry.ref.height,
              name: entry.ref.name ?? "",
              description: "",
            });
          }
          sendJson(res, 200, { ok: true, text: requested.text, images: finalImages });
          return;
        }

        // Describe every new image before appending anything; any failure
        // leaves the session history untouched (durable bytes may be orphaned).
        for (const entry of newEntries) {
          const stored = await attachments.readImage(entry.ref);
          entry.description = await withVisionLog("prepare", requested.sessionId, {
            image: {
              draftId: entry.requested.draftId,
              mediaType: entry.ref.mediaType,
              name: entry.ref.name ?? entry.requested.name ?? "",
            },
          }, () => describeImageWithApi(current.vision, {
            mediaType: entry.ref.mediaType,
            data: stored.data,
          }, fetchImpl));
        }

        // Success is atomic from here: append image display + context pairs.
        for (const entry of newEntries) {
          const image = {
            draftId: entry.requested.draftId,
            attachment: entry.ref,
            name: entry.ref.name ?? entry.requested.name ?? "",
            description: entry.description,
          };
          session.append("vision/image", buildVisionImageData(image));
          session.append("user/message", buildVisionContextMessage(entry.index, image, entry.description), { surfaceOp: "append" });
        }

        // Fill response slots for newly appended images.
        const appended = new Map(newEntries.map((entry) => [entry.requested.draftId, entry]));
        for (const image of requested.images) {
          const entry = appended.get(image.draftId);
          if (entry !== undefined) {
            finalImages.push({
              draftId: image.draftId,
              attachmentId: entry.ref.attachmentId,
              mediaType: entry.ref.mediaType,
              bytes: entry.ref.bytes,
              width: entry.ref.width,
              height: entry.ref.height,
              name: entry.ref.name ?? "",
              description: entry.description,
            });
          }
        }

        sendJson(res, 200, { ok: true, text: requested.text, images: finalImages });
      } catch (error) {
        handleError(res, error);
      }
    },
  };

  // One route per path; webServer rejects duplicate (kind, path) registrations.
  const routes = [
    { method: "GET", path: "/dsh-plugin-vision-bridge/config", handler: handlers.getConfig },
    { method: "POST", path: "/dsh-plugin-vision-bridge/config", handler: handlers.postConfig },
    { method: "GET", path: "/dsh-plugin-vision-bridge/logs", handler: handlers.getLogs },
    { method: "POST", path: "/dsh-plugin-vision-bridge/prepare", handler: handlers.postPrepare },
  ];
  const byPath = new Map();
  for (const route of routes) {
    let entry = byPath.get(route.path);
    if (entry === undefined) {
      entry = { methods: new Map(), allowed: [] };
      byPath.set(route.path, entry);
    }
    entry.methods.set(route.method, route.handler);
    entry.allowed.push(route.method);
  }

  for (const [path, entry] of byPath) {
    ctx.effect(() => webServer.register({
      kind: "exact",
      path,
      handler: async (req, res) => {
        const handler = entry.methods.get(req.method);
        if (handler === undefined) {
          sendJson(res, 405, { ok: false, error: { code: "method-not-allowed", message: `method ${req.method ?? "?"} not allowed; use ${entry.allowed.join("/")}` } });
          return;
        }
        await handler(req, res);
      },
    }), `dsh-plugin-vision-bridge: route ${path}`);
  }

  // ── describe_image tool ──────────────────────────────────────────────────

  tools.register({
    name: "describe_image",
    description: "Describe one or more images the user uploaded or pasted through the vision bridge plugin. Use this to inspect uploaded images when the user asks about them; the plugin attaches the images to the conversation and this tool performs the actual vision recognition. Omit both imageId and imageIds to describe the most recent uploaded image. When multiple images are present, use imageIds with the attachment ids shown in the plugin context message; filename, draft id, or 1-based image number are also accepted for each entry. Passing multiple images sends them together in one vision API request so the model can compare or reason across all of them. Pass an optional prompt to tell the vision model what specific information to extract from the image(s) (for example, \"Read all text in the images\" or \"What is different between the two screenshots?\"); when prompt is omitted, the configured default description prompt is used.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        imageId: {
          type: "string",
          description: "Optional single attachment id, filename, draft id, or 1-based image number of a previously uploaded image. Omit to inspect the most recent one.",
        },
        imageIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of attachment ids, filenames, draft ids, or 1-based image numbers to inspect together in one vision API call. Use this when the task involves comparing or reasoning across multiple uploaded images.",
        },
        prompt: {
          type: "string",
          description: "Optional custom instruction for this call that replaces the configured default description prompt — e.g. what information to extract from the image(s) (read the error message, list the numbers, describe the layout or colors). Omit to use the plugin's default description prompt.",
        },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["description"],
        properties: {
          description: { type: "string" },
        },
      },
      render: (_args, value) => [{
        type: "text",
        text: typeof value?.description === "string" ? value.description : "",
      }],
    },
    async execute(args, exec) {
      await ready;
      const prompt = typeof args?.prompt === "string" ? args.prompt.slice(0, STR_LIMIT).trim() : "";
      const customPrompt = prompt === "" ? undefined : prompt;
      const session = exec?.agent?.session;
      if (session === undefined) throw new Error("describe_image requires the calling agent session");
      const selectors = [];
      const imageIdsFromArg = [];
      if (Array.isArray(args?.imageIds)) {
        for (const value of args.imageIds) {
          if (typeof value === "string" && value.trim() !== "") {
            const trimmed = value.trim();
            selectors.push(trimmed);
            imageIdsFromArg.push(trimmed);
          }
        }
      } else if (typeof args?.imageIds === "string" && args.imageIds.trim() !== "") {
        const trimmed = args.imageIds.trim();
        selectors.push(trimmed);
        imageIdsFromArg.push(trimmed);
      }
      if (Array.isArray(args?.imageId)) {
        for (const value of args.imageId) {
          if (typeof value === "string" && value.trim() !== "") selectors.push(value.trim());
        }
      } else if (typeof args?.imageId === "string" && args.imageId.trim() !== "") {
        selectors.push(args.imageId.trim());
      }
      const images = findVisionImages(session, selectors.length === 0 ? undefined : selectors);
      if (images.length === 0) {
        throw new Error("no uploaded image found in this conversation");
      }
      if (current.vision.baseUrl === "" || current.vision.model === "") {
        throw errorWithStatus("vision-not-configured", "vision baseUrl and model are required");
      }
      const storedImages = [];
      for (const image of images) {
        const stored = await attachments.readImage(image.attachment, exec?.signal);
        storedImages.push({
          mediaType: image.attachment.mediaType,
          data: stored.data,
        });
      }
      const logMeta = imageIdsFromArg.length > 0
        ? { imageIds: imageIdsFromArg }
        : { imageId: selectors[0] ?? images[0].attachment.attachmentId };
      return {
        description: await withVisionLog("describe_image", session.sessionId ?? session.id, {
          ...logMeta,
          ...customPrompt === undefined ? {} : { customPrompt: true, prompt: customPrompt.slice(0, 512) },
        }, () => describeImageWithApi(current.vision, storedImages, fetchImpl, customPrompt)),
      };
    },
  });
}
