/**
 * dsh-plugin-vision-bridge client half (hand-written factory-CJS, no build).
 *
 * Registered UI contributions:
 *   - conversation.input.left: an image upload button that feeds the native
 *     InputBar draft-image machine (paste/drop stay native)
 *   - conversationEvents + conversation.chat.node: renders the private
 *     `vision/image` display event as thumbnails (the description itself is
 *     the built-in context bubble that follows)
 *   - settings.section: vision API + limits configuration, log viewer, write-only key
 *
 * The core send path is a labeled effect that wraps
 * `conversation.sendSession`: the host appends the image display and a
 * tool-context message immediately (`defer: true`), then the original prompt is
 * sent as plain text and the model calls `describe_image` to recognize the
 * image. Disposal restores the original method, so HMR never permanently
 * patches the service object.
 */
window.__ModuleLoader__.load({
  id: "dsh-plugin-vision-bridge",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    var React = require("react");

    // Official durable-attachment atoms. When available (DSH 1.0.7 client
    // modules), use them for history thumbnails/lightbox; otherwise fall back
    // to the hand-written cards below.
    var attachmentUi = null;
    try {
      attachmentUi = require("@deepseek-ai/dsh-client-ui-attachment");
    } catch (error) {
      attachmentUi = null;
    }

    var NS = "dsh-plugin-vision-bridge";
    var pluginName = "dsh-plugin-vision-bridge";
    var cssTagId = "dsh-plugin-vision-bridge/styles";

    // ── css (DSW alias tokens only; no raw colors) ─────────────────────────

    (function injectCss() {
      if (typeof document === "undefined") return;
      if (document.querySelector("style[data-plugin-css=" + JSON.stringify(cssTagId) + "]") !== null) return;
      var style = document.createElement("style");
      style.setAttribute("data-plugin", pluginName);
      style.setAttribute("data-pluginCss", cssTagId);
      style.textContent = [
        ".dsh-plugin-vision-bridge-settings{display:flex;flex-direction:column;gap:14px;width:100%;max-width:640px;height:calc(100% + 24px);margin-bottom:-24px;}",
        ".dsh-plugin-vision-bridge-header{flex:none;display:flex;flex-direction:column;gap:4px;padding-bottom:10px;border-bottom:1px solid var(--dsw-alias-border-l1);}",
        ".dsh-plugin-vision-bridge-headerRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}",
        ".dsh-plugin-vision-bridge-title{color:var(--dsw-alias-label-primary);margin:0;font-size:16px;font-weight:500;line-height:24px;}",
        ".dsh-plugin-vision-bridge-intro{color:var(--dsw-alias-label-tertiary);margin:0;font-size:14px;line-height:22px;}",
        ".dsh-plugin-vision-bridge-tag{display:inline-block;font-size:11px;line-height:1.2;padding:3px 8px;border-radius:999px;font-weight:500;background:var(--dsw-alias-interactive-bg-hover-solid);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
        ".dsh-plugin-vision-bridge-tag-warn{color:var(--dsw-alias-state-warn-primary);}",
        ".dsh-plugin-vision-bridge-tag-ok{color:var(--dsw-alias-state-success-primary);}",
        ".dsh-plugin-vision-bridge-content{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:14px;padding:0 8px 0 2px;margin-right:-8px;scrollbar-width:thin;}",
        ".dsh-plugin-vision-bridge-content::-webkit-scrollbar{width:8px;background:transparent;}",
        ".dsh-plugin-vision-bridge-content::-webkit-scrollbar-thumb{background:transparent;border-radius:4px;}",
        ".dsh-plugin-vision-bridge-content:hover::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l2);}",
        ".dsh-plugin-vision-bridge-card{border:1px solid var(--dsw-alias-border-l2);background:transparent;border-radius:10px;padding:14px 16px;display:flex;flex-direction:column;gap:10px;}",
        ".dsh-plugin-vision-bridge-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}",
        ".dsh-plugin-vision-bridge-card h3{margin:0;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary);}",
        ".dsh-plugin-vision-bridge-field{display:flex;flex-direction:column;gap:4px;min-width:0;}",
        ".dsh-plugin-vision-bridge-field > span:first-child{font-size:12px;color:var(--dsw-alias-label-secondary);}",
        ".dsh-plugin-vision-bridge-input{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;transition:border-color .15s ease;}",
        ".dsh-plugin-vision-bridge-textarea{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;resize:vertical;min-height:96px;}",
        ".dsh-plugin-vision-bridge-input:focus,.dsh-plugin-vision-bridge-textarea:focus{outline:none;border-color:var(--dsw-alias-brand-primary);}",
        ".dsh-plugin-vision-bridge-input::placeholder,.dsh-plugin-vision-bridge-textarea::placeholder{color:var(--dsw-alias-label-dimmed);}",
        ".dsh-plugin-vision-bridge-hint{font-size:12px;color:var(--dsw-alias-label-tertiary);}",
        ".dsh-plugin-vision-bridge-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px 16px;}",
        ".dsh-plugin-vision-bridge-key-row{display:flex;gap:8px;align-items:flex-end;}",
        ".dsh-plugin-vision-bridge-key-row .dsh-plugin-vision-bridge-field{flex:1;}",
        ".dsh-plugin-vision-bridge-key-state{font-size:12px;line-height:28px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;}",
        ".dsh-plugin-vision-bridge-error{color:var(--dsw-alias-state-error-primary);font-size:12px;}",
        ".dsh-plugin-vision-bridge-footer{flex:none;padding:15px 2px;display:flex;flex-direction:row;align-items:center;gap:10px;background:var(--dsw-alias-bg-layer-2);border-top:1px solid var(--dsw-alias-border-l1);}",
        ".dsh-plugin-vision-bridge-footer .dsh-plugin-vision-bridge-button{flex:1 1 50%;min-width:0;height:40px;border-radius:20px;padding:0 12px;font-size:14px;font-weight:500;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);}",
        ".dsh-plugin-vision-bridge-footer .dsh-plugin-vision-bridge-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3);}",
        ".dsh-plugin-vision-bridge-footer .dsh-plugin-vision-bridge-button:disabled{opacity:.4;cursor:not-allowed;}",
        ".dsh-plugin-vision-bridge-footer .dsh-plugin-vision-bridge-button-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);border-color:transparent;}",
        ".dsh-plugin-vision-bridge-footer .dsh-plugin-vision-bridge-button-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);border-color:transparent;}",
        ".dsh-plugin-vision-bridge-footer .dsh-plugin-vision-bridge-button-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);}",
        ".dsh-plugin-vision-bridge-button{padding:5px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;transition:background .15s ease,border-color .15s ease;}",
        ".dsh-plugin-vision-bridge-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3);}",
        ".dsh-plugin-vision-bridge-button:disabled{opacity:.4;cursor:not-allowed;}",
        ".dsh-plugin-vision-bridge-button-danger{color:var(--dsw-alias-state-error-primary);}",
        ".dsh-plugin-vision-bridge-button-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);}",
        ".dsh-plugin-vision-bridge-button-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);border:none;}",
        ".dsh-plugin-vision-bridge-button-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);}",
        ".dsh-plugin-vision-bridge-log-button{font-size:11px;line-height:14px;padding:2px 8px;border-radius:6px;}",
        ".dsh-plugin-vision-bridge-upload-wrap{display:inline-flex;align-items:center;}",
        ".dsh-plugin-vision-bridge-upload-btn{box-sizing:border-box;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;padding:0;border:1px solid transparent;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;}",
        ".uV2eYG_notice{box-sizing:border-box !important;width:100% !important;max-width:var(--dsh-composer-card-max-width) !important;border-radius:22px !important;}",
        ".uV2eYG_noticeError{box-sizing:border-box !important;width:100% !important;max-width:var(--dsh-composer-card-max-width) !important;border-radius:22px !important;background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary);}",
        ".dsh-plugin-vision-bridge-upload-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
        ".dsh-plugin-vision-bridge-images{display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:520px;margin-left:auto;}",
        ".dsh-plugin-vision-bridge-image-card{display:block;border:0;padding:0;background:transparent;border-radius:12px;overflow:hidden;line-height:0;}",
        ".dsh-plugin-vision-bridge-thumb{display:inline-block;max-width:240px;max-height:200px;border-radius:12px;overflow:hidden;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);cursor:zoom-in;padding:0;}",
        ".dsh-plugin-vision-bridge-thumb img{display:block;max-width:240px;max-height:200px;width:auto;height:auto;object-fit:contain;}",
        ".dsh-plugin-vision-bridge-image-error{color:var(--dsw-alias-state-error-primary);font-size:12px;}",
        ".dsh-plugin-vision-bridge-preview{position:fixed;inset:0;z-index:1500;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask-1);}",
        ".dsh-plugin-vision-bridge-preview-frame{position:relative;box-sizing:border-box;max-width:min(960px,calc(100vw - 48px));max-height:calc(100vh - 48px);padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-shadow-lv3);}",
        ".dsh-plugin-vision-bridge-preview img{display:block;max-width:100%;max-height:calc(100vh - 88px);object-fit:contain;border-radius:8px;}",
        ".dsh-plugin-vision-bridge-preview-close{position:absolute;top:-14px;right:-14px;width:30px;height:30px;border:none;border-radius:50%;background:var(--dsw-alias-button-floating-fill);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-shadow-lv2);cursor:pointer;font-size:14px;line-height:1;}",
        ".dsh-plugin-vision-bridge-preview-close:hover{background:var(--dsw-alias-button-floating-hover);}",
        ".dsh-plugin-vision-bridge-log-overlay{position:fixed;inset:0;z-index:1600;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask-1);}",
        ".dsh-plugin-vision-bridge-log-dialog{box-sizing:border-box;width:min(720px,calc(100vw - 48px));max-height:calc(100vh - 48px);display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-shadow-lv3);}",
        ".dsh-plugin-vision-bridge-log-header{flex:none;display:flex;align-items:center;gap:8px;padding:14px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);}",
        ".dsh-plugin-vision-bridge-log-title{flex:1;min-width:0;margin:0;font-size:15px;font-weight:600;color:var(--dsw-alias-label-primary);}",
        ".dsh-plugin-vision-bridge-log-body{flex:1;min-height:0;overflow:auto;padding:12px 16px;display:flex;flex-direction:column;gap:10px;}",
        ".dsh-plugin-vision-bridge-log-empty{color:var(--dsw-alias-label-tertiary);font-size:13px;text-align:center;padding:32px 0;}",
        ".dsh-plugin-vision-bridge-log-item{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;font-size:12px;}",
        ".dsh-plugin-vision-bridge-log-item-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}",
        ".dsh-plugin-vision-bridge-log-status{font-weight:600;}",
        ".dsh-plugin-vision-bridge-log-status-ok{color:var(--dsw-alias-state-success-primary);}",
        ".dsh-plugin-vision-bridge-log-status-fail{color:var(--dsw-alias-state-error-primary);}",
        ".dsh-plugin-vision-bridge-log-meta{display:grid;grid-template-columns:max-content 1fr;gap:2px 10px;color:var(--dsw-alias-label-secondary);}",
        ".dsh-plugin-vision-bridge-log-error{color:var(--dsw-alias-state-error-primary);white-space:pre-wrap;word-break:break-all;}",
      ].join("\n");
      document.head.appendChild(style);
    })();

    // ── i18n (zh is the key source; en must stay 1:1) ──────────────────────

    var DICT = {
      zh: {
        nav: "视觉识别",
        settingsTitle: "视觉识别",
        settingsIntro: "上传图片后，由 OpenAI 兼容视觉 API 生成英文描述并写入对话上下文；DeepSeek 只读取文字描述。",
        vision: "视觉 API",
        visionHint: "OpenAI 兼容接口，实际调用 {baseUrl}/chat/completions。",
        baseUrl: "Base URL",
        baseUrlPlaceholder: "https://api.example.com/v1",
        model: "模型",
        modelPlaceholder: "例如 qwen-vl-max",
        apiKey: "API Key",
        apiKeyPlaceholder: "留空则保持不变",
        apiKeySet: "已保存 Key",
        apiKeyUnset: "未设置 Key",
        clearKey: "清除 Key",
        prompt: "描述提示词",
        promptHint: "发送图片时使用的默认提示词；describe_image 工具可传入 prompt 参数临时覆盖。默认固定英语输出，请保留英语约束。",
        timeout: "超时（秒）",
        limits: "图片限制",
        limitSingle: "单张上限（MB）",
        limitTotal: "单次合计上限（MB）",
        limitCount: "单次图片数量",
        limitPixels: "单张像素上限（百万）",
        save: "保存",
        saving: "保存中…",
        saved: "已保存",
        unsaved: "有未保存的更改",
        reset: "重置默认",
        resetting: "重置中…",
        loading: "加载中…",
        loadError: "无法加载配置：{error}",
        saveError: "保存失败：{error}",
        upload: "上传图片",
        uploadTitle: "上传图片",
        uploadUnsupported: "无法添加图片：{error}",
        uploadUnsupportedAt: "无法添加第 {index} 张图片：{error}",
        imageNodeTitle: "已上传图片",
        imageFallbackName: "图片",
        imageOpen: "查看原图",
        imageLoadFailed: "图片加载失败",
        previewClose: "关闭",
        viewLogs: "查看日志",
        logsTitle: "视觉 API 调用日志",
        logsEmpty: "暂无日志",
        logsRefresh: "刷新",
        logsClose: "关闭",
        logsLoadError: "无法加载日志：{error}",
        logsSuccess: "成功",
        logsFailed: "失败",
        logsUnknown: "未知",
        logTime: "时间",
        logKind: "类型",
        logStatus: "状态",
        logModel: "模型",
        logBaseUrl: "Base URL",
        logDuration: "耗时",
        logError: "错误信息",
        logSend: "发送图片",
        logDescribe: "重新识别",
        "errors.invalid-session": "会话不存在或已被移除",
        "errors.invalid-content": "请求内容无效",
        "errors.invalid-image-base64": "图片编码无效",
        "errors.unsupported-image-type": "不支持的图片格式（仅支持 PNG / JPEG / WebP / GIF）",
        "errors.too-many-images": "图片数量超过限制",
        "errors.image-too-large": "单张图片超过大小限制",
        "errors.images-too-large": "图片总大小超过限制",
        "errors.image-pixels-exceeded": "图片像素超过限制",
        "errors.vision-not-configured": "请先在设置中配置视觉 API 的 Base URL 和模型",
        "errors.vision-api-failed": "视觉 API 调用失败",
        "errors.vision-api-timeout": "视觉 API 调用超时",
        "errors.payload-too-large": "请求过大",
        "errors.internal": "内部错误",
      },
      en: {
        nav: "Vision Recognition",
        settingsTitle: "Vision Recognition",
        settingsIntro: "Uploaded images are described in English by an OpenAI-compatible vision API and injected into the conversation context; DeepSeek reads only the text description.",
        vision: "Vision API",
        visionHint: "OpenAI-compatible endpoint; the plugin calls {baseUrl}/chat/completions.",
        baseUrl: "Base URL",
        baseUrlPlaceholder: "https://api.example.com/v1",
        model: "Model",
        modelPlaceholder: "e.g. qwen-vl-max",
        apiKey: "API Key",
        apiKeyPlaceholder: "Leave blank to keep unchanged",
        apiKeySet: "Key saved",
        apiKeyUnset: "No key set",
        clearKey: "Clear key",
        prompt: "Description prompt",
        promptHint: "Default prompt used when sending images; the describe_image tool can pass a prompt parameter to override it per call. Output is fixed to English by default, so keep an English constraint.",
        timeout: "Timeout (seconds)",
        limits: "Image limits",
        limitSingle: "Max per image (MB)",
        limitTotal: "Max total per message (MB)",
        limitCount: "Max images per message",
        limitPixels: "Max pixels per image (million)",
        save: "Save",
        saving: "Saving…",
        saved: "Saved",
        unsaved: "Unsaved changes",
        reset: "Reset defaults",
        resetting: "Resetting…",
        loading: "Loading…",
        loadError: "Could not load config: {error}",
        saveError: "Save failed: {error}",
        upload: "Upload image",
        uploadTitle: "Upload image",
        uploadUnsupported: "Could not add image: {error}",
        uploadUnsupportedAt: "Could not add image #{index}: {error}",
        imageNodeTitle: "Uploaded images",
        imageFallbackName: "Image",
        imageOpen: "Open full size",
        imageLoadFailed: "Failed to load image",
        previewClose: "Close",
        viewLogs: "View logs",
        logsTitle: "Vision API call logs",
        logsEmpty: "No logs yet",
        logsRefresh: "Refresh",
        logsClose: "Close",
        logsLoadError: "Could not load logs: {error}",
        logsSuccess: "Success",
        logsFailed: "Failed",
        logsUnknown: "Unknown",
        logTime: "Time",
        logKind: "Type",
        logStatus: "Status",
        logModel: "Model",
        logBaseUrl: "Base URL",
        logDuration: "Duration",
        logError: "Error",
        logSend: "Send image",
        logDescribe: "Re-describe",
        "errors.invalid-session": "Session not found or removed",
        "errors.invalid-content": "Invalid request content",
        "errors.invalid-image-base64": "Invalid image encoding",
        "errors.unsupported-image-type": "Unsupported image type (PNG / JPEG / WebP / GIF only)",
        "errors.too-many-images": "Too many images",
        "errors.image-too-large": "Image exceeds the size limit",
        "errors.images-too-large": "Images exceed the total size limit",
        "errors.image-pixels-exceeded": "Image exceeds the pixel limit",
        "errors.vision-not-configured": "Configure the vision API Base URL and model in Settings first",
        "errors.vision-api-failed": "Vision API request failed",
        "errors.vision-api-timeout": "Vision API request timed out",
        "errors.payload-too-large": "Request body too large",
        "errors.internal": "Internal error",
      },
    };

    var DEFAULT_WIRE_CONFIG = {
      vision: {
        baseUrl: "",
        model: "",
        apiKey: "",
        prompt: "Describe the image in detail in English. Preserve all visible text, UI labels, code, numbers, diagrams, and spatial relationships. Do not invent details. Respond in English only.",
        timeoutMs: 60000,
      },
      limits: {
        maxImageBytes: 5242880,
        maxImagesPerMessage: 20,
        maxMessageImageBytes: 104857600,
        maxImagePixels: 40000000,
      },
    };

    // ── small helpers ──────────────────────────────────────────────────────

    function fallbackT(key, params) {
      var text = DICT.zh[key];
      if (text === undefined) text = key;
      if (params) for (var k in params) text = text.replace("{" + k + "}", String(params[k]));
      return text;
    }

    function imageMediaType(value) {
      if (typeof value === "string") {
        switch (value) {
          case "image/png":
          case "image/x-png":
            return "image/png";
          case "image/jpeg":
          case "image/jpg":
          case "image/pjpeg":
            return "image/jpeg";
          case "image/webp":
          case "image/gif":
            return value;
          default:
            throw new Error("unsupported image media type: " + (value || "(empty)"));
        }
      }
      var mime = imageMimeTypeForFile(value);
      if (mime !== "") return mime;
      throw new Error("unsupported image media type: " + ((value && value.type) || "(empty)"));
    }

    function sniffImageMediaType(bytes) {
      if (!bytes || bytes.length < 4) return "";
      if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
      if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
      if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
      if (bytes.length >= 12 &&
          bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
          bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
      return "";
    }

    function bytesToBase64(data) {
      var binary = "";
      var chunk = 32768;
      for (var offset = 0; offset < data.length; offset += chunk) {
        binary += String.fromCharCode.apply(null, data.subarray(offset, offset + chunk));
      }
      return btoa(binary);
    }

    function localizedError(t, err, fallbackKey) {
      var code = err && typeof err.code === "string" ? err.code : "";
      if (code !== "" && DICT.zh["errors." + code] !== undefined) return t("errors." + code);
      if (fallbackKey !== undefined && DICT.zh[fallbackKey] !== undefined) {
        return t(fallbackKey, { error: err && err.message ? err.message : String(err || "error") });
      }
      return err && err.message ? err.message : String(err || "error");
    }

    // ── config bus (shared by settings + send-path notices) ────────────────

    var activeScope = null;

    var configBus = {
      current: { config: DEFAULT_WIRE_CONFIG, secretSet: {}, error: null, loaded: false },
      listeners: new Set(),
      subscribe(fn) {
        this.listeners.add(fn);
        return function () { configBus.listeners.delete(fn); };
      },
      emit() {
        for (var fns = Array.from(this.listeners), i = 0; i < fns.length; i += 1) fns[i]();
      },
      set(config, secretSet) {
        this.current = { config: config, secretSet: secretSet || {}, error: null, loaded: true };
        this.emit();
      },
      fail(err) {
        this.current = Object.assign({}, this.current, { error: err, loaded: true });
        this.emit();
      },
    };

    function useConfigState() {
      return React.useSyncExternalStore(
        function (onChange) { return configBus.subscribe(onChange); },
        function () { return configBus.current; },
        function () { return configBus.current; },
      );
    }

    async function api(method, path, body, headers) {
      var res = await fetch(path, { method: method, headers: headers, body: body, cache: "no-store" });
      var data = null;
      try { data = await res.json(); } catch (err) { data = null; }
      if (!res.ok || data === null || data.ok !== true) {
        var code = data && data.error && data.error.code ? data.error.code : "http-" + res.status;
        var message = data && data.error && data.error.message ? data.error.message : ("HTTP " + res.status);
        var err = new Error(message);
        err.code = code;
        err.status = res.status;
        throw err;
      }
      if (data.config !== undefined) configBus.set(data.config, data.secretSet);
      return data;
    }

    async function refreshConfig() {
      try {
        var data = await api("GET", "/dsh-plugin-vision-bridge/config");
        return data.config;
      } catch (err) {
        configBus.fail(err);
        return null;
      }
    }

    function notifyInputError(conversation, session, t, err, fallbackKey) {
      try {
        if (conversation === undefined || session === undefined) return;
        var shell = conversation.input && conversation.input.shell(session.sessionId);
        if (shell !== undefined && typeof shell.notify === "function") {
          shell.__visionBridgeImageError = true;
          shell.notify("error", localizedError(t, err, fallbackKey));
        }
      } catch (notifyError) {
        // The InputHub restore is the important part; notice is best-effort.
      }
    }

    // ── upload button (conversation.input.left) ────────────────────────────

    function imageMimeTypeForFile(file) {
      var type = String((file && file.type) || "").toLowerCase();
      var name = String((file && file.name) || "").toLowerCase();
      if (type === "image/png" || type === "image/x-png") return "image/png";
      if (type === "image/jpeg" || type === "image/jpg" || type === "image/pjpeg") return "image/jpeg";
      if (type === "image/webp" || type === "image/gif") return type;
      if (name.slice(-4) === ".png") return "image/png";
      if (name.slice(-4) === ".jpg" || name.slice(-5) === ".jpeg") return "image/jpeg";
      if (name.slice(-5) === ".webp") return "image/webp";
      if (name.slice(-4) === ".gif") return "image/gif";
      return "";
    }

    function isSupportedImageFile(file) {
      return imageMimeTypeForFile(file) !== "";
    }

    function UploadImageButton(props) {
      var t = props.t;
      var conversation = props.conversation;
      var sessionId = props.sessionId;
      var inputRef = React.useRef(null);

      React.useEffect(function () {
        if (sessionId === undefined || sessionId === "") return undefined;
        var shell;
        try {
          shell = conversation.input.shell(sessionId);
        } catch (err) {
          return undefined;
        }
        if (shell === undefined || shell.state === undefined || typeof shell.state.subscribe !== "function" || shell.notices === undefined || typeof shell.notices.getSnapshot !== "function" || typeof shell.notices.set !== "function") return undefined;
        return shell.state.subscribe(function () {
          var snapshot = shell.state.getSnapshot();
          var imageIds = snapshot && Array.isArray(snapshot.imageIds) ? snapshot.imageIds : [];
          if (imageIds.length === 0 && shell.__visionBridgeImageError === true && shell.notices.getSnapshot() !== null) {
            shell.notices.set(null);
            shell.__visionBridgeImageError = false;
          }
        });
      }, [conversation, sessionId]);

      var onChoose = function () {
        if (inputRef.current !== null) inputRef.current.click();
      };

      var onFiles = function (event) {
        var input = event.target;
        var files = input && input.files ? Array.prototype.slice.call(input.files) : [];
        input.value = "";
        if (files.length === 0 || sessionId === undefined || sessionId === "") return;
        try {
          var invalidIndex = -1;
          for (var i = 0; i < files.length; i += 1) {
            if (!isSupportedImageFile(files[i])) {
              invalidIndex = i;
              break;
            }
          }
          if (invalidIndex !== -1) {
            var shellForInvalid = conversation.input.shell(sessionId);
            if (shellForInvalid !== undefined && typeof shellForInvalid.notify === "function") {
              shellForInvalid.__visionBridgeImageError = true;
              shellForInvalid.notify("error", t("uploadUnsupportedAt", { index: invalidIndex + 1, error: t("errors.unsupported-image-type") }));
            }
            return;
          }
          var normalizedFiles = files.map(function (file) {
            var mime = imageMimeTypeForFile(file);
            if (mime !== "" && String(file.type || "").toLowerCase() !== mime && typeof File === "function") {
              try {
                return new File([file], file.name, { type: mime, lastModified: file.lastModified });
              } catch (ignored) {
                return file;
              }
            }
            return file;
          });
          var drafts = conversation.createDraftImages(normalizedFiles);
          var shell = conversation.input.shell(sessionId);
          if (!shell.addImages(drafts.map(function (draft) { return draft.id; }))) {
            conversation.releaseDraftImages(drafts);
          }
        } catch (err) {
          try {
            var shellForError = conversation.input.shell(sessionId);
            if (shellForError !== undefined && typeof shellForError.notify === "function") {
              shellForError.__visionBridgeImageError = true;
              shellForError.notify("error", t("uploadUnsupported", { error: err && err.message ? err.message : String(err) }));
            }
          } catch (ignored) { /* no shell */ }
        }
      };

      return React.createElement(
        "span",
        { className: "dsh-plugin-vision-bridge-upload-wrap" },
        React.createElement("button", {
          type: "button",
          className: "dsh-plugin-vision-bridge-upload-btn",
          title: t("uploadTitle"),
          "aria-label": t("uploadTitle"),
          onClick: onChoose,
        }, React.createElement("svg", {
          width: 18,
          height: 18,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 2,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": true,
        }, React.createElement("rect", { x: 3, y: 3, width: 18, height: 18, rx: 3 }),
          React.createElement("circle", { cx: 8.5, cy: 8.5, r: 1.5 }),
          React.createElement("path", { d: "M21 15l-5-5L5 21" }))),
        React.createElement("input", {
          ref: inputRef,
          type: "file",
          accept: "image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif",
          multiple: true,
          style: { display: "none" },
          onChange: onFiles,
        }),
      );
    }

    // ── chat node renderer (vision/image) ─────────────────────────────────

    function VisionImageCard(props) {
      var t = props.t;
      var entry = props.entry || {};
      var attachment = entry.attachment || {};
      var loadImage = props.loadImage;
      var urlState = React.useState(null);
      var url = urlState[0];
      var setUrl = urlState[1];
      var failedState = React.useState(false);
      var failed = failedState[0];
      var setFailed = failedState[1];
      var openState = React.useState(false);
      var open = openState[0];
      var setOpen = openState[1];

      React.useEffect(function () {
        var alive = true;
        if (attachment.attachmentId === undefined || typeof loadImage !== "function") {
          setFailed(true);
          return undefined;
        }
        setUrl(null);
        setFailed(false);
        Promise.resolve(loadImage(attachment)).then(function (next) {
          if (alive) setUrl(next);
        }, function () {
          if (alive) setFailed(true);
        });
        return function () { alive = false; };
      }, [attachment.attachmentId, loadImage]);

      var name = typeof entry.name === "string" && entry.name !== "" ? entry.name : t("upload");

      return React.createElement("div", { className: "dsh-plugin-vision-bridge-image-card" },
        failed
          ? React.createElement("span", { className: "dsh-plugin-vision-bridge-image-error" }, t("loadError", { error: name }))
          : React.createElement("button", {
              type: "button",
              className: "dsh-plugin-vision-bridge-thumb",
              title: t("imageOpen"),
              "aria-label": t("imageOpen"),
              disabled: url === null,
              onClick: function () { setOpen(true); },
            }, url === null ? null : React.createElement("img", { src: url, alt: name })),
        open === true && url !== null
          ? React.createElement("div", {
              className: "dsh-plugin-vision-bridge-preview",
              onClick: function () { setOpen(false); },
            }, React.createElement("div", {
              className: "dsh-plugin-vision-bridge-preview-frame",
              onClick: function (event) { event.stopPropagation(); },
            }, React.createElement("img", { src: url, alt: name }),
              React.createElement("button", {
                type: "button",
                className: "dsh-plugin-vision-bridge-preview-close",
                "aria-label": t("previewClose"),
                title: t("previewClose"),
                onClick: function () { setOpen(false); },
              }, "×")))
          : null);
    }

    function VisionImageNode(props) {
      var t = props.t;
      var node = props.node;
      var images = node && node.data && Array.isArray(node.data.images) ? node.data.images : [];
      if (images.length === 0) return null;
      if (attachmentUi !== null && typeof attachmentUi.ImageGallery === "function") {
        return React.createElement(attachmentUi.ImageGallery, {
          images: images.map(function (entry) {
            return { attachment: entry && entry.attachment ? entry.attachment : {} };
          }),
          load: props.loadImage,
          align: "start",
          labels: {
            image: t("imageFallbackName"),
            open: t("imageOpen"),
            openNamed: function (label) { return t("imageOpen") + " — " + label; },
            loading: t("loading"),
            loadFailed: t("imageLoadFailed"),
            lightbox: {
              dialog: t("imageOpen"),
              close: t("previewClose"),
            },
          },
        });
      }
      return React.createElement("div", {
        className: "dsh-plugin-vision-bridge-images",
        "aria-label": t("imageNodeTitle"),
      }, images.map(function (entry, index) {
        return React.createElement(VisionImageCard, {
          key: entry && entry.draftId ? entry.draftId : "image-" + index,
          entry: entry,
          loadImage: props.loadImage,
          t: t,
        });
      }));
    }

    // ── conversation event definition ─────────────────────────────────────

    var visionImageDefinition = {
      kind: "vision-image",
      target: "chat",
      match: function (event) {
        if (event === undefined || event === null || event.type !== "vision/image") return null;
        return { id: String(event.seq), role: "start" };
      },
      start: function (_context, match) {
        return {
          seq: match.event.seq,
          time: match.event.time,
          images: match.event.data && Array.isArray(match.event.data.images) ? match.event.data.images : [],
        };
      },
      update: function (context) { return context.state; },
      buildViewNode: function (context) {
        if (context.state === undefined) return null;
        var location = context.start && context.start.location
          ? context.start.location
          : (context.matches.length > 0 && context.matches[0].location
            ? context.matches[0].location
            : { kind: "unresolved" });
        return {
          key: context.key,
          kind: "vision-image",
          id: context.id,
          target: "chat",
          anchorSeq: context.state.seq,
          location: location,
          visibility: "visible",
          data: context.state,
        };
      },
    };

    // ── settings section ───────────────────────────────────────────────────

    function round2(value) {
      return Math.round(Number(value) * 100) / 100;
    }

    function formFromConfig(config) {
      var cfg = config || DEFAULT_WIRE_CONFIG;
      return {
        baseUrl: cfg.vision.baseUrl || "",
        model: cfg.vision.model || "",
        apiKey: "",
        prompt: cfg.vision.prompt || "",
        timeoutSec: Math.round((cfg.vision.timeoutMs || 60000) / 1000),
        maxImageMb: round2((cfg.limits.maxImageBytes || 5242880) / 1048576),
        maxMessageMb: round2((cfg.limits.maxMessageImageBytes || 104857600) / 1048576),
        maxImages: cfg.limits.maxImagesPerMessage || 20,
        maxPixelsMp: round2((cfg.limits.maxImagePixels || 40000000) / 1000000),
      };
    }

    function VisionLogsDialog(props) {
      var t = props.t;
      var onClose = props.onClose;
      var logsState = React.useState(null);
      var logs = logsState[0];
      var setLogs = logsState[1];
      var errorState = React.useState(null);
      var error = errorState[0];
      var setError = errorState[1];
      var loadingState = React.useState(true);
      var loading = loadingState[0];
      var setLoading = loadingState[1];

      var load = function () {
        setLoading(true);
        setError(null);
        api("GET", "/dsh-plugin-vision-bridge/logs").then(function (data) {
          setLogs(data && Array.isArray(data.logs) ? data.logs : []);
        }, function (err) {
          setError(localizedError(t, err, "logsLoadError"));
        }).then(function () {
          setLoading(false);
        });
      };

      React.useEffect(function () { load(); }, []);

      return React.createElement("div", {
        className: "dsh-plugin-vision-bridge-log-overlay",
        onClick: onClose,
      }, React.createElement("div", {
        className: "dsh-plugin-vision-bridge-log-dialog",
        onClick: function (event) { event.stopPropagation(); },
      },
        React.createElement("div", { className: "dsh-plugin-vision-bridge-log-header" },
          React.createElement("h3", { className: "dsh-plugin-vision-bridge-log-title" }, t("logsTitle")),
          React.createElement("button", {
            type: "button",
            className: "dsh-plugin-vision-bridge-button",
            disabled: loading,
            onClick: load,
          }, t("logsRefresh")),
          React.createElement("button", {
            type: "button",
            className: "dsh-plugin-vision-bridge-button",
            onClick: onClose,
          }, t("logsClose"))),
        React.createElement("div", { className: "dsh-plugin-vision-bridge-log-body" },
          error !== null
            ? React.createElement("p", { className: "dsh-plugin-vision-bridge-error" }, error)
            : loading && logs === null
              ? React.createElement("p", { className: "dsh-plugin-vision-bridge-log-empty" }, t("loading"))
              : logs !== null && logs.length === 0
                ? React.createElement("p", { className: "dsh-plugin-vision-bridge-log-empty" }, t("logsEmpty"))
                : (logs || []).map(function (entry, index) {
                    var kind = entry && entry.kind === "prepare"
                      ? t("logSend")
                      : entry && entry.kind === "describe_image"
                        ? t("logDescribe")
                        : (entry && entry.kind) || t("logsUnknown");
                    var duration = entry && entry.durationMs !== undefined ? String(entry.durationMs) + " ms" : "";
                    return React.createElement("div", {
                      key: entry && entry.id ? entry.id : "log-" + index,
                      className: "dsh-plugin-vision-bridge-log-item",
                    },
                      React.createElement("div", { className: "dsh-plugin-vision-bridge-log-item-head" },
                        React.createElement("span", {
                          className: "dsh-plugin-vision-bridge-log-status " + (entry && entry.ok
                            ? "dsh-plugin-vision-bridge-log-status-ok"
                            : "dsh-plugin-vision-bridge-log-status-fail"),
                        }, entry && entry.ok ? t("logsSuccess") : t("logsFailed")),
                        React.createElement("span", null, kind),
                        duration === "" ? null : React.createElement("span", null, duration)),
                      React.createElement("div", { className: "dsh-plugin-vision-bridge-log-meta" },
                        React.createElement("span", null, t("logTime")),
                        React.createElement("span", null, entry && entry.time ? entry.time : ""),
                        React.createElement("span", null, t("logModel")),
                        React.createElement("span", null, entry && entry.model ? entry.model : ""),
                        React.createElement("span", null, t("logBaseUrl")),
                        React.createElement("span", null, entry && entry.baseUrl ? entry.baseUrl : "")),
                      entry && entry.error
                        ? React.createElement("div", { className: "dsh-plugin-vision-bridge-log-error" },
                            (entry.error.code ? entry.error.code + ": " : "") + (entry.error.message || "")
                            + (entry.error.details && entry.error.details.status ? " (HTTP " + entry.error.details.status + ")" : ""))
                        : null);
                  }))));
    }

    function VisionSettings(props) {
      var t = props.t;
      var snap = useConfigState();
      var formState = React.useState(formFromConfig(DEFAULT_WIRE_CONFIG));
      var form = formState[0];
      var setForm = formState[1];
      var busyState = React.useState(false);
      var busy = busyState[0];
      var setBusy = busyState[1];
      var dirtyState = React.useState(false);
      var dirty = dirtyState[0];
      var setDirty = dirtyState[1];
      var noticeState = React.useState(null);
      var notice = noticeState[0];
      var setNotice = noticeState[1];
      var errorState = React.useState(null);
      var error = errorState[0];
      var setError = errorState[1];
      var clearKeyState = React.useState(false);
      var clearKey = clearKeyState[0];
      var setClearKey = clearKeyState[1];
      var logsOpenState = React.useState(false);
      var logsOpen = logsOpenState[0];
      var setLogsOpen = logsOpenState[1];

      React.useEffect(function () {
        refreshConfig();
      }, []);

      React.useEffect(function () {
        if (snap !== null && snap.loaded === true && snap.error === null && !busy && !dirty) {
          setForm(formFromConfig(snap.config));
          setClearKey(false);
        }
      }, [snap, busy, dirty]);

      var update = function (key, value) {
        var next = Object.assign({}, form);
        next[key] = value;
        setForm(next);
        setDirty(true);
        setNotice(null);
        if (key === "apiKey" && String(value) !== "") setClearKey(false);
      };

      var run = async function (fn) {
        setBusy(true);
        setError(null);
        try {
          await fn();
        } catch (err) {
          setError(localizedError(t, err, "saveError"));
        } finally {
          setBusy(false);
        }
      };

      var payloadFromForm = function () {
        return {
          vision: {
            baseUrl: String(form.baseUrl || "").trim(),
            model: String(form.model || "").trim(),
            apiKey: String(form.apiKey || ""),
            prompt: String(form.prompt || ""),
            timeoutMs: Math.max(1000, Math.round(Number(form.timeoutSec || 60) * 1000)),
          },
          limits: {
            maxImageBytes: Math.max(1024, Math.round(Number(form.maxImageMb || 0) * 1048576)),
            maxImagesPerMessage: Math.max(1, Math.round(Number(form.maxImages || 20))),
            maxMessageImageBytes: Math.max(1024, Math.round(Number(form.maxMessageMb || 0) * 1048576)),
            maxImagePixels: Math.max(1, Math.round(Number(form.maxPixelsMp || 0) * 1000000)),
          },
        };
      };

      var save = function () {
        return run(async function () {
          var data = await api("POST", "/dsh-plugin-vision-bridge/config",
            JSON.stringify({ config: payloadFromForm(), clearSecrets: clearKey ? ["vision.apiKey"] : [] }),
            { "content-type": "application/json" });
          setForm(formFromConfig(data.config));
          setClearKey(false);
          setDirty(false);
          setNotice(t("saved"));
        });
      };

      var reset = function () {
        return run(async function () {
          var data = await api("POST", "/dsh-plugin-vision-bridge/config",
            JSON.stringify({ config: DEFAULT_WIRE_CONFIG, clearSecrets: ["vision.apiKey"] }),
            { "content-type": "application/json" });
          setForm(formFromConfig(data.config));
          setClearKey(false);
          setDirty(false);
          setNotice(t("saved"));
        });
      };

      var statusTag = busy
        ? React.createElement("span", { className: "dsh-plugin-vision-bridge-tag" }, t("saving"))
        : dirty
          ? React.createElement("span", { className: "dsh-plugin-vision-bridge-tag dsh-plugin-vision-bridge-tag-warn" }, t("unsaved"))
          : notice !== null
            ? React.createElement("span", { className: "dsh-plugin-vision-bridge-tag dsh-plugin-vision-bridge-tag-ok" }, notice)
            : null;

      var field = function (label, hint, input) {
        return React.createElement("label", { className: "dsh-plugin-vision-bridge-field" },
          React.createElement("span", null, label),
          input,
          hint === undefined ? null : React.createElement("span", { className: "dsh-plugin-vision-bridge-hint" }, hint));
      };

      var textInput = function (key, placeholder) {
        return React.createElement("input", {
          className: "dsh-plugin-vision-bridge-input",
          value: form[key] === undefined || form[key] === null ? "" : String(form[key]),
          placeholder: placeholder,
          onChange: function (event) { update(key, event.target.value); },
        });
      };

      var numberInput = function (key, min, step) {
        return React.createElement("input", {
          className: "dsh-plugin-vision-bridge-input",
          type: "number",
          min: min,
          step: step,
          value: form[key],
          onChange: function (event) { update(key, Number(event.target.value)); },
        });
      };

      var snapError = snap !== null && snap.error !== null ? String(snap.error.message || snap.error) : null;

      return React.createElement("div", { className: "dsh-plugin-vision-bridge-settings" },
        React.createElement("div", { className: "dsh-plugin-vision-bridge-header" },
          React.createElement("div", { className: "dsh-plugin-vision-bridge-headerRow" },
            React.createElement("h2", { className: "dsh-plugin-vision-bridge-title" }, t("settingsTitle")),
            statusTag),
          React.createElement("p", { className: "dsh-plugin-vision-bridge-intro" }, t("settingsIntro"))),
        (snapError !== null || error !== null)
          ? React.createElement("p", { className: "dsh-plugin-vision-bridge-error", role: "alert" },
              error !== null ? error : t("loadError", { error: snapError }))
          : null,
        React.createElement("div", { className: "dsh-plugin-vision-bridge-content" },
          React.createElement("div", { className: "dsh-plugin-vision-bridge-card" },
            React.createElement("div", { className: "dsh-plugin-vision-bridge-card-head" },
              React.createElement("h3", null, t("vision")),
              React.createElement("button", {
                type: "button",
                className: "dsh-plugin-vision-bridge-button dsh-plugin-vision-bridge-log-button",
                onClick: function () { setLogsOpen(true); },
              }, t("viewLogs"))),
            React.createElement("p", { className: "dsh-plugin-vision-bridge-hint" },
              t("visionHint", { baseUrl: form.baseUrl === "" ? "https://api.example.com/v1" : form.baseUrl })),
            field(t("baseUrl"), undefined, textInput("baseUrl", t("baseUrlPlaceholder"))),
            field(t("model"), undefined, textInput("model", t("modelPlaceholder"))),
            field(t("apiKey"),
              React.createElement("span", { className: "dsh-plugin-vision-bridge-key-state" },
                snap !== null && snap.secretSet && snap.secretSet["vision.apiKey"] === true ? t("apiKeySet") : t("apiKeyUnset")),
              React.createElement("div", { className: "dsh-plugin-vision-bridge-key-row" },
                React.createElement("div", { className: "dsh-plugin-vision-bridge-field", style: { flex: 1 } },
                  React.createElement("input", {
                    className: "dsh-plugin-vision-bridge-input",
                    type: "password",
                    value: form.apiKey,
                    placeholder: t("apiKeyPlaceholder"),
                    autoComplete: "new-password",
                    onChange: function (event) { update("apiKey", event.target.value); },
                  })),
                snap !== null && snap.secretSet && snap.secretSet["vision.apiKey"] === true
                  ? React.createElement("button", {
                      type: "button",
                      className: "dsh-plugin-vision-bridge-button dsh-plugin-vision-bridge-button-danger",
                      disabled: busy,
                      onClick: function () { setClearKey(!clearKey); setDirty(true); setNotice(null); },
                    }, clearKey ? t("unsaved") : t("clearKey"))
                  : null)),
            field(t("prompt"), t("promptHint"),
              React.createElement("textarea", {
                className: "dsh-plugin-vision-bridge-textarea",
                value: form.prompt,
                onChange: function (event) { update("prompt", event.target.value); },
              })),
            field(t("timeout"), undefined, numberInput("timeoutSec", 1, 1))),
          React.createElement("div", { className: "dsh-plugin-vision-bridge-card" },
            React.createElement("h3", null, t("limits")),
            React.createElement("div", { className: "dsh-plugin-vision-bridge-grid" },
              field(t("limitSingle"), undefined, numberInput("maxImageMb", 0.01, 0.5)),
              field(t("limitTotal"), undefined, numberInput("maxMessageMb", 0.01, 0.5)),
              field(t("limitCount"), undefined, numberInput("maxImages", 1, 1)),
              field(t("limitPixels"), undefined, numberInput("maxPixelsMp", 1, 1))))),
        React.createElement("div", { className: "dsh-plugin-vision-bridge-footer" },
          React.createElement("button", {
            type: "button",
            className: "dsh-plugin-vision-bridge-button dsh-plugin-vision-bridge-button-primary",
            disabled: busy,
            onClick: save,
          }, busy ? t("saving") : t("save")),
          React.createElement("button", {
            type: "button",
            className: "dsh-plugin-vision-bridge-button dsh-plugin-vision-bridge-button-danger",
            disabled: busy,
            onClick: reset,
          }, busy ? t("resetting") : t("reset"))),
        logsOpen
          ? React.createElement(VisionLogsDialog, {
              t: t,
              onClose: function () { setLogsOpen(false); },
            })
          : null);
    }

    // ── sendSession wrapper (the core bridge) ──────────────────────────────

    function installSendSessionWrapper(ctx, conversation, t) {
      return ctx.effect(function () {
        var original = conversation.sendSession.bind(conversation);

        async function bridgedSendSession(session, text, imageIds, mode) {
          var ids = Array.isArray(imageIds) ? imageIds : [];
          if (ids.length === 0) return original(session, text, ids, mode);

          var drafts = conversation.draftImages(ids);
          if (drafts.length !== ids.length) {
            var missing = new Error("one or more draft images are no longer available");
            missing.code = "invalid-content";
            throw missing;
          }

          var images = [];
          for (var index = 0; index < drafts.length; index += 1) {
            var draft = drafts[index];
            var bytes = new Uint8Array(await draft.file.arrayBuffer());
            // Trust the actual bytes over File.type/extension: macOS and some
            // browsers report renamed files (e.g. a PNG saved as "1 (1).jpg")
            // with the extension's MIME type, which would otherwise be rejected
            // by the host's magic-byte check.
            images.push({
              draftId: draft.id,
              mediaType: sniffImageMediaType(bytes) || imageMediaType(draft.file),
              data: bytesToBase64(bytes),
              name: draft.file.name || "",
            });
          }

          var prepared;
          try {
            prepared = await api("POST", "/dsh-plugin-vision-bridge/prepare",
              JSON.stringify({
                sessionId: session.sessionId,
                text: typeof text === "string" ? text : "",
                images: images,
                defer: true,
              }),
              { "content-type": "application/json" });
          } catch (err) {
            notifyInputError(conversation, session, t, err, "errors.vision-api-failed");
            throw err;
          }

          // DeepSeek is text-only; for an image-only message fall back to a
          // neutral text so empty-content admission never fails.
          var promptText = typeof prepared.text === "string" && prepared.text !== "" ? prepared.text : "Image attached.";
          var result = await session.prompt([{ type: "text", text: promptText }], mode);
          if (result === undefined || result.ok !== true) {
            var promptError = new Error(result && result.error ? result.error.message : "prompt failed");
            promptError.code = result && result.error && result.error.code ? result.error.code : "prompt-failed";
            throw promptError;
          }
          conversation.releaseDraftImages(drafts);
          return result;
        }

        conversation.sendSession = bridgedSendSession;
        return function () {
          conversation.sendSession = original;
        };
      }, pluginName + ": sendSession wrapper");
    }

    // ── plugin body ────────────────────────────────────────────────────────

    // Every hard service is declared so the fiber applies only after the
    // runtime mounts them (inject: [] applies too early and renders nothing).
    var inject = ["slots", "locale", "sessions", "conversation", "conversationEvents", "connection", "remote", "settingsScope"];

    function apply(ctx) {
      var locale = ctx.get("locale");
      if (locale !== undefined && typeof locale.register === "function") {
        ctx.effect(function () {
          return locale.register(NS, { zh: DICT.zh, en: DICT.en });
        }, pluginName + ": dictionaries");
      }
      var t = locale !== undefined && typeof locale.bind === "function" ? locale.bind(NS) : fallbackT;

      var slots = ctx.get("slots");
      if (slots === undefined) return;
      var conversation = ctx.get("conversation");
      var conversationEvents = ctx.get("conversationEvents");

      // Bind DSH 1.0.7 settingsScope when available and mirror it into the
      // shared configBus. The classic /config route remains the fallback and is
      // also used for secret-aware writes.
      activeScope = null;
      var settingsScope = ctx.get("settingsScope");
      if (settingsScope !== undefined && typeof settingsScope.bind === "function") {
        var scope = settingsScope.bind({ namespace: NS });
        activeScope = scope;
        ctx.effect(function () {
          var sync = function () {
            var snap = scope.getSnapshot();
            if (snap && snap.status === "ready" && snap.value) {
              configBus.set(snap.value, configBus.current.secretSet);
            }
          };
          sync();
          var off = scope.subscribe(sync);
          return function () {
            off();
            if (activeScope === scope) activeScope = null;
          };
        }, pluginName + ": settingsScope");
      }

      if (conversationEvents !== undefined && typeof conversationEvents.register === "function") {
        ctx.effect(function () {
          return conversationEvents.register(visionImageDefinition);
        }, pluginName + ": vision-image conversation event");
      }

      if (conversation !== undefined && typeof conversation.sendSession === "function") {
        installSendSessionWrapper(ctx, conversation, t);
      }

      slots.inject("conversation.input.left", function () {
        return slots.register({
          name: "conversation.input.left",
          id: "dsh-plugin-vision-bridge-upload",
          order: 100,
          locale: NS,
          label: function () { return t("upload"); },
          inject: function () { return { conversation: conversation }; },
        }, UploadImageButton);
      });

      slots.inject("conversation.chat.node", function () {
        return slots.register({
          name: "conversation.chat.node",
          key: "vision-image",
          locale: NS,
        }, VisionImageNode);
      });

      slots.inject("settings.section", function () {
        return slots.register({
          name: "settings.section",
          id: pluginName,
          order: 80,
          locale: NS,
          label: function () { return t("nav"); },
        }, VisionSettings);
      });
    }

    exports.apply = apply;
    exports.name = pluginName;
    exports.inject = inject;
    exports.DICT = DICT;
    return module.exports;
  },
});
