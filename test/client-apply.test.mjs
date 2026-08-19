import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");

function loadClient() {
  const loadCalls = [];
  const styles = [];
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) { loadCalls.push(entry); },
      },
    },
    document: {
      head: { appendChild(node) { styles.push(node); } },
      querySelector(selector) { return null; },
      createElement(tag) {
        return {
          tag,
          dataset: {},
          setAttribute(name, value) {
            const key = name.startsWith("data-") ? name.slice(5) : name;
            this.dataset[key] = value;
          },
          style: {},
        };
      },
    },
    React: {
      createElement(tag, props, ...children) {
        return { tag, props: props ?? {}, children };
      },
      useState(initial) { return [initial, (next) => next]; },
      useEffect() {},
      useRef(initial) { return { current: initial }; },
      useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot(); },
    },
    console,
    setTimeout,
    clearTimeout,
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
    fetch: async () => { throw new Error("network disabled in client runtime test"); },
    URL,
    Blob,
    Uint8Array,
    ArrayBuffer,
    Symbol,
    Object,
    Error,
    Promise,
    String,
    Number,
    Math,
    Date,
    Set,
    Map,
    JSON,
    RegExp,
  };
  sandbox.window.window = sandbox.window;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { filename: "client.js" });
  return { loadCalls, styles, sandbox };
}

function makeApplyTarget() {
  const registered = [];
  const injectedSlots = [];
  const dictionaries = [];
  let original = async function originalSendSession() { return { ok: true, original: true }; };
  const conversation = {
    original,
    sendSession: original,
    draftImages() { return []; },
    releaseDraftImages() {},
    input: { shell() { return { notify() {}, addImages() { return true; } }; } },
  };
  const conversationEvents = { definitions: [], register(definition) { this.definitions.push(definition); return () => {}; } };
  const ctx = {
    effects: [],
    effect(fn, label) {
      const dispose = fn();
      this.effects.push({ label, dispose });
      return dispose;
    },
    get(name) {
      if (name === "slots") return {
        inject(slotName, factory) { injectedSlots.push({ slotName, entry: factory() }); },
        register(options, component) { registered.push({ options, component }); return { options, component }; },
      };
      if (name === "locale") return {
        bind(ns) { return (key, params) => ns + ":" + key; },
        register(ns, dict) { dictionaries.push({ ns, dict }); return () => {}; },
      };
      if (name === "conversation") return conversation;
      if (name === "conversationEvents") return conversationEvents;
      if (name === "sessions") return {};
      return undefined;
    },
  };
  return { ctx, conversation, conversationEvents, registered, injectedSlots, dictionaries };
}

test("client factory loads, applies, and registers all three UI contributions", () => {
  const client = loadClient();
  assert.equal(client.loadCalls.length, 1);
  assert.equal(client.loadCalls[0].id, "dsh-plugin-vision-bridge");

  const face = client.loadCalls[0].factory(function requireModule(name) {
    if (name === "react") return client.sandbox.React;
    if (name === "@deepseek-ai/dsh-client-ui-attachment") return null;
    throw new Error("unknown module " + name);
  });
  assert.equal(face.name, "dsh-plugin-vision-bridge");
  assert.equal(JSON.stringify(face.inject), JSON.stringify(["slots", "locale", "sessions", "conversation", "conversationEvents", "connection", "remote", "settingsScope"]));

  const target = makeApplyTarget();
  face.apply(target.ctx);

  assert.equal(client.styles.length, 1);
  assert.equal(client.styles[0].dataset.plugin, "dsh-plugin-vision-bridge");
  assert.equal(client.styles[0].dataset.pluginCss, "dsh-plugin-vision-bridge/styles");
  assert.equal(target.dictionaries[0].ns, "dsh-plugin-vision-bridge");
  assert.equal(target.conversationEvents.definitions.length, 1);
  assert.equal(target.conversationEvents.definitions[0].kind, "vision-image");
  assert.equal(target.conversationEvents.definitions[0].target, "chat");

  const slotNames = target.injectedSlots.map((entry) => entry.slotName).sort();
  assert.equal(JSON.stringify(slotNames), JSON.stringify(["conversation.chat.node", "conversation.input.left", "settings.section"]));
  const settings = target.registered.find((entry) => entry.options.name === "settings.section");
  assert.equal(settings.options.locale, "dsh-plugin-vision-bridge");
  assert.equal(settings.options.order, 80);
  const upload = target.registered.find((entry) => entry.options.name === "conversation.input.left");
  assert.equal(upload.options.locale, "dsh-plugin-vision-bridge");
});

test("sendSession wrapper is installed and restored by the fiber disposer", async () => {
  const client = loadClient();
  const face = client.loadCalls[0].factory((name) => client.sandbox.React);
  const target = makeApplyTarget();
  const originalMethod = target.conversation.original;
  face.apply(target.ctx);

  const wrapper = target.conversation.sendSession;
  assert.notEqual(wrapper, originalMethod);
  const plain = await wrapper({ sessionId: "s1", prompt: async () => ({ ok: true, prompt: true }) }, "", [], "queue");
  assert.deepEqual(plain, { ok: true, original: true });

  const wrapperEffect = target.ctx.effects.find((entry) => entry.label === "dsh-plugin-vision-bridge: sendSession wrapper");
  assert.ok(wrapperEffect);
  wrapperEffect.dispose();
  assert.notEqual(target.conversation.sendSession, wrapper);
  const restored = await target.conversation.sendSession({ sessionId: "s2", prompt: async () => ({ ok: true }) }, "", [], "queue");
  assert.equal(JSON.stringify(restored), JSON.stringify({ ok: true, original: true }));
});

test("vision-image definition builds a chat node with stable state", () => {
  const client = loadClient();
  const face = client.loadCalls[0].factory((name) => client.sandbox.React);
  const target = makeApplyTarget();
  face.apply(target.ctx);
  const definition = target.conversationEvents.definitions[0];
  const event = { type: "vision/image", seq: 3, time: 123, data: { images: [{ draftId: "d", attachment: { attachmentId: "a" } }] } };
  assert.equal(JSON.stringify(definition.match(event)), JSON.stringify({ id: "3", role: "start" }));
  assert.equal(definition.match({ type: "user/message" }), null);
  const state = definition.start({}, { event });
  assert.equal(state.seq, 3);
  const viewNode = definition.buildViewNode({ key: "ctx-key", id: "d", state, start: { location: { kind: "session" } }, matches: [] });
  assert.equal(viewNode.kind, "vision-image");
  assert.equal(viewNode.anchorSeq, 3);
  assert.equal(viewNode.visibility, "visible");
});
