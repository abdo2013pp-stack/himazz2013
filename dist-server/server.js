// server.ts
import { GoogleGenAI } from "@google/genai";
import "dotenv/config";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";

// server/providers/types.ts
var ProviderError = class extends Error {
  constructor(message, opts) {
    super(redactSecrets(message));
    this.name = "ProviderError";
    this.status = opts.status ?? 502;
    this.code = opts.code ?? "PROVIDER_ERROR";
    this.provider = opts.provider;
    this.retryable = opts.retryable ?? (this.status === 429 || this.status >= 500);
    this.retryAfterSec = typeof opts.retryAfterSec === "number" && Number.isFinite(opts.retryAfterSec) && opts.retryAfterSec > 0 ? Math.ceil(opts.retryAfterSec) : null;
  }
};
function redactSecrets(input, extraSecrets = []) {
  let out = String(input || "");
  for (const secret of extraSecrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out.replace(/\b(sk-[A-Za-z0-9_-]{10,})\b/g, "[REDACTED]").replace(/\b(gsk_[A-Za-z0-9_-]{10,})\b/g, "[REDACTED]").replace(/\b(AIza[0-9A-Za-z_-]{10,})\b/g, "[REDACTED]").replace(/\b(Bearer\s+)[A-Za-z0-9._-]{10,}/gi, "$1[REDACTED]").replace(/(Ocp-Apim-Subscription-Key\s*[:=]\s*)[A-Za-z0-9_-]{8,}/gi, "$1[REDACTED]").replace(/(xi-api-key\s*[:=]\s*)[A-Za-z0-9_-]{8,}/gi, "$1[REDACTED]");
}
function hasArabicChars(text) {
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/.test(text);
}
function isValidKeyValue(raw, placeholders = []) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return false;
  if (placeholders.includes(trimmed)) return false;
  if (/^MY_[A-Z0-9_]+$/.test(trimmed)) return false;
  return true;
}
function parseRetryAfterSec(headerValue, nowMs = Date.now()) {
  const raw = (headerValue || "").trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? Math.ceil(num) : null;
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const deltaSec = Math.ceil((dateMs - nowMs) / 1e3);
    return deltaSec > 0 ? deltaSec : null;
  }
  return null;
}
function mapHttpProviderStatus(providerLabel, status, detail, retryAfterSec) {
  const safeDetail = redactSecrets(detail).slice(0, 180);
  if (status === 401) {
    return new ProviderError(`\u0645\u0641\u062A\u0627\u062D ${providerLabel} \u063A\u064A\u0631 \u0635\u0627\u0644\u062D \u0623\u0648 \u063A\u064A\u0631 \u0645\u0635\u0631\u062D \u0628\u0647 (401).`, {
      status: 401,
      code: "PROVIDER_AUTH_FAILED",
      provider: providerLabel,
      retryable: false
    });
  }
  if (status === 403) {
    return new ProviderError(`\u0627\u0644\u0648\u0635\u0648\u0644 \u0645\u0631\u0641\u0648\u0636 \u0645\u0646 ${providerLabel} (403). \u062A\u0623\u0643\u062F \u0645\u0646 \u0635\u0644\u0627\u062D\u064A\u0629 \u0627\u0644\u0645\u0641\u062A\u0627\u062D.`, {
      status: 403,
      code: "PROVIDER_FORBIDDEN",
      provider: providerLabel,
      retryable: false
    });
  }
  if (status === 404) {
    return new ProviderError(`\u0627\u0644\u0645\u0648\u062F\u064A\u0644 \u0623\u0648 \u0627\u0644\u0645\u0633\u0627\u0631 \u0627\u0644\u0645\u0637\u0644\u0648\u0628 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F \u0644\u062F\u0649 ${providerLabel} (404).`, {
      status: 404,
      code: "PROVIDER_NOT_FOUND",
      provider: providerLabel,
      retryable: false
    });
  }
  if (status === 429) {
    const isDailyQuota = /quota|daily|credit|limit_exceeded|character|insufficient/i.test(safeDetail) || retryAfterSec !== null && retryAfterSec !== void 0 && retryAfterSec > 300;
    return new ProviderError(
      isDailyQuota ? `\u062A\u0645 \u0627\u0633\u062A\u0646\u0641\u0627\u062F \u0627\u0644\u062D\u0635\u0629 \u0627\u0644\u064A\u0648\u0645\u064A\u0629 \u0623\u0648 \u0627\u0644\u0631\u0635\u064A\u062F \u0644\u062F\u0649 ${providerLabel} (429).` : `\u062A\u0645 \u0628\u0644\u0648\u063A \u062D\u062F \u0627\u0644\u0637\u0644\u0628\u0627\u062A \u0644\u062F\u0649 ${providerLabel} \u0645\u0624\u0642\u062A\u0627\u064B (429).`,
      {
        status: 429,
        code: isDailyQuota ? "PROVIDER_DAILY_QUOTA" : "PROVIDER_RATE_LIMITED",
        provider: providerLabel,
        retryable: true,
        retryAfterSec: retryAfterSec ?? null
      }
    );
  }
  if (status >= 500) {
    return new ProviderError(`\u062E\u062F\u0645\u0629 ${providerLabel} \u063A\u064A\u0631 \u0645\u062A\u0627\u062D\u0629 \u0645\u0624\u0642\u062A\u0627\u064B (${status}).`, {
      status: 503,
      code: "PROVIDER_UNAVAILABLE",
      provider: providerLabel,
      retryable: true,
      retryAfterSec: retryAfterSec ?? null
    });
  }
  return new ProviderError(
    safeDetail ? `\u062E\u0637\u0623 \u0645\u0646 ${providerLabel} (${status}): ${safeDetail}` : `\u062E\u0637\u0623 \u0645\u0646 ${providerLabel} (${status}).`,
    {
      status: status >= 400 && status < 600 ? status : 502,
      code: "PROVIDER_HTTP_ERROR",
      provider: providerLabel,
      retryable: status === 408 || status === 429 || status >= 500,
      retryAfterSec: retryAfterSec ?? null
    }
  );
}

// server/providers/ai/openaiCompatible.ts
function buildMessages(req) {
  const messages = [];
  if (req.systemInstruction.trim()) {
    messages.push({ role: "system", content: req.systemInstruction });
  }
  for (const turn of req.history) {
    const text = turn.text.trim();
    if (!text) continue;
    messages.push({ role: turn.role, content: text });
  }
  messages.push({ role: "user", content: req.message });
  return messages;
}
function createCombinedSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  };
}
function extractOpenAiErrorDetail(rawText) {
  try {
    const parsed = JSON.parse(rawText);
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
      return parsed.error.message;
    }
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
  }
  return rawText.slice(0, 200);
}
function createOpenAiCompatibleAiAdapter(options) {
  const fetchFn = options.fetchFn ?? fetch;
  const endpoint = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 22e3;
  const buildHeaders = () => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${options.apiKey}`,
    ...options.extraHeaders ?? {}
  });
  const handleFetchError = (err, didTimeout) => {
    if (err instanceof ProviderError) throw err;
    if (didTimeout) {
      throw new ProviderError(`\u0627\u0646\u062A\u0647\u062A \u0645\u0647\u0644\u0629 \u0627\u0644\u0631\u062F \u0645\u0646 ${options.providerLabel}.`, {
        status: 504,
        code: "PROVIDER_TIMEOUT",
        provider: options.providerLabel,
        retryable: true
      });
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw err;
    }
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [options.apiKey]);
    throw new ProviderError(`\u062A\u0639\u0630\u0631 \u0627\u0644\u0627\u062A\u0635\u0627\u0644 \u0628\u0640 ${options.providerLabel}: ${msg}`, {
      status: 502,
      code: "PROVIDER_NETWORK_ERROR",
      provider: options.providerLabel,
      retryable: true
    });
  };
  const ensureConfigured = () => {
    if (!options.apiKey.trim()) {
      throw new ProviderError(`\u0645\u0641\u062A\u0627\u062D API \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u0645\u0632\u0648\u062F ${options.providerLabel}.`, {
        status: 503,
        code: "MISSING_API_KEY",
        provider: options.providerLabel,
        retryable: false
      });
    }
  };
  return {
    id: options.providerId,
    model: options.model,
    isConfigured: () => Boolean(options.apiKey.trim()),
    async streamChat(req, onDelta) {
      ensureConfigured();
      const timeoutMs = req.timeoutMs ?? defaultTimeoutMs;
      const { signal, cleanup, didTimeout } = createCombinedSignal(timeoutMs, req.signal);
      const payload = {
        model: options.model,
        messages: buildMessages(req),
        stream: true,
        max_tokens: req.maxOutputTokens,
        temperature: req.temperature ?? 0.65
      };
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: buildHeaders(),
          body: JSON.stringify(payload),
          signal
        });
        if (!res.ok) {
          const bodyText = await res.text().catch(() => "");
          const detail = redactSecrets(extractOpenAiErrorDetail(bodyText), [options.apiKey]);
          throw mapHttpProviderStatus(options.providerLabel, res.status, detail);
        }
        if (!res.body) {
          throw new ProviderError(`\u0627\u0644\u0627\u0633\u062A\u062C\u0627\u0628\u0629 \u0627\u0644\u0645\u062A\u062F\u0641\u0642\u0629 \u063A\u064A\u0631 \u0645\u062A\u0648\u0641\u0631\u0629 \u0645\u0646 ${options.providerLabel}.`, {
            status: 502,
            code: "NO_STREAM_BODY",
            provider: options.providerLabel,
            retryable: true
          });
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let accumulated = "";
        let resolvedModel = options.model;
        const processLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith("data:")) return false;
          const data = trimmed.slice(5).trim();
          if (data === "[DONE]") return true;
          try {
            const parsed = JSON.parse(data);
            if (parsed.error?.message) {
              throw new ProviderError(
                redactSecrets(parsed.error.message, [options.apiKey]),
                {
                  status: 502,
                  code: "STREAM_PROVIDER_ERROR",
                  provider: options.providerLabel,
                  retryable: true
                }
              );
            }
            if (typeof parsed.model === "string" && parsed.model.trim()) {
              resolvedModel = parsed.model.trim();
            }
            const delta = parsed.choices?.[0]?.delta?.content;
            if (typeof delta === "string" && delta.length > 0) {
              accumulated += delta;
              onDelta(delta);
            }
          } catch (err) {
            if (err instanceof ProviderError) throw err;
          }
          return false;
        };
        let doneStream = false;
        while (!doneStream) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (processLine(line)) {
              doneStream = true;
              break;
            }
          }
        }
        if (!doneStream && buffer.trim()) {
          processLine(buffer);
        }
        return {
          text: accumulated,
          model: resolvedModel,
          provider: options.providerId
        };
      } catch (err) {
        return handleFetchError(err, didTimeout());
      } finally {
        cleanup();
      }
    },
    async generateChat(req) {
      ensureConfigured();
      const timeoutMs = req.timeoutMs ?? defaultTimeoutMs;
      const { signal, cleanup, didTimeout } = createCombinedSignal(timeoutMs, req.signal);
      const payload = {
        model: options.model,
        messages: buildMessages(req),
        stream: false,
        max_tokens: req.maxOutputTokens,
        temperature: req.temperature ?? 0.65
      };
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: buildHeaders(),
          body: JSON.stringify(payload),
          signal
        });
        if (!res.ok) {
          const bodyText = await res.text().catch(() => "");
          const detail = redactSecrets(extractOpenAiErrorDetail(bodyText), [options.apiKey]);
          throw mapHttpProviderStatus(options.providerLabel, res.status, detail);
        }
        const data = await res.json();
        const text = data.choices?.[0]?.message?.content ?? "";
        return {
          text,
          model: typeof data.model === "string" && data.model.trim() ? data.model.trim() : options.model,
          provider: options.providerId
        };
      } catch (err) {
        return handleFetchError(err, didTimeout());
      } finally {
        cleanup();
      }
    }
  };
}
function createGroqAiAdapter(opts) {
  return createOpenAiCompatibleAiAdapter({
    providerId: "groq",
    providerLabel: "Groq",
    baseUrl: opts.baseUrl || "https://api.groq.com/openai/v1",
    apiKey: opts.apiKey,
    model: (opts.model || "openai/gpt-oss-120b").trim(),
    fetchFn: opts.fetchFn,
    defaultTimeoutMs: opts.defaultTimeoutMs
  });
}
function createOpenRouterAiAdapter(opts) {
  const extraHeaders = {
    "X-Title": opts.appTitle || "HIMAZZ AI Voice Assistant"
  };
  if (opts.appUrl && /^https?:\/\//i.test(opts.appUrl)) {
    extraHeaders["HTTP-Referer"] = opts.appUrl;
  }
  return createOpenAiCompatibleAiAdapter({
    providerId: "openrouter",
    providerLabel: "OpenRouter",
    baseUrl: opts.baseUrl || "https://openrouter.ai/api/v1",
    apiKey: opts.apiKey,
    model: (opts.model || "openrouter/free").trim(),
    extraHeaders,
    fetchFn: opts.fetchFn,
    defaultTimeoutMs: opts.defaultTimeoutMs
  });
}

// server/providers/ai/index.ts
function createExternalAiAdapter(providerId, config, opts = {}) {
  if (providerId === "groq") {
    return createGroqAiAdapter({
      apiKey: config.groqApiKey,
      model: config.groqChatModel,
      fetchFn: opts.fetchFn,
      defaultTimeoutMs: opts.timeoutMs
    });
  }
  if (providerId === "openrouter") {
    return createOpenRouterAiAdapter({
      apiKey: config.openrouterApiKey,
      model: config.openrouterChatModel,
      appUrl: config.appUrl,
      fetchFn: opts.fetchFn,
      defaultTimeoutMs: opts.timeoutMs
    });
  }
  return null;
}

// server/providers/config.ts
var VALID_AI_PROVIDERS = ["gemini", "groq", "openrouter"];
var VALID_TTS_PROVIDERS = ["gemini", "cloned", "azure", "elevenlabs", "openai"];
var VALID_STT_PROVIDERS = ["gemini", "groq"];
var DEFAULT_GROQ_CHAT_MODEL = "openai/gpt-oss-120b";
var DEFAULT_GROQ_STT_MODEL = "whisper-large-v3-turbo";
var DEFAULT_OPENROUTER_CHAT_MODEL = "openrouter/free";
var DEFAULT_AZURE_TTS_VOICE_AR_MALE = "ar-EG-ShakirNeural";
var DEFAULT_AZURE_TTS_VOICE_AR_FEMALE = "ar-EG-SalmaNeural";
var DEFAULT_AZURE_TTS_VOICE_EN = "en-US-AndrewNeural";
var DEFAULT_ELEVENLABS_MODEL_ID = "eleven_flash_v2_5";
function parseTtsFallbackOrder(raw, primary, backup) {
  const trimmed = (raw || "").trim();
  if (trimmed) {
    const parsed = [];
    for (const part of trimmed.split(",")) {
      const id = part.trim().toLowerCase();
      if (VALID_TTS_PROVIDERS.includes(id)) {
        const typed = id;
        if (!parsed.includes(typed)) parsed.push(typed);
      }
    }
    if (parsed.length > 0) {
      return { order: parsed, explicit: true };
    }
  }
  const order = [primary];
  if (backup && !order.includes(backup)) {
    order.push(backup);
  }
  return { order, explicit: false };
}
function normalizeProviderId(raw, allowed, fallback) {
  const val = (raw || "").trim().toLowerCase();
  if (allowed.includes(val)) {
    return val;
  }
  return fallback;
}
function normalizeOptionalProviderId(raw, allowed) {
  const val = (raw || "").trim().toLowerCase();
  if (!val || val === "none" || val === "off") return null;
  if (allowed.includes(val)) {
    return val;
  }
  return null;
}
function parseAllowedOrigins(raw) {
  const origins = [];
  const invalidEntries = [];
  if (!raw || !raw.trim()) {
    return { origins, invalidEntries };
  }
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed === "*") {
      invalidEntries.push("*");
      continue;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        invalidEntries.push(trimmed);
        continue;
      }
      const normalized = parsed.origin;
      if (!origins.includes(normalized)) {
        origins.push(normalized);
      }
    } catch {
      invalidEntries.push(trimmed);
    }
  }
  return { origins, invalidEntries };
}
function isOriginAllowed(origin, allowlist) {
  if (!origin || allowlist.length === 0) return false;
  try {
    const normalized = new URL(origin).origin;
    return allowlist.includes(normalized);
  } catch {
    return false;
  }
}
function loadProviderConfig(env = process.env) {
  const { origins } = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  const rawTtsProvider = (env.TTS_PROVIDER || "").trim().toLowerCase();
  const ttsProviderExplicit = Boolean(
    rawTtsProvider && VALID_TTS_PROVIDERS.includes(rawTtsProvider)
  );
  const elevenlabsApiKey = isValidKeyValue(env.ELEVENLABS_API_KEY) ? env.ELEVENLABS_API_KEY.trim() : "";
  const elevenlabsVoiceId = (env.ELEVENLABS_VOICE_ID || "").trim();
  const hasElevenLabsEnv = Boolean(elevenlabsApiKey);
  const rawTtsFallbackOrder = (env.TTS_FALLBACK_ORDER || "").trim();
  const defaultPrimaryTts = !ttsProviderExplicit && !rawTtsFallbackOrder && hasElevenLabsEnv && elevenlabsVoiceId ? "elevenlabs" : "gemini";
  const ttsProvider = normalizeProviderId(env.TTS_PROVIDER, VALID_TTS_PROVIDERS, defaultPrimaryTts);
  const rawBackup = (env.TTS_BACKUP_PROVIDER || "").trim().toLowerCase();
  const defaultBackupTts = !rawBackup && !rawTtsFallbackOrder && ttsProvider === "elevenlabs" ? "gemini" : null;
  const ttsBackupProvider = normalizeOptionalProviderId(env.TTS_BACKUP_PROVIDER, VALID_TTS_PROVIDERS) ?? defaultBackupTts;
  const fallbackInfo = parseTtsFallbackOrder(env.TTS_FALLBACK_ORDER, ttsProvider, ttsBackupProvider);
  return {
    // AI default remains Gemini unless explicitly overridden.
    aiProvider: normalizeProviderId(env.AI_PROVIDER, VALID_AI_PROVIDERS, "gemini"),
    aiBackupProvider: normalizeOptionalProviderId(env.AI_BACKUP_PROVIDER, VALID_AI_PROVIDERS),
    ttsProvider: fallbackInfo.explicit ? fallbackInfo.order[0] : ttsProvider,
    ttsBackupProvider: fallbackInfo.explicit ? fallbackInfo.order[1] ?? null : ttsBackupProvider,
    ttsFallbackOrder: fallbackInfo.order,
    ttsFallbackOrderExplicit: fallbackInfo.explicit,
    ttsProviderExplicit,
    sttProvider: normalizeProviderId(env.STT_PROVIDER, VALID_STT_PROVIDERS, "gemini"),
    serveStatic: (env.SERVE_STATIC || "").trim().toLowerCase() !== "false",
    allowedOrigins: origins,
    appUrl: (env.APP_URL || "").trim(),
    geminiApiKey: isValidKeyValue(env.GEMINI_API_KEY) ? env.GEMINI_API_KEY.trim() : "",
    groqApiKey: isValidKeyValue(env.GROQ_API_KEY) ? env.GROQ_API_KEY.trim() : "",
    openrouterApiKey: isValidKeyValue(env.OPENROUTER_API_KEY) ? env.OPENROUTER_API_KEY.trim() : "",
    azureSpeechKey: isValidKeyValue(env.AZURE_SPEECH_KEY) ? env.AZURE_SPEECH_KEY.trim() : "",
    azureSpeechRegion: (env.AZURE_SPEECH_REGION || "").trim().toLowerCase(),
    elevenlabsApiKey,
    openaiApiKey: isValidKeyValue(env.OPENAI_API_KEY) ? env.OPENAI_API_KEY.trim() : "",
    strictVoiceIdentity: (env.TTS_STRICT_VOICE_IDENTITY || "true").trim().toLowerCase() !== "false",
    voiceRefAudioId: (env.HIMAZZ_VOICE_REF_AUDIO_ID || "").trim(),
    clonedTtsUrl: (env.HIMAZZ_CLONED_TTS_URL || "").trim(),
    clonedTtsApiKey: isValidKeyValue(env.HIMAZZ_CLONED_TTS_API_KEY) ? env.HIMAZZ_CLONED_TTS_API_KEY.trim() : "",
    clonedTtsModel: (env.HIMAZZ_CLONED_TTS_MODEL || "voicetut-tts-gguf").trim(),
    groqChatModel: (env.GROQ_CHAT_MODEL || DEFAULT_GROQ_CHAT_MODEL).trim(),
    groqSttModel: (env.GROQ_STT_MODEL || DEFAULT_GROQ_STT_MODEL).trim(),
    openrouterChatModel: (env.OPENROUTER_CHAT_MODEL || DEFAULT_OPENROUTER_CHAT_MODEL).trim(),
    azureVoiceArMale: (env.AZURE_TTS_VOICE_AR_MALE || DEFAULT_AZURE_TTS_VOICE_AR_MALE).trim(),
    azureVoiceArFemale: (env.AZURE_TTS_VOICE_AR_FEMALE || DEFAULT_AZURE_TTS_VOICE_AR_FEMALE).trim(),
    azureVoiceEn: (env.AZURE_TTS_VOICE_EN || DEFAULT_AZURE_TTS_VOICE_EN).trim(),
    elevenlabsVoiceId: (env.ELEVENLABS_VOICE_ID || "").trim(),
    elevenlabsModelId: (env.ELEVENLABS_MODEL_ID || DEFAULT_ELEVENLABS_MODEL_ID).trim()
  };
}
function checkAiProviderVars(provider, config, scope) {
  if (provider === "gemini" && !config.geminiApiKey) {
    return {
      scope,
      provider,
      message: "\u0645\u0641\u062A\u0627\u062D GEMINI_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u0645\u0632\u0648\u062F \u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A Gemini.",
      missingVars: ["GEMINI_API_KEY"]
    };
  }
  if (provider === "groq" && !config.groqApiKey) {
    return {
      scope,
      provider,
      message: "\u0645\u0641\u062A\u0627\u062D GROQ_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u0645\u0632\u0648\u062F Groq.",
      missingVars: ["GROQ_API_KEY"]
    };
  }
  if (provider === "openrouter" && !config.openrouterApiKey) {
    return {
      scope,
      provider,
      message: "\u0645\u0641\u062A\u0627\u062D OPENROUTER_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u0645\u0632\u0648\u062F OpenRouter.",
      missingVars: ["OPENROUTER_API_KEY"]
    };
  }
  return null;
}
function checkTtsProviderVars(provider, config, scope) {
  if (provider === "gemini" && !config.geminiApiKey) {
    return {
      scope,
      provider,
      message: "\u0645\u0641\u062A\u0627\u062D GEMINI_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u062E\u062F\u0645\u0629 Gemini TTS.",
      missingVars: ["GEMINI_API_KEY"]
    };
  }
  if (provider === "azure") {
    const missing = [];
    if (!config.azureSpeechKey) missing.push("AZURE_SPEECH_KEY");
    if (!config.azureSpeechRegion) missing.push("AZURE_SPEECH_REGION");
    if (missing.length > 0) {
      return {
        scope,
        provider,
        message: "\u0625\u0639\u062F\u0627\u062F\u0627\u062A Azure AI Speech \u0646\u0627\u0642\u0635\u0629 (\u0627\u0644\u0645\u0641\u062A\u0627\u062D \u0623\u0648 \u0627\u0644\u0645\u0646\u0637\u0642\u0629).",
        missingVars: missing
      };
    }
  }
  if (provider === "elevenlabs") {
    const missing = [];
    if (!config.elevenlabsApiKey) missing.push("ELEVENLABS_API_KEY");
    if (!config.elevenlabsVoiceId) missing.push("ELEVENLABS_VOICE_ID");
    if (missing.length > 0) {
      return {
        scope,
        provider,
        message: "\u0625\u0639\u062F\u0627\u062F\u0627\u062A ElevenLabs \u0646\u0627\u0642\u0635\u0629 (\u0627\u0644\u0645\u0641\u062A\u0627\u062D \u0623\u0648 \u0645\u0639\u0631\u0641 \u0627\u0644\u0635\u0648\u062A).",
        missingVars: missing
      };
    }
  }
  if (provider === "cloned") {
    const missing = [];
    if (!config.clonedTtsUrl) missing.push("HIMAZZ_CLONED_TTS_URL");
    if (!config.voiceRefAudioId) missing.push("HIMAZZ_VOICE_REF_AUDIO_ID");
    if (missing.length > 0) {
      return {
        scope,
        provider,
        message: "\u0625\u0639\u062F\u0627\u062F\u0627\u062A \u062E\u0627\u062F\u0645 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0648\u062A\u064A \u0646\u0627\u0642\u0635\u0629 (\u0627\u0644\u0631\u0627\u0628\u0637 \u0623\u0648 \u0645\u0639\u0631\u0641 \u0627\u0644\u0635\u0648\u062A \u0627\u0644\u0645\u0631\u062C\u0639\u064A).",
        missingVars: missing
      };
    }
  }
  if (provider === "openai" && !config.openaiApiKey) {
    return {
      scope,
      provider,
      message: "\u0645\u0641\u062A\u0627\u062D OPENAI_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u0645\u0632\u0648\u062F OpenAI TTS.",
      missingVars: ["OPENAI_API_KEY"]
    };
  }
  return null;
}
function validateProviderConfig(config, env = process.env) {
  const warnings = [];
  const aiWarn = checkAiProviderVars(config.aiProvider, config, "ai");
  if (aiWarn) warnings.push(aiWarn);
  if (config.aiBackupProvider) {
    const backupWarn = checkAiProviderVars(config.aiBackupProvider, config, "ai_backup");
    if (backupWarn) warnings.push(backupWarn);
  }
  const ttsWarn = checkTtsProviderVars(config.ttsProvider, config, "tts");
  if (ttsWarn) warnings.push(ttsWarn);
  if (config.ttsBackupProvider) {
    const backupTtsWarn = checkTtsProviderVars(config.ttsBackupProvider, config, "tts_backup");
    if (backupTtsWarn) warnings.push(backupTtsWarn);
  }
  if (config.sttProvider === "gemini" && !config.geminiApiKey) {
    warnings.push({
      scope: "stt",
      provider: "gemini",
      message: "\u0645\u0641\u062A\u0627\u062D GEMINI_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u062E\u062F\u0645\u0629 Gemini STT.",
      missingVars: ["GEMINI_API_KEY"]
    });
  } else if (config.sttProvider === "groq" && !config.groqApiKey) {
    warnings.push({
      scope: "stt",
      provider: "groq",
      message: "\u0645\u0641\u062A\u0627\u062D GROQ_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u062E\u062F\u0645\u0629 Groq Whisper STT.",
      missingVars: ["GROQ_API_KEY"]
    });
  }
  const { invalidEntries } = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  if (invalidEntries.length > 0) {
    warnings.push({
      scope: "cors",
      provider: "cors",
      message: `\u062A\u0645 \u062A\u062C\u0627\u0647\u0644 \u0642\u064A\u0645 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D\u0629 \u0641\u064A ALLOWED_ORIGINS (\u064A\u064F\u0645\u0646\u0639 \u0627\u0633\u062A\u062E\u062F\u0627\u0645 * \u0623\u0648 \u0631\u0648\u0627\u0628\u0637 \u0628\u062F\u0648\u0646 http/https).`,
      missingVars: ["ALLOWED_ORIGINS"]
    });
  }
  return warnings;
}

// server/providers/stt/groqWhisper.ts
function extensionForMime(mimeType) {
  const clean = mimeType.split(";")[0].trim().toLowerCase();
  if (clean === "audio/mp3" || clean === "audio/mpeg") return "mp3";
  if (clean === "audio/wav") return "wav";
  if (clean === "audio/ogg") return "ogg";
  if (clean === "audio/mp4") return "m4a";
  return "webm";
}
function createGroqWhisperSttAdapter(options) {
  const fetchFn = options.fetchFn ?? fetch;
  const model = (options.model || DEFAULT_GROQ_STT_MODEL).trim();
  const endpoint = `${(options.baseUrl || "https://api.groq.com/openai/v1").replace(/\/+$/, "")}/audio/transcriptions`;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 2e4;
  return {
    id: "groq",
    model,
    isConfigured: () => Boolean(options.apiKey.trim()),
    async transcribe(req) {
      if (!options.apiKey.trim()) {
        throw new ProviderError("\u0645\u0641\u062A\u0627\u062D GROQ_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u062E\u062F\u0645\u0629 Groq Whisper STT.", {
          status: 503,
          code: "MISSING_API_KEY",
          provider: "Groq Whisper",
          retryable: false
        });
      }
      const audioBuffer = Buffer.from(req.audioBase64, "base64");
      if (audioBuffer.byteLength === 0) {
        throw new ProviderError("\u0628\u064A\u0627\u0646\u0627\u062A \u0627\u0644\u0635\u0648\u062A \u0641\u0627\u0631\u063A\u0629.", {
          status: 400,
          code: "EMPTY_AUDIO",
          provider: "Groq Whisper",
          retryable: false
        });
      }
      const mimeType = req.mimeType.split(";")[0].trim().toLowerCase() || "audio/webm";
      const fileName = `audio.${extensionForMime(mimeType)}`;
      const form = new FormData();
      form.append("file", new Blob([audioBuffer], { type: mimeType }), fileName);
      form.append("model", model);
      form.append("language", req.language === "ar-EG" ? "ar" : "en");
      form.append("response_format", "json");
      const controller = new AbortController();
      let timedOut = false;
      const onExternalAbort = () => controller.abort(req.signal?.reason);
      if (req.signal) {
        if (req.signal.aborted) controller.abort(req.signal.reason);
        else req.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, req.timeoutMs ?? defaultTimeoutMs);
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiKey.trim()}`
          },
          body: form,
          signal: controller.signal
        });
        if (!res.ok) {
          const bodyText = await res.text().catch(() => "");
          throw mapHttpProviderStatus(
            "Groq Whisper",
            res.status,
            redactSecrets(bodyText, [options.apiKey])
          );
        }
        const payload = await res.json();
        return {
          transcript: typeof payload.text === "string" ? payload.text.trim() : "",
          provider: "groq",
          model
        };
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        if (timedOut) {
          throw new ProviderError("\u0627\u0646\u062A\u0647\u062A \u0645\u0647\u0644\u0629 \u062A\u0641\u0631\u064A\u063A \u0627\u0644\u0635\u0648\u062A \u0645\u0646 Groq Whisper.", {
            status: 504,
            code: "PROVIDER_TIMEOUT",
            provider: "Groq Whisper",
            retryable: true
          });
        }
        if (err instanceof Error && err.name === "AbortError") throw err;
        throw new ProviderError(
          `\u062A\u0639\u0630\u0631 \u0627\u0644\u0627\u062A\u0635\u0627\u0644 \u0628\u0640 Groq Whisper: ${redactSecrets(
            err instanceof Error ? err.message : String(err),
            [options.apiKey]
          )}`,
          {
            status: 502,
            code: "PROVIDER_NETWORK_ERROR",
            provider: "Groq Whisper",
            retryable: true
          }
        );
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onExternalAbort);
      }
    }
  };
}

// server/providers/stt/index.ts
function createExternalSttAdapter(providerId, config, opts = {}) {
  if (providerId === "groq") {
    return createGroqWhisperSttAdapter({
      apiKey: config.groqApiKey,
      model: config.groqSttModel,
      fetchFn: opts.fetchFn,
      defaultTimeoutMs: opts.timeoutMs
    });
  }
  return null;
}

// server/providers/tts/azure.ts
function escapeXml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function resolveAzureVoice(req, opts) {
  const isArabicText = hasArabicChars(req.text);
  const requested = (req.voice || "").trim();
  if (requested === "ar-EG-SalmaNeural" || requested === opts.voiceArFemale) {
    return { voiceName: opts.voiceArFemale, xmlLang: "ar-EG" };
  }
  if (requested === "ar-EG-ShakirNeural" || requested === opts.voiceArMale) {
    return { voiceName: opts.voiceArMale, xmlLang: "ar-EG" };
  }
  if (isArabicText || req.language === "ar-EG") {
    const preferFemale = requested === "Kore" || requested === "Zephyr";
    return {
      voiceName: preferFemale ? opts.voiceArFemale : opts.voiceArMale,
      xmlLang: "ar-EG"
    };
  }
  if (requested.startsWith("en-") && /Neural$/i.test(requested)) {
    return { voiceName: requested, xmlLang: "en-US" };
  }
  return { voiceName: opts.voiceEn, xmlLang: "en-US" };
}
function buildAzureSsml(text, voiceName, xmlLang) {
  return [
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${escapeXml(xmlLang)}">`,
    `<voice name="${escapeXml(voiceName)}">${escapeXml(text)}</voice>`,
    `</speak>`
  ].join("");
}
function createAzureTtsAdapter(options) {
  const fetchFn = options.fetchFn ?? fetch;
  const outputFormat = options.outputFormat ?? "riff-24khz-16bit-mono-pcm";
  const voiceArMale = (options.voiceArMale || DEFAULT_AZURE_TTS_VOICE_AR_MALE).trim();
  const voiceArFemale = (options.voiceArFemale || DEFAULT_AZURE_TTS_VOICE_AR_FEMALE).trim();
  const voiceEn = (options.voiceEn || DEFAULT_AZURE_TTS_VOICE_EN).trim();
  const region = options.region.trim().toLowerCase();
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 15e3;
  const isValidRegion = (r) => /^[a-z0-9-]{3,32}$/.test(r);
  return {
    id: "azure",
    model: voiceArMale,
    isConfigured: () => Boolean(options.apiKey.trim() && isValidRegion(region)),
    async synthesize(req) {
      if (!options.apiKey.trim() || !isValidRegion(region)) {
        throw new ProviderError("\u0625\u0639\u062F\u0627\u062F\u0627\u062A Azure AI Speech \u063A\u064A\u0631 \u0645\u0643\u062A\u0645\u0644\u0629 (\u0627\u0644\u0645\u0641\u062A\u0627\u062D \u0623\u0648 \u0627\u0644\u0645\u0646\u0637\u0642\u0629).", {
          status: 503,
          code: "MISSING_API_KEY",
          provider: "Azure AI Speech",
          retryable: false
        });
      }
      const cleanText = req.text.trim();
      if (!cleanText) {
        throw new ProviderError("\u0627\u0644\u0646\u0635 \u0627\u0644\u0645\u0637\u0644\u0648\u0628 \u0646\u0637\u0642\u0647 \u0641\u0627\u0631\u063A.", {
          status: 400,
          code: "EMPTY_TEXT",
          provider: "Azure AI Speech",
          retryable: false
        });
      }
      const { voiceName, xmlLang } = resolveAzureVoice(
        { text: cleanText, language: req.language, voice: req.voice },
        { voiceArMale, voiceArFemale, voiceEn }
      );
      if (hasArabicChars(cleanText) && /^en-/i.test(voiceName)) {
        throw new ProviderError("\u062A\u0645 \u0645\u0646\u0639 \u0627\u0633\u062A\u062E\u062F\u0627\u0645 \u0635\u0648\u062A \u0625\u0646\u062C\u0644\u064A\u0632\u064A \u0644\u0646\u0637\u0642 \u0646\u0635 \u0639\u0631\u0628\u064A.", {
          status: 422,
          code: "VOICE_LANGUAGE_MISMATCH",
          provider: "Azure AI Speech",
          retryable: false
        });
      }
      const endpoint = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
      const ssml = buildAzureSsml(cleanText, voiceName, xmlLang);
      const controller = new AbortController();
      let timedOut = false;
      const onExternalAbort = () => controller.abort(req.signal?.reason);
      if (req.signal) {
        if (req.signal.aborted) controller.abort(req.signal.reason);
        else req.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, req.timeoutMs ?? defaultTimeoutMs);
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            "Ocp-Apim-Subscription-Key": options.apiKey.trim(),
            "Content-Type": "application/ssml+xml",
            "X-Microsoft-OutputFormat": outputFormat,
            "User-Agent": "himazz-voice-assistant"
          },
          body: ssml,
          signal: controller.signal
        });
        if (!res.ok) {
          const bodyText = await res.text().catch(() => "");
          throw mapHttpProviderStatus(
            "Azure AI Speech",
            res.status,
            redactSecrets(bodyText, [options.apiKey]),
            parseRetryAfterSec(res.headers.get("retry-after"))
          );
        }
        const audioBuf = Buffer.from(await res.arrayBuffer());
        if (audioBuf.byteLength === 0) {
          throw new ProviderError("Azure AI Speech \u0623\u0639\u0627\u062F \u0627\u0633\u062A\u062C\u0627\u0628\u0629 \u0635\u0648\u062A\u064A\u0629 \u0641\u0627\u0631\u063A\u0629.", {
            status: 502,
            code: "EMPTY_AUDIO",
            provider: "Azure AI Speech",
            retryable: true
          });
        }
        const mimeType = outputFormat === "audio-24khz-48kbitrate-mono-mp3" ? "audio/mpeg" : "audio/wav";
        return {
          audioBase64: audioBuf.toString("base64"),
          mimeType,
          sampleRate: 24e3,
          provider: "azure",
          model: voiceName,
          voice: voiceName,
          bytes: audioBuf.byteLength
        };
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        if (timedOut) {
          throw new ProviderError("\u0627\u0646\u062A\u0647\u062A \u0645\u0647\u0644\u0629 \u0627\u0644\u0631\u062F \u0645\u0646 Azure AI Speech.", {
            status: 504,
            code: "PROVIDER_TIMEOUT",
            provider: "Azure AI Speech",
            retryable: true
          });
        }
        if (err instanceof Error && err.name === "AbortError") throw err;
        throw new ProviderError(
          `\u062A\u0639\u0630\u0631 \u0627\u0644\u0627\u062A\u0635\u0627\u0644 \u0628\u0640 Azure AI Speech: ${redactSecrets(
            err instanceof Error ? err.message : String(err),
            [options.apiKey]
          )}`,
          {
            status: 502,
            code: "PROVIDER_NETWORK_ERROR",
            provider: "Azure AI Speech",
            retryable: true
          }
        );
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onExternalAbort);
      }
    }
  };
}

// server/providers/tts/voiceIdentity.ts
var DEFAULT_VOICE_IDENTITY_PROFILE = {
  id: "himazz-eg-young-male-v1",
  labelAr: "\u0647\u064A\u0645\u0627\u0632 \u2014 \u0634\u0627\u0628 \u0625\u0633\u0643\u0646\u062F\u0631\u0627\u0646\u064A \u062F\u0627\u0641\u0626 (\u0647\u0648\u064A\u0629 \u0645\u0648\u062D\u062F\u0629)",
  labelEn: "HIMAZZ \u2014 Warm Young Alexandrian Male (Unified Identity)",
  language: "ar-EG",
  accent: "alexandrian-egyptian",
  gender: "male",
  ageProfile: "young-adult",
  style: "Young Egyptian male from Alexandria, warm calm conversational tone, natural colloquial phrasing, clear articulation, steady medium pace, never robotic.",
  pitchHint: "neutral-warm",
  speakingRate: 1,
  geminiVoice: "Puck",
  referenceAudioConfigured: false,
  referenceAudioId: null,
  referenceAudioNoteAr: "\u0644\u0627 \u064A\u0648\u062C\u062F \u0645\u0644\u0641 \u0635\u0648\u062A \u0645\u0631\u062C\u0639\u064A \u0645\u064F\u0631\u0641\u0642 \u062D\u0627\u0644\u064A\u0627\u064B. \u064A\u062A\u0645 \u062A\u0648\u062D\u064A\u062F \u0627\u0644\u0647\u0648\u064A\u0629 \u062D\u0627\u0644\u064A\u0627\u064B \u0639\u0628\u0631 \u0646\u0641\u0633 \u0627\u0644\u0635\u0648\u062A \u0627\u0644\u0645\u0635\u0631\u0651\u062D \u0628\u0647 (Puck) \u0628\u064A\u0646 \u0645\u0648\u062F\u064A\u0644\u0627\u062A Gemini \u0627\u0644\u0645\u062A\u0648\u0627\u0641\u0642\u0629 \u0641\u0642\u0637.",
  referenceAudioNoteEn: "No reference audio sample is attached yet. Identity is currently locked to the exact same authorized voice (Puck) across compatible Gemini TTS models only.",
  minSimilarityThreshold: 0.78,
  strictIdentityDefault: true
};
function buildVoiceIdentityProfile(opts = {}) {
  const refId = (opts.referenceAudioId || "").trim() || null;
  return {
    ...DEFAULT_VOICE_IDENTITY_PROFILE,
    geminiVoice: "Puck",
    referenceAudioConfigured: Boolean(refId),
    referenceAudioId: refId,
    referenceAudioNoteAr: refId ? `\u062A\u0645 \u0631\u0628\u0637 \u0645\u0639\u0631\u0641 \u0627\u0644\u0635\u0648\u062A \u0627\u0644\u0645\u0631\u062C\u0639\u064A \u0627\u0644\u0645\u0635\u0631\u0651\u062D \u0628\u0647 (${refId}) \u0644\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0641\u0631\u064A \u0641\u064A \u0627\u0644\u0645\u0632\u0648\u062F\u0627\u062A \u0627\u0644\u0645\u062A\u0648\u0627\u0641\u0642\u0629. \u064A\u0644\u0632\u0645 \u0642\u064A\u0627\u0633 \u0627\u0644\u062A\u0634\u0627\u0628\u0647 \u0627\u0644\u0635\u0648\u062A\u064A \u0627\u0644\u0641\u0639\u0644\u064A \u0642\u0628\u0644 \u0627\u0639\u062A\u0628\u0627\u0631 \u0627\u0644\u062C\u0648\u062F\u062A\u064A\u0646 \u0645\u062A\u0637\u0627\u0628\u0642\u062A\u064A\u0646.` : DEFAULT_VOICE_IDENTITY_PROFILE.referenceAudioNoteAr,
    referenceAudioNoteEn: refId ? `Authorized reference voice ID (${refId}) is configured for zero-shot cloning on compatible providers. Acoustic similarity must still be measured before claiming parity.` : DEFAULT_VOICE_IDENTITY_PROFILE.referenceAudioNoteEn,
    strictIdentityDefault: opts.strictIdentity ?? true
  };
}
function isSafeEndpointUrl(rawUrl) {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (!parsed.hostname) return false;
    return true;
  } catch {
    return false;
  }
}
function evaluateProviderIdentity(input) {
  const threshold = input.minSimilarityThreshold ?? DEFAULT_VOICE_IDENTITY_PROFILE.minSimilarityThreshold;
  const sim = typeof input.measuredSimilarity === "number" ? input.measuredSimilarity : null;
  if (input.provider === "gemini") {
    return {
      eligible: true,
      tier: "exact-match",
      identityMode: "exact-prebuilt-match",
      verifiedSimilarity: sim,
      reasonAr: "\u064A\u0633\u062A\u062E\u062F\u0645 \u0646\u0641\u0633 \u0627\u0644\u0635\u0648\u062A \u0627\u0644\u0645\u0635\u0631\u0651\u062D \u0628\u0647 (Puck) \u0648\u0625\u0639\u062F\u0627\u062F\u0627\u062A \u0627\u0644\u0646\u0628\u0631\u0629 \u0627\u0644\u0625\u0633\u0643\u0646\u062F\u0631\u0627\u0646\u064A\u0629 \u0628\u064A\u0646 \u0645\u0648\u062F\u064A\u0644\u0627\u062A Gemini.",
      reasonEn: "Uses the exact same authorized voice (Puck) and Alexandrian style prompt across Gemini TTS models."
    };
  }
  if (input.provider === "cloned") {
    if (!input.referenceAudioConfigured) {
      return {
        eligible: false,
        tier: "blocked",
        identityMode: "reference-cloning",
        verifiedSimilarity: sim,
        reasonAr: "\u062E\u0627\u062F\u0645 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0648\u062A\u064A \u063A\u064A\u0631 \u0645\u0631\u0628\u0648\u0637 \u0628\u0635\u0648\u062A \u0645\u0631\u062C\u0639\u064A (HIMAZZ_VOICE_REF_AUDIO_ID).",
        reasonEn: "Cloned TTS endpoint has no configured reference voice ID (HIMAZZ_VOICE_REF_AUDIO_ID)."
      };
    }
    if (sim !== null && sim < threshold) {
      return {
        eligible: false,
        tier: "blocked",
        identityMode: "reference-cloning",
        verifiedSimilarity: sim,
        reasonAr: `\u0646\u0633\u0628\u0629 \u062A\u0634\u0627\u0628\u0647 \u0627\u0644\u0647\u0648\u064A\u0629 \u0627\u0644\u0635\u0648\u062A\u064A\u0629 (${Math.round(sim * 100)}%) \u0623\u0642\u0644 \u0645\u0646 \u0627\u0644\u062D\u062F \u0627\u0644\u0645\u0637\u0644\u0648\u0628 (${Math.round(threshold * 100)}%).`,
        reasonEn: `Measured speaker similarity (${Math.round(sim * 100)}%) is below threshold (${Math.round(threshold * 100)}%).`
      };
    }
    return {
      eligible: true,
      tier: "reference-cloned",
      identityMode: "reference-cloning",
      verifiedSimilarity: sim,
      reasonAr: sim !== null ? `\u0635\u0648\u062A \u0645\u0633\u062A\u0646\u0633\u062E \u0645\u0646 \u0646\u0641\u0633 \u0627\u0644\u0645\u0631\u062C\u0639 \u0628\u062A\u0634\u0627\u0628\u0647 \u0645\u0642\u0627\u0633 ${Math.round(sim * 100)}%.` : "\u0635\u0648\u062A \u0645\u0633\u062A\u0646\u0633\u062E \u0645\u0646 \u0646\u0641\u0633 \u0627\u0644\u0645\u0631\u062C\u0639 \u0627\u0644\u0645\u0635\u0631\u0651\u062D \u0628\u0647 (\u0627\u0644\u062A\u0634\u0627\u0628\u0647 \u0627\u0644\u0635\u0648\u062A\u064A \u0627\u0644\u0641\u0639\u0644\u064A \u0644\u0645 \u064A\u064F\u0642\u0633 \u0628\u0639\u062F).",
      reasonEn: sim !== null ? `Zero-shot cloned from the authorized reference (${Math.round(sim * 100)}% measured similarity).` : "Zero-shot cloned from the authorized reference (acoustic similarity not yet measured)."
    };
  }
  if (input.provider === "elevenlabs") {
    if (input.elevenlabsVoiceIdConfigured) {
      if (sim !== null && sim < threshold) {
        return {
          eligible: false,
          tier: "blocked",
          identityMode: "reference-cloning",
          verifiedSimilarity: sim,
          reasonAr: `\u0635\u0648\u062A ElevenLabs \u0627\u0644\u0645\u0642\u0627\u0633 (${Math.round(sim * 100)}%) \u0623\u0642\u0644 \u0645\u0646 \u062D\u062F \u062A\u0648\u062D\u064A\u062F \u0627\u0644\u0647\u0648\u064A\u0629.`,
          reasonEn: `Measured ElevenLabs voice similarity (${Math.round(sim * 100)}%) is below threshold.`
        };
      }
      return {
        eligible: true,
        tier: "reference-cloned",
        identityMode: "reference-cloning",
        verifiedSimilarity: sim,
        reasonAr: "\u064A\u0633\u062A\u062E\u062F\u0645 \u0645\u0639\u0631\u0641 \u0635\u0648\u062A \u0645\u062E\u0635\u0635 \u0648\u0645\u0635\u0631\u0651\u062D \u0628\u0647 (ELEVENLABS_VOICE_ID) \u2014 \u064A\u062A\u0637\u0644\u0628 \u0627\u0644\u062A\u062D\u0642\u0642 \u0627\u0644\u0633\u0645\u0639\u064A \u0648\u0645\u0631\u0627\u062C\u0639\u0629 \u062E\u0637\u0629 \u0627\u0644\u0627\u0633\u062A\u062E\u062F\u0627\u0645 \u0627\u0644\u062A\u062C\u0627\u0631\u064A.",
        reasonEn: "Uses an explicitly authorized custom ELEVENLABS_VOICE_ID \u2014 verify similarity by ear and plan commercial rights."
      };
    }
    return {
      eligible: false,
      tier: "blocked",
      identityMode: "reference-cloning",
      verifiedSimilarity: sim,
      reasonAr: "\u0644\u0645 \u064A\u064F\u062D\u062F\u062F \u0645\u0639\u0631\u0641 \u0635\u0648\u062A \u0645\u062E\u0635\u0635 \u0644\u0640 ElevenLabs.",
      reasonEn: "No custom ELEVENLABS_VOICE_ID is configured."
    };
  }
  if (!input.strictVoiceIdentity) {
    return {
      eligible: true,
      tier: "explicit-override",
      identityMode: "fixed-different-speaker",
      verifiedSimilarity: sim,
      reasonAr: "\u0648\u0636\u0639 \u0642\u0641\u0644 \u0627\u0644\u0647\u0648\u064A\u0629 \u0627\u0644\u0635\u0627\u0631\u0645 \u0645\u064F\u0639\u0637\u0651\u0644 \u064A\u062F\u0648\u064A\u0627\u064B (TTS_STRICT_VOICE_IDENTITY=false) \u2014 \u0645\u0633\u0645\u0648\u062D \u0628\u0635\u0648\u062A \u0645\u062E\u062A\u0644\u0641 \u0645\u0624\u0642\u062A\u0627\u064B.",
      reasonEn: "Strict identity lock is explicitly disabled (TTS_STRICT_VOICE_IDENTITY=false) \u2014 different speaker allowed temporarily."
    };
  }
  if (input.isSingleExplicitPrimary) {
    return {
      eligible: true,
      tier: "explicit-override",
      identityMode: "fixed-different-speaker",
      verifiedSimilarity: sim,
      reasonAr: "\u062A\u0645 \u0627\u062E\u062A\u064A\u0627\u0631 \u0647\u0630\u0627 \u0627\u0644\u0645\u0632\u0648\u062F \u064A\u062F\u0648\u064A\u0627\u064B \u0643\u0645\u0632\u0648\u062F \u0623\u0633\u0627\u0633\u064A \u0648\u062D\u064A\u062F (\u0635\u0648\u062A \u0645\u062E\u062A\u0644\u0641 \u0639\u0646 \u0627\u0644\u0647\u0648\u064A\u0629 \u0627\u0644\u0627\u0641\u062A\u0631\u0627\u0636\u064A\u0629).",
      reasonEn: "Explicitly selected as the sole primary provider (different speaker from default identity)."
    };
  }
  return {
    eligible: false,
    tier: "blocked",
    identityMode: "fixed-different-speaker",
    verifiedSimilarity: sim,
    reasonAr: "\u062A\u0645 \u0627\u0644\u062D\u062C\u0628 \u062A\u0644\u0642\u0627\u0626\u064A\u0627\u064B: \u0647\u0630\u0627 \u0627\u0644\u0645\u0632\u0648\u062F \u064A\u0633\u062A\u062E\u062F\u0645 \u0635\u0648\u062A\u0627\u064B \u0627\u0641\u062A\u0631\u0627\u0636\u064A\u0627\u064B \u0645\u062E\u062A\u0644\u0641\u0627\u064B \u0648\u0644\u0627 \u064A\u062F\u0639\u0645 \u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0647\u0648\u064A\u0629 \u0647\u064A\u0645\u0627\u0632.",
    reasonEn: "Blocked from automatic fallback: uses a fixed different speaker and does not preserve HIMAZZ voice identity."
  };
}

// server/providers/tts/clonedEndpoint.ts
function createClonedEndpointTtsAdapter(options) {
  const fetchFn = options.fetchFn ?? fetch;
  const endpointUrl = (options.endpointUrl || "").trim();
  const apiKey = (options.apiKey || "").trim();
  const modelName = (options.modelName || "custom-cloned-tts").trim();
  const referenceAudioId = (options.referenceAudioId || "").trim();
  const identity = options.voiceIdentity ?? DEFAULT_VOICE_IDENTITY_PROFILE;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 25e3;
  return {
    id: "cloned",
    model: modelName,
    isConfigured: () => Boolean(isSafeEndpointUrl(endpointUrl) && referenceAudioId),
    async synthesize(req) {
      if (!isSafeEndpointUrl(endpointUrl)) {
        throw new ProviderError(
          "\u0631\u0627\u0628\u0637 \u062E\u0627\u062F\u0645 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0648\u062A\u064A \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0623\u0648 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D (HIMAZZ_CLONED_TTS_URL).",
          {
            status: 503,
            code: "MISSING_CLONED_ENDPOINT",
            provider: "Cloned TTS Bridge",
            retryable: false
          }
        );
      }
      if (!referenceAudioId) {
        throw new ProviderError(
          "\u0645\u0639\u0631\u0641 \u0627\u0644\u0635\u0648\u062A \u0627\u0644\u0645\u0631\u062C\u0639\u064A \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 (HIMAZZ_VOICE_REF_AUDIO_ID) \u0644\u0645\u0646\u0639 \u0627\u0644\u062A\u062D\u0648\u0644 \u0625\u0644\u0649 \u0635\u0648\u062A \u0645\u062E\u062A\u0644\u0641.",
          {
            status: 503,
            code: "MISSING_REFERENCE_VOICE",
            provider: "Cloned TTS Bridge",
            retryable: false
          }
        );
      }
      const cleanText = req.text.trim();
      if (!cleanText) {
        throw new ProviderError("\u0627\u0644\u0646\u0635 \u0627\u0644\u0645\u0637\u0644\u0648\u0628 \u0646\u0637\u0642\u0647 \u0641\u0627\u0631\u063A.", {
          status: 400,
          code: "EMPTY_TEXT",
          provider: "Cloned TTS Bridge",
          retryable: false
        });
      }
      const controller = new AbortController();
      let timedOut = false;
      const onExternalAbort = () => controller.abort(req.signal?.reason);
      if (req.signal) {
        if (req.signal.aborted) controller.abort(req.signal.reason);
        else req.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, req.timeoutMs ?? defaultTimeoutMs);
      const headers = {
        "Content-Type": "application/json",
        Accept: "audio/wav, audio/mpeg, application/json"
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      try {
        const res = await fetchFn(endpointUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            text: cleanText,
            model: modelName,
            language: req.language,
            accent: identity.accent,
            style: identity.style,
            speaking_rate: identity.speakingRate,
            voice_identity_id: identity.id,
            reference_audio_id: referenceAudioId
          }),
          signal: controller.signal
        });
        if (!res.ok) {
          const bodyText = await res.text().catch(() => "");
          throw mapHttpProviderStatus(
            "Cloned TTS Bridge",
            res.status,
            redactSecrets(bodyText, [apiKey]),
            parseRetryAfterSec(res.headers.get("retry-after"))
          );
        }
        const contentType = (res.headers.get("content-type") || "").toLowerCase();
        if (contentType.includes("application/json")) {
          const json = await res.json();
          const b64 = (json.audioBase64 || json.audio_base64 || "").trim();
          if (!b64) {
            throw new ProviderError("\u062E\u0627\u062F\u0645 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0648\u062A\u064A \u0623\u0639\u0627\u062F \u0627\u0633\u062A\u062C\u0627\u0628\u0629 \u0641\u0627\u0631\u063A\u0629.", {
              status: 502,
              code: "EMPTY_AUDIO",
              provider: "Cloned TTS Bridge",
              retryable: true
            });
          }
          const mimeType2 = (json.mimeType || json.mime_type || "audio/wav").trim();
          const buf = Buffer.from(b64, "base64");
          return {
            audioBase64: b64,
            mimeType: mimeType2,
            sampleRate: json.sampleRate ?? json.sample_rate ?? 24e3,
            provider: "cloned",
            model: modelName,
            voice: referenceAudioId,
            bytes: buf.byteLength
          };
        }
        const audioBuf = Buffer.from(await res.arrayBuffer());
        if (audioBuf.byteLength === 0) {
          throw new ProviderError("\u062E\u0627\u062F\u0645 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0648\u062A\u064A \u0623\u0639\u0627\u062F \u0628\u064A\u0627\u0646\u0627\u062A \u0635\u0648\u062A\u064A\u0629 \u0641\u0627\u0631\u063A\u0629.", {
            status: 502,
            code: "EMPTY_AUDIO",
            provider: "Cloned TTS Bridge",
            retryable: true
          });
        }
        const mimeType = contentType.includes("mpeg") ? "audio/mpeg" : contentType.includes("ogg") ? "audio/ogg" : "audio/wav";
        return {
          audioBase64: audioBuf.toString("base64"),
          mimeType,
          sampleRate: 24e3,
          provider: "cloned",
          model: modelName,
          voice: referenceAudioId,
          bytes: audioBuf.byteLength
        };
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        if (timedOut) {
          throw new ProviderError("\u0627\u0646\u062A\u0647\u062A \u0645\u0647\u0644\u0629 \u0627\u0644\u0631\u062F \u0645\u0646 \u062E\u0627\u062F\u0645 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0648\u062A\u064A.", {
            status: 504,
            code: "PROVIDER_TIMEOUT",
            provider: "Cloned TTS Bridge",
            retryable: true
          });
        }
        if (err instanceof Error && err.name === "AbortError") throw err;
        throw new ProviderError(
          `\u062A\u0639\u0630\u0631 \u0627\u0644\u0627\u062A\u0635\u0627\u0644 \u0628\u062E\u0627\u062F\u0645 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0648\u062A\u064A: ${redactSecrets(
            err instanceof Error ? err.message : String(err),
            [apiKey]
          )}`,
          {
            status: 502,
            code: "PROVIDER_NETWORK_ERROR",
            provider: "Cloned TTS Bridge",
            retryable: true
          }
        );
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onExternalAbort);
      }
    }
  };
}

// server/providers/tts/elevenlabs.ts
var ELEVENLABS_VOICE_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
function isValidElevenLabsVoiceId(id) {
  const trimmed = (id || "").trim();
  return Boolean(trimmed && ELEVENLABS_VOICE_ID_RE.test(trimmed));
}
function createElevenLabsTtsAdapter(options) {
  const fetchFn = options.fetchFn ?? fetch;
  const modelId = (options.modelId || DEFAULT_ELEVENLABS_MODEL_ID).trim();
  const defaultVoiceId = options.voiceId.trim();
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 15e3;
  return {
    id: "elevenlabs",
    model: modelId,
    isConfigured: () => Boolean(options.apiKey.trim() && isValidElevenLabsVoiceId(defaultVoiceId)),
    async synthesize(req) {
      const apiKey = options.apiKey.trim();
      const effectiveVoiceId = isValidElevenLabsVoiceId(req.voiceId) ? req.voiceId.trim() : defaultVoiceId;
      if (!apiKey || !isValidElevenLabsVoiceId(effectiveVoiceId)) {
        throw new ProviderError("\u0625\u0639\u062F\u0627\u062F\u0627\u062A ElevenLabs \u063A\u064A\u0631 \u0645\u0643\u062A\u0645\u0644\u0629 (\u0627\u0644\u0645\u0641\u062A\u0627\u062D \u0623\u0648 \u0645\u0639\u0631\u0641 \u0627\u0644\u0635\u0648\u062A Voice ID).", {
          status: 503,
          code: "MISSING_API_KEY",
          provider: "ElevenLabs",
          retryable: false
        });
      }
      const cleanText = req.text.trim();
      if (!cleanText) {
        throw new ProviderError("\u0627\u0644\u0646\u0635 \u0627\u0644\u0645\u0637\u0644\u0648\u0628 \u0646\u0637\u0642\u0647 \u0641\u0627\u0631\u063A.", {
          status: 400,
          code: "EMPTY_TEXT",
          provider: "ElevenLabs",
          retryable: false
        });
      }
      const endpoint = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(
        effectiveVoiceId
      )}/stream?output_format=mp3_44100_128`;
      const controller = new AbortController();
      let timedOut = false;
      const onExternalAbort = () => controller.abort(req.signal?.reason);
      if (req.signal) {
        if (req.signal.aborted) controller.abort(req.signal.reason);
        else req.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, req.timeoutMs ?? defaultTimeoutMs);
      const startedAt = performance.now();
      const languageCode = req.language === "ar-EG" ? "ar" : "en";
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            "xi-api-key": apiKey,
            "Content-Type": "application/json",
            Accept: "audio/mpeg"
          },
          body: JSON.stringify({
            text: cleanText,
            model_id: modelId,
            language_code: languageCode,
            voice_settings: {
              // Balanced stability & speaker boost keeps Egyptian Arabic voice consistent across turns
              stability: 0.55,
              similarity_boost: 0.8,
              style: 0.25,
              use_speaker_boost: true
            }
          }),
          signal: controller.signal
        });
        const headersMs = Math.round(performance.now() - startedAt);
        if (!res.ok) {
          const bodyText = await res.text().catch(() => "");
          throw mapHttpProviderStatus(
            "ElevenLabs",
            res.status,
            redactSecrets(bodyText, [apiKey]),
            parseRetryAfterSec(res.headers.get("retry-after"))
          );
        }
        const chunks = [];
        let totalBytes = 0;
        let firstAudioMs = null;
        if (res.body && typeof res.body.getReader === "function") {
          const reader = res.body.getReader();
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              const buf = Buffer.from(value);
              if (firstAudioMs === null) {
                firstAudioMs = Math.round(performance.now() - startedAt);
              }
              chunks.push(buf);
              totalBytes += buf.byteLength;
              req.onChunk?.(buf, {
                mimeType: "audio/mpeg",
                headersMs,
                firstAudioMs,
                model: modelId,
                voice: effectiveVoiceId
              });
            }
          }
        } else {
          const audioBuf = Buffer.from(await res.arrayBuffer());
          if (audioBuf.byteLength > 0) {
            firstAudioMs = Math.round(performance.now() - startedAt);
            chunks.push(audioBuf);
            totalBytes = audioBuf.byteLength;
            req.onChunk?.(audioBuf, {
              mimeType: "audio/mpeg",
              headersMs,
              firstAudioMs,
              model: modelId,
              voice: effectiveVoiceId
            });
          }
        }
        const totalMs = Math.round(performance.now() - startedAt);
        if (totalBytes === 0) {
          throw new ProviderError("ElevenLabs \u0623\u0639\u0627\u062F \u0627\u0633\u062A\u062C\u0627\u0628\u0629 \u0635\u0648\u062A\u064A\u0629 \u0641\u0627\u0631\u063A\u0629.", {
            status: 502,
            code: "EMPTY_AUDIO",
            provider: "ElevenLabs",
            retryable: true
          });
        }
        const fullBuf = Buffer.concat(chunks);
        return {
          audioBase64: fullBuf.toString("base64"),
          mimeType: "audio/mpeg",
          provider: "elevenlabs",
          model: modelId,
          voice: effectiveVoiceId,
          bytes: fullBuf.byteLength,
          headersMs,
          firstAudioMs: firstAudioMs ?? totalMs,
          totalMs
        };
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        if (timedOut) {
          throw new ProviderError("\u0627\u0646\u062A\u0647\u062A \u0645\u0647\u0644\u0629 \u0627\u0644\u0631\u062F \u0645\u0646 ElevenLabs.", {
            status: 504,
            code: "PROVIDER_TIMEOUT",
            provider: "ElevenLabs",
            retryable: true
          });
        }
        if (err instanceof Error && err.name === "AbortError") throw err;
        throw new ProviderError(
          `\u062A\u0639\u0630\u0631 \u0627\u0644\u0627\u062A\u0635\u0627\u0644 \u0628\u0640 ElevenLabs: ${redactSecrets(
            err instanceof Error ? err.message : String(err),
            [apiKey]
          )}`,
          {
            status: 502,
            code: "PROVIDER_NETWORK_ERROR",
            provider: "ElevenLabs",
            retryable: true
          }
        );
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onExternalAbort);
      }
    }
  };
}

// server/providers/tts/registry.ts
var USER_HARDWARE_TARGET = "Intel i5-4570 (4C/4T Haswell) \xB7 8 GB RAM \xB7 Intel HD 4600 (no GPU) \xB7 Windows 10";
var TTS_MODEL_REGISTRY = [
  {
    id: "gemini-3.8-flash-lite-tts",
    displayName: "Gemini 3.8 Flash Lite TTS",
    provider: "Google Gemini API",
    runtimeProviderId: "gemini",
    repoOrEndpoint: "generativelanguage.googleapis.com (Interactions API)",
    arabicSupport: "native",
    egyptianDialectSupport: "good",
    referenceVoiceSupport: false,
    identityMode: "exact-prebuilt-match",
    streamingSupport: true,
    license: "Gemini API Terms (Google)",
    commercialStatus: "paid-api",
    commercialAllowed: true,
    hardwareTier: "cloud-only",
    modelSizeGb: null,
    minRamGb: null,
    cpuFeasibilityNote: "\u0633\u062D\u0627\u0628\u064A \u0628\u0627\u0644\u0643\u0627\u0645\u0644 \u2014 \u064A\u0639\u0645\u0644 \u0628\u0633\u0644\u0627\u0633\u0629 \u0639\u0644\u0649 i5-4570 / 8 GB RAM.",
    pricingTier: "free-dev-quota",
    configVars: ["GEMINI_API_KEY"],
    integrationStatus: "live-verified",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: true,
    notesAr: "\u0627\u0644\u0645\u0648\u062F\u064A\u0644 \u0627\u0644\u0623\u0633\u0627\u0633\u064A \u0627\u0644\u062D\u0627\u0644\u064A \u0628\u0635\u0648\u062A Puck. \u0645\u0648\u062D\u0651\u062F \u0627\u0644\u0647\u0648\u064A\u0629 \u0645\u0639 Gemini Flash TTS. \u0627\u0644\u062D\u0635\u0629 \u0627\u0644\u064A\u0648\u0645\u064A\u0629 \u0627\u0644\u0645\u062C\u0627\u0646\u064A\u0629 \u0645\u0633\u062A\u0646\u0641\u062F\u0629 \u0645\u0624\u0642\u062A\u0627\u064B \u0641\u064A \u0627\u0644\u0628\u064A\u0626\u0629 \u0627\u0644\u062D\u064A\u0629.",
    notesEn: "Current primary model using Puck. Shares exact voice identity with Gemini Flash TTS. Free dev daily quota currently exhausted in live env."
  },
  {
    id: "gemini-3.8-flash-tts",
    displayName: "Gemini 3.8 Flash TTS",
    provider: "Google Gemini API",
    runtimeProviderId: "gemini",
    repoOrEndpoint: "generativelanguage.googleapis.com (Interactions API)",
    arabicSupport: "native",
    egyptianDialectSupport: "good",
    referenceVoiceSupport: false,
    identityMode: "exact-prebuilt-match",
    streamingSupport: true,
    license: "Gemini API Terms (Google)",
    commercialStatus: "paid-api",
    commercialAllowed: true,
    hardwareTier: "cloud-only",
    modelSizeGb: null,
    minRamGb: null,
    cpuFeasibilityNote: "\u0633\u062D\u0627\u0628\u064A \u0628\u0627\u0644\u0643\u0627\u0645\u0644 \u2014 \u064A\u0639\u0645\u0644 \u0628\u0633\u0644\u0627\u0633\u0629 \u0639\u0644\u0649 i5-4570 / 8 GB RAM.",
    pricingTier: "free-dev-quota",
    configVars: ["GEMINI_API_KEY"],
    integrationStatus: "live-verified",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: true,
    notesAr: "\u0627\u0644\u0628\u062F\u064A\u0644 \u0627\u0644\u0623\u0648\u0644 \u0627\u0644\u0645\u062A\u0648\u0627\u0641\u0642 \u0628\u0646\u0641\u0633 \u0627\u0644\u0635\u0648\u062A \u0627\u0644\u0645\u0635\u0631\u0651\u062D \u0628\u0647 (Puck) \u0648\u0646\u0641\u0633 \u0648\u0635\u0641 \u0627\u0644\u0644\u0647\u062C\u0629 \u0627\u0644\u0625\u0633\u0643\u0646\u062F\u0631\u0627\u0646\u064A\u0629.",
    notesEn: "First compatible backup sharing the exact authorized voice (Puck) and Alexandrian style prompt."
  },
  {
    id: "voicetut-tts-gguf",
    displayName: "VoiceTut-TTS-GGUF (Q8_0)",
    provider: "mohammedaly22 / Hugging Face",
    runtimeProviderId: "cloned",
    repoOrEndpoint: "mohammedaly22/VoiceTut-TTS-GGUF",
    arabicSupport: "native",
    egyptianDialectSupport: "native-arz",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "Apache-2.0 (verify upstream OmniVoice/codec terms)",
    commercialStatus: "permissive",
    commercialAllowed: true,
    hardwareTier: "cpu-marginal",
    modelSizeGb: 1.35,
    minRamGb: 2.5,
    cpuFeasibilityNote: "\u064A\u0639\u0645\u0644 \u062F\u0627\u062E\u0644 8 GB RAM (~1.5\u20132 GB \u0639\u0628\u0631 audio.cpp Q8_0)\u060C \u0644\u0643\u0646 \u0628\u0637\u064A\u0621 \u0639\u0644\u0649 i5-4570 \u0628\u062F\u0648\u0646 GPU (\u062A\u062D\u062A\u0627\u062C \u0642\u064A\u0627\u0633 RTF \u0641\u0639\u0644\u064A \u0642\u0628\u0644 \u0627\u0644\u0645\u062D\u0627\u062F\u062B\u0629 \u0627\u0644\u062D\u064A\u0629).",
    pricingTier: "open-source-local",
    configVars: ["HIMAZZ_CLONED_TTS_URL", "HIMAZZ_VOICE_REF_AUDIO_ID"],
    integrationStatus: "self-host-bridge-ready",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u062F\u0631\u0628 \u0639\u0644\u0649 ~380 \u0633\u0627\u0639\u0629 \u0628\u0648\u062F\u0643\u0627\u0633\u062A \u0645\u0635\u0631\u064A \u0645\u0639 \u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0635\u0641\u0631\u064A \u0648\u062F\u0639\u0645 \u062E\u0644\u0637 \u0627\u0644\u0639\u0631\u0628\u064A/\u0627\u0644\u0625\u0646\u062C\u0644\u064A\u0632\u064A. \u0623\u0648\u0644 \u0645\u0631\u0634\u062D \u0645\u0641\u062A\u0648\u062D \u0627\u0644\u0645\u0635\u062F\u0631 \u0644\u0644\u0627\u0633\u062A\u0636\u0627\u0641\u0629 \u0627\u0644\u0630\u0627\u062A\u064A\u0629.",
    notesEn: "Trained on ~380h Egyptian podcast speech with zero-shot cloning and AR/EN code-switching. Top open-source self-host candidate."
  },
  {
    id: "voicetut-tts",
    displayName: "VoiceTut-TTS (Full)",
    provider: "mohammedaly22 / Hugging Face",
    runtimeProviderId: "cloned",
    repoOrEndpoint: "mohammedaly22/VoiceTut-TTS",
    arabicSupport: "native",
    egyptianDialectSupport: "native-arz",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "Apache-2.0 (verify upstream OmniVoice/codec terms)",
    commercialStatus: "permissive",
    commercialAllowed: true,
    hardwareTier: "gpu-required",
    modelSizeGb: 1.64,
    minRamGb: 4.5,
    cpuFeasibilityNote: "\u062B\u0642\u064A\u0644 \u0644\u0644\u0645\u062D\u0627\u062F\u062B\u0629 \u0627\u0644\u0641\u0648\u0631\u064A\u0629 \u0639\u0644\u0649 i5-4570 \u0628\u062F\u0648\u0646 GPU\u061B \u0645\u0646\u0627\u0633\u0628 \u0644\u062E\u0627\u062F\u0645 GPU \u062E\u0627\u0631\u062C\u064A \u0639\u0628\u0631 \u0627\u0644\u062C\u0633\u0631 \u0627\u0644\u0627\u062E\u062A\u064A\u0627\u0631\u064A.",
    pricingTier: "open-source-local",
    configVars: ["HIMAZZ_CLONED_TTS_URL", "HIMAZZ_VOICE_REF_AUDIO_ID"],
    integrationStatus: "self-host-bridge-ready",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0627\u0644\u0646\u0633\u062E\u0629 \u0627\u0644\u0643\u0627\u0645\u0644\u0629 \u0645\u0646 VoiceTut-TTS \u2014 \u062C\u0648\u062F\u0629 \u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0639\u0627\u0644\u064A\u0629 \u0639\u0646\u062F \u0627\u0633\u062A\u0636\u0627\u0641\u062A\u0647\u0627 \u0639\u0644\u0649 GPU.",
    notesEn: "Full VoiceTut-TTS checkpoint \u2014 strong candidate when hosted on an external GPU via HIMAZZ_CLONED_TTS_URL."
  },
  {
    id: "silma-tts",
    displayName: "SILMA-TTS (150M F5-TTS)",
    provider: "silma-ai / Hugging Face",
    runtimeProviderId: "cloned",
    repoOrEndpoint: "silma-ai/silma-tts",
    arabicSupport: "native",
    egyptianDialectSupport: "partial-msa",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "Apache-2.0",
    commercialStatus: "permissive",
    commercialAllowed: true,
    hardwareTier: "cpu-light-ok",
    modelSizeGb: 0.6,
    minRamGb: 2,
    cpuFeasibilityNote: "\u0623\u062E\u0641 \u0645\u0631\u0634\u062D \u0645\u062D\u0644\u064A \u064A\u062F\u0639\u0645 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0641\u0631\u064A \u0639\u0644\u0649 i5-4570 / 8 GB RAM (~1.5\u20132.5 GB)\u060C \u0644\u0643\u0646\u0647 \u064A\u062D\u062A\u0627\u062C \u0627\u062E\u062A\u0628\u0627\u0631 \u0627\u0644\u0644\u0647\u062C\u0629 \u0627\u0644\u0645\u0635\u0631\u064A\u0629 \u0648\u0633\u0631\u0639\u0629 CPU.",
    pricingTier: "open-source-local",
    configVars: ["HIMAZZ_CLONED_TTS_URL", "HIMAZZ_VOICE_REF_AUDIO_ID"],
    integrationStatus: "self-host-bridge-ready",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0646\u0645\u0648\u0630\u062C 150M \u062E\u0641\u064A\u0641 \u0648\u062B\u0646\u0627\u0626\u064A \u0627\u0644\u0644\u063A\u0629 (\u0639\u0631\u0628\u064A/\u0625\u0646\u062C\u0644\u064A\u0632\u064A) \u0628\u062A\u0631\u062E\u064A\u0635 Apache-2.0. \u064A\u062D\u062A\u0627\u062C \u0627\u0644\u062A\u062D\u0642\u0642 \u0645\u0646 \u062F\u0642\u0629 \u0627\u0644\u0646\u0637\u0642 \u0627\u0644\u0645\u0635\u0631\u064A \u0645\u0642\u0627\u0628\u0644 \u0627\u0644\u0641\u0635\u062D\u0649.",
    notesEn: "Compact 150M bilingual AR/EN F5-TTS model under Apache-2.0. Needs Egyptian dialect accuracy check vs MSA."
  },
  {
    id: "namaa-egyptian-tts",
    displayName: "NAMAA-Egyptian-TTS (0.5B)",
    provider: "NAMAA-Space / Hugging Face",
    runtimeProviderId: "cloned",
    repoOrEndpoint: "NAMAA-Space/NAMAA-Egyptian-TTS",
    arabicSupport: "native",
    egyptianDialectSupport: "native-arz",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "MIT",
    commercialStatus: "permissive",
    commercialAllowed: true,
    hardwareTier: "cpu-marginal",
    modelSizeGb: 0.5,
    minRamGb: 2.5,
    cpuFeasibilityNote: "\u064A\u0633\u062A\u0642\u0631 \u0641\u064A 8 GB RAM (~2\u20133 GB)\u060C \u0644\u0643\u0646 \u0627\u0633\u062A\u062F\u0644\u0627\u0644 Chatterbox 0.5B \u0639\u0644\u0649 i5-4570 \u0642\u062F \u064A\u0643\u0648\u0646 \u0623\u0628\u0637\u0623 \u0645\u0646 \u0627\u0644\u0632\u0645\u0646 \u0627\u0644\u062D\u0642\u064A\u0642\u064A.",
    pricingTier: "open-source-local",
    configVars: ["HIMAZZ_CLONED_TTS_URL", "HIMAZZ_VOICE_REF_AUDIO_ID"],
    integrationStatus: "self-host-bridge-ready",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0628\u0646\u064A \u0639\u0644\u0649 Chatterbox Multilingual \u0648\u0645\u0636\u0628\u0648\u0637 \u0639\u0644\u0649 \u0627\u0644\u0639\u0627\u0645\u064A\u0629 \u0627\u0644\u0645\u0635\u0631\u064A\u0629 \u0628\u062A\u0631\u062E\u064A\u0635 MIT.",
    notesEn: "Fine-tuned Chatterbox Multilingual (0.5B) for Egyptian Arabic under MIT license."
  },
  {
    id: "habibi-tts-egy",
    displayName: "Habibi-TTS (EGY Subset)",
    provider: "SWivid / Hugging Face",
    runtimeProviderId: "cloned",
    repoOrEndpoint: "SWivid/Habibi-TTS (EGY)",
    arabicSupport: "native",
    egyptianDialectSupport: "native-arz",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "Apache-2.0 (EGY/LEV/IRQ/MAR/MSA subsets only)",
    commercialStatus: "permissive",
    commercialAllowed: true,
    hardwareTier: "cpu-marginal",
    modelSizeGb: 1.7,
    minRamGb: 3.5,
    cpuFeasibilityNote: "\u0646\u0633\u062E\u0629 INT8 \u062A\u062D\u062A\u0627\u062C ~3\u20136 GB RAM \u0648\u0628\u0637\u064A\u0626\u0629 \u0644\u0644\u0645\u062D\u0627\u062F\u062B\u0629 \u0627\u0644\u0645\u0628\u0627\u0634\u0631\u0629 \u0639\u0644\u0649 i5-4570 \u0628\u062F\u0648\u0646 GPU\u061B \u0623\u0641\u0636\u0644 \u0639\u0644\u0649 GPU \u0645\u0633\u062A\u0636\u0627\u0641.",
    pricingTier: "open-source-local",
    configVars: ["HIMAZZ_CLONED_TTS_URL", "HIMAZZ_VOICE_REF_AUDIO_ID"],
    integrationStatus: "self-host-bridge-ready",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u064A\u062F\u0639\u0645 \u0627\u0644\u0644\u0647\u062C\u0629 \u0627\u0644\u0645\u0635\u0631\u064A\u0629 \u0645\u0639 \u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0645\u0631\u062C\u0639\u064A \u0628\u062A\u0631\u062E\u064A\u0635 Apache-2.0 (\u0627\u0646\u062A\u0628\u0647: \u0641\u0642\u0637 \u0623\u0648\u0632\u0627\u0646 EGY \u0648\u0628\u0627\u0642\u064A \u0627\u0644\u0644\u0647\u062C\u0627\u062A \u0627\u0644\u0645\u0635\u0631\u0651\u062D \u0628\u0647\u0627\u060C \u0648\u0644\u064A\u0633 SAU/UAE).",
    notesEn: "Egyptian dialect F5-TTS with reference cloning under Apache-2.0 (only EGY/LEV/IRQ/MAR/MSA subsets; SAU/UAE excluded)."
  },
  {
    id: "habibi-tts-sau-uae",
    displayName: "Habibi-TTS (SAU/UAE Subsets)",
    provider: "SWivid / Hugging Face",
    runtimeProviderId: null,
    repoOrEndpoint: "SWivid/Habibi-TTS (SAU/UAE)",
    arabicSupport: "native",
    egyptianDialectSupport: "none",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "CC-BY-NC-SA-4.0 (Non-Commercial)",
    commercialStatus: "non-commercial",
    commercialAllowed: false,
    hardwareTier: "gpu-required",
    modelSizeGb: 2,
    minRamGb: 4,
    cpuFeasibilityNote: "\u0645\u0633\u062A\u0628\u0639\u062F \u0628\u0633\u0628\u0628 \u0627\u0644\u062A\u0631\u062E\u064A\u0635 \u0648\u0639\u062F\u0645 \u0645\u0637\u0627\u0628\u0642\u0629 \u0627\u0644\u0644\u0647\u062C\u0629 \u0627\u0644\u0645\u0635\u0631\u064A\u0629.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "excluded-license",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0633\u062A\u0628\u0639\u062F: \u062A\u0631\u062E\u064A\u0635 \u063A\u064A\u0631 \u062A\u062C\u0627\u0631\u064A CC-BY-NC-SA-4.0 \u0648\u0644\u0647\u062C\u0629 \u063A\u064A\u0631 \u0645\u0635\u0631\u064A\u0629.",
    notesEn: "Excluded: non-commercial CC-BY-NC-SA-4.0 license and non-Egyptian dialect."
  },
  {
    id: "qwen3-tts-0.6b",
    displayName: "Qwen3-TTS 0.6B",
    provider: "Qwen / Hugging Face",
    runtimeProviderId: "cloned",
    repoOrEndpoint: "Qwen/Qwen3-TTS (0.6B)",
    arabicSupport: "multilingual",
    egyptianDialectSupport: "partial-msa",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: true,
    license: "Apache-2.0",
    commercialStatus: "permissive",
    commercialAllowed: true,
    hardwareTier: "gpu-required",
    modelSizeGb: 1.4,
    minRamGb: 4,
    cpuFeasibilityNote: "\u064A\u062D\u062A\u0627\u062C GPU \u0644\u062A\u0634\u063A\u064A\u0644 \u0627\u0644\u0628\u062B \u0627\u0644\u0644\u062D\u0638\u064A\u061B \u063A\u064A\u0631 \u0645\u0646\u0627\u0633\u0628 \u0645\u062D\u0644\u064A\u0627\u064B \u0639\u0644\u0649 i5-4570 / HD 4600.",
    pricingTier: "open-source-local",
    configVars: ["HIMAZZ_CLONED_TTS_URL", "HIMAZZ_VOICE_REF_AUDIO_ID"],
    integrationStatus: "evaluated-only",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u064A\u062F\u0639\u0645 \u0627\u0644\u0639\u0631\u0628\u064A\u0629 \u0648\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0648\u062A \u062E\u0644\u0627\u0644 ~3 \u062B\u0648\u0627\u0646\u064D \u0628\u062A\u0631\u062E\u064A\u0635 Apache-2.0 \u0639\u0646\u062F \u0627\u0644\u0627\u0633\u062A\u0636\u0627\u0641\u0629 \u0639\u0644\u0649 GPU.",
    notesEn: "Apache-2.0 multilingual TTS with ~3s zero-shot voice cloning; best on hosted GPU."
  },
  {
    id: "qwen3-tts-1.7b",
    displayName: "Qwen3-TTS 1.7B",
    provider: "Qwen / Hugging Face",
    runtimeProviderId: "cloned",
    repoOrEndpoint: "Qwen/Qwen3-TTS (1.7B)",
    arabicSupport: "multilingual",
    egyptianDialectSupport: "partial-msa",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: true,
    license: "Apache-2.0",
    commercialStatus: "permissive",
    commercialAllowed: true,
    hardwareTier: "gpu-required",
    modelSizeGb: 3.8,
    minRamGb: 8,
    cpuFeasibilityNote: "\u063A\u064A\u0631 \u0642\u0627\u0628\u0644 \u0644\u0644\u062A\u0634\u063A\u064A\u0644 \u0645\u062D\u0644\u064A\u0627\u064B \u0639\u0644\u0649 8 GB RAM \u0628\u062F\u0648\u0646 GPU.",
    pricingTier: "open-source-local",
    configVars: ["HIMAZZ_CLONED_TTS_URL", "HIMAZZ_VOICE_REF_AUDIO_ID"],
    integrationStatus: "evaluated-only",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u062C\u0648\u062F\u0629 \u0623\u0639\u0644\u0649 \u0645\u0646 0.6B \u0644\u0643\u0646 \u064A\u062D\u062A\u0627\u062C VRAM \u0645\u062E\u0635\u0635.",
    notesEn: "Higher quality than 0.6B but requires dedicated GPU VRAM."
  },
  {
    id: "chatterbox-multilingual",
    displayName: "Chatterbox Multilingual (0.5B)",
    provider: "Resemble AI (Archived Upstream)",
    runtimeProviderId: "cloned",
    repoOrEndpoint: "ResembleAI/chatterbox",
    arabicSupport: "multilingual",
    egyptianDialectSupport: "partial-msa",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "MIT",
    commercialStatus: "permissive",
    commercialAllowed: true,
    hardwareTier: "cpu-marginal",
    modelSizeGb: 0.5,
    minRamGb: 2.5,
    cpuFeasibilityNote: "\u0646\u0645\u0648\u0630\u062C 0.5B (~2\u20133 GB RAM) \u2014 \u0627\u0644\u0623\u0641\u0636\u0644 \u0627\u0633\u062A\u062E\u062F\u0627\u0645 \u0627\u0644\u0646\u0633\u062E\u0629 \u0627\u0644\u0645\u0636\u0628\u0648\u0637\u0629 \u0645\u0635\u0631\u064A\u0627\u064B NAMAA-Egyptian-TTS.",
    pricingTier: "open-source-local",
    configVars: ["HIMAZZ_CLONED_TTS_URL", "HIMAZZ_VOICE_REF_AUDIO_ID"],
    integrationStatus: "evaluated-only",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0627\u0644\u0623\u0635\u0644 \u0648\u0631\u0627\u0621 NAMAA-Egyptian-TTS \u0628\u062A\u0631\u062E\u064A\u0635 MIT \u0645\u0639 \u062F\u0639\u0645 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0645\u0631\u062C\u0639\u064A.",
    notesEn: "MIT upstream base for NAMAA-Egyptian-TTS with reference voice cloning."
  },
  {
    id: "orpheus-tts",
    displayName: "Orpheus TTS",
    provider: "Canopy Labs",
    runtimeProviderId: null,
    repoOrEndpoint: "canopylabs/orpheus-tts",
    arabicSupport: "limited",
    egyptianDialectSupport: "none",
    referenceVoiceSupport: false,
    identityMode: "unsupported",
    streamingSupport: true,
    license: "Apache-2.0 (subject to upstream Llama AUP)",
    commercialStatus: "restricted",
    commercialAllowed: true,
    hardwareTier: "gpu-required",
    modelSizeGb: 6,
    minRamGb: 10,
    cpuFeasibilityNote: "\u064A\u062A\u062C\u0627\u0648\u0632 \u0630\u0627\u0643\u0631\u0629 8 GB RAM \u0648\u064A\u062D\u062A\u0627\u062C GPU.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "evaluated-only",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0628\u0646\u064A \u0639\u0644\u0649 Llama\u061B \u062B\u0642\u064A\u0644 \u0639\u0644\u0649 \u062C\u0647\u0627\u0632 \u0627\u0644\u0645\u0633\u062A\u062E\u062F\u0645 \u0648\u0644\u0627 \u064A\u0631\u0643\u0632 \u0639\u0644\u0649 \u0627\u0644\u0639\u0627\u0645\u064A\u0629 \u0627\u0644\u0645\u0635\u0631\u064A\u0629.",
    notesEn: "Llama-based TTS; exceeds 8 GB RAM and lacks Egyptian Arabic focus."
  },
  {
    id: "eleven_flash_v2_5",
    displayName: "ElevenLabs Flash v2.5 (Primary Streaming)",
    provider: "ElevenLabs API",
    runtimeProviderId: "elevenlabs",
    repoOrEndpoint: "api.elevenlabs.io/v1/text-to-speech/{voiceId}/stream",
    arabicSupport: "multilingual",
    egyptianDialectSupport: "good",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: true,
    license: "ElevenLabs Free Attribution / Paid Commercial Terms",
    commercialStatus: "paid-api",
    commercialAllowed: true,
    hardwareTier: "cloud-only",
    modelSizeGb: null,
    minRamGb: null,
    cpuFeasibilityNote: "\u0633\u062D\u0627\u0628\u064A \u0645\u0646\u062E\u0641\u0636 \u0627\u0644\u062A\u0623\u062E\u064A\u0631 (~100ms TTFA \u0645\u0639\u0644\u0646) \u2014 \u064A\u0639\u0645\u0644 \u0628\u0633\u0644\u0627\u0633\u0629 \u0639\u0644\u0649 i5-4570 / 8 GB RAM.",
    pricingTier: "free-tier-limited",
    configVars: ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"],
    integrationStatus: "adapter-ready-unconfigured",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0627\u0644\u0645\u0648\u062F\u064A\u0644 \u0627\u0644\u0623\u0633\u0627\u0633\u064A \u0627\u0644\u0645\u0639\u062A\u0645\u062F \u0639\u0646\u062F \u0636\u0628\u0637 ELEVENLABS_API_KEY. \u064A\u062F\u0639\u0645 \u0627\u0644\u0639\u0631\u0628\u064A\u0629 \u0648\u0627\u0644\u0628\u062B \u0627\u0644\u0644\u062D\u0638\u064A \u0648\u062A\u063A\u064A\u064A\u0631 Voice ID \u0645\u0646 \u0627\u0644\u0625\u0639\u062F\u0627\u062F\u0627\u062A. \u0627\u0644\u062E\u0637\u0629 \u0627\u0644\u0645\u062C\u0627\u0646\u064A\u0629 ~10,000 \u062D\u0631\u0641/\u0634\u0647\u0631 \u0628\u062F\u0648\u0646 \u062A\u0631\u062E\u064A\u0635 \u062A\u062C\u0627\u0631\u064A.",
    notesEn: "Primary low-latency streaming model when ELEVENLABS_API_KEY is configured. Supports Arabic, streaming, and Settings Voice ID override. Free tier ~10k chars/mo (non-commercial)."
  },
  {
    id: "elevenlabs-multilingual-v2",
    displayName: "ElevenLabs Multilingual v2 (Custom Voice ID)",
    provider: "ElevenLabs API",
    runtimeProviderId: "elevenlabs",
    repoOrEndpoint: "api.elevenlabs.io/v1/text-to-speech",
    arabicSupport: "multilingual",
    egyptianDialectSupport: "good",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: true,
    license: "ElevenLabs Commercial / Free Attribution Terms",
    commercialStatus: "paid-api",
    commercialAllowed: true,
    hardwareTier: "cloud-only",
    modelSizeGb: null,
    minRamGb: null,
    cpuFeasibilityNote: "\u0633\u062D\u0627\u0628\u064A \u0628\u0627\u0644\u0643\u0627\u0645\u0644 \u2014 \u064A\u0639\u0645\u0644 \u0639\u0644\u0649 i5-4570 / 8 GB RAM.",
    pricingTier: "paid-for-cloning",
    configVars: ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"],
    integrationStatus: "adapter-ready-unconfigured",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0627\u0644\u0645\u062D\u0648\u0651\u0644 \u062C\u0627\u0647\u0632 \u0641\u064A \u0627\u0644\u062E\u0627\u062F\u0645 \u0644\u0643\u0646\u0647 \u063A\u064A\u0631 \u0645\u064F\u0641\u0639\u0651\u0644. \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0641\u0648\u0631\u064A (IVC) \u0648\u0627\u0644\u0627\u0633\u062A\u062E\u062F\u0627\u0645 \u0627\u0644\u062A\u062C\u0627\u0631\u064A \u064A\u062A\u0637\u0644\u0628\u0627\u0646 \u062E\u0637\u0629 \u0645\u062F\u0641\u0648\u0639\u0629.",
    notesEn: "Server adapter ready but unconfigured. Instant Voice Cloning (IVC) and commercial rights require a paid plan."
  },
  {
    id: "azure-personal-voice",
    displayName: "Azure AI Speech \u2014 Personal Voice",
    provider: "Microsoft Azure",
    runtimeProviderId: null,
    repoOrEndpoint: "speech.microsoft.com (Gated Personal Voice)",
    arabicSupport: "native",
    egyptianDialectSupport: "good",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: true,
    license: "Azure Paid Tier + Gated Access Approval",
    commercialStatus: "paid-api",
    commercialAllowed: true,
    hardwareTier: "cloud-only",
    modelSizeGb: null,
    minRamGb: null,
    cpuFeasibilityNote: "\u0633\u062D\u0627\u0628\u064A \u0628\u0627\u0644\u0643\u0627\u0645\u0644.",
    pricingTier: "paid-for-cloning",
    configVars: ["AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION"],
    integrationStatus: "evaluated-only",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u064A\u062F\u0639\u0645 \u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0647\u0648\u064A\u0629 \u0627\u0644\u0635\u0648\u062A\u064A\u0629 \u0644\u0644\u0645\u0648\u0627\u0641\u0642\u0629 \u0627\u0644\u0645\u0633\u0628\u0642\u0629\u060C \u0644\u0643\u0646\u0647 \u062E\u062F\u0645\u0629 \u0645\u062F\u0641\u0648\u0639\u0629 \u0648\u0645\u0642\u064A\u0651\u062F\u0629 \u0628\u0645\u0648\u0627\u0641\u0642\u0629 Microsoft.",
    notesEn: "Supports personal voice identity matching, but requires paid Azure tier and gated approval."
  },
  {
    id: "azure-standard-egyptian",
    displayName: "Azure AI Speech \u2014 ar-EG-ShakirNeural (Standard)",
    provider: "Microsoft Azure",
    runtimeProviderId: "azure",
    repoOrEndpoint: "tts.speech.microsoft.com",
    arabicSupport: "native",
    egyptianDialectSupport: "native-arz",
    referenceVoiceSupport: false,
    identityMode: "fixed-different-speaker",
    streamingSupport: true,
    license: "Azure Terms (F0 free tier 500k chars/mo)",
    commercialStatus: "paid-api",
    commercialAllowed: true,
    hardwareTier: "cloud-only",
    modelSizeGb: null,
    minRamGb: null,
    cpuFeasibilityNote: "\u0633\u062D\u0627\u0628\u064A \u0628\u0627\u0644\u0643\u0627\u0645\u0644.",
    pricingTier: "free-tier-limited",
    configVars: ["AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION"],
    integrationStatus: "adapter-ready-unconfigured",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0635\u0648\u062A \u0645\u0635\u0631\u064A \u0637\u0628\u064A\u0639\u064A \u0645\u062C\u0627\u0646\u064A \u0628\u062D\u062F 500 \u0623\u0644\u0641 \u062D\u0631\u0641/\u0634\u0647\u0631\u060C \u0644\u0643\u0646\u0647 \u0645\u062D\u062C\u0648\u0628 \u0645\u0646 \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0627\u0644\u062A\u0644\u0642\u0627\u0626\u064A \u0639\u0646\u062F \u062A\u0641\u0639\u064A\u0644 \u0642\u0641\u0644 \u0627\u0644\u0647\u0648\u064A\u0629 \u0644\u0623\u0646\u0647 \u0635\u0648\u062A \u0645\u062E\u062A\u0644\u0641 \u0639\u0646 Puck.",
    notesEn: "Natural Egyptian voice (500k chars/mo free tier), but blocked from automatic fallback under strict identity lock because it is a different speaker."
  },
  {
    id: "openai-gpt-4o-mini-tts",
    displayName: "OpenAI gpt-4o-mini-tts",
    provider: "OpenAI API",
    runtimeProviderId: "openai",
    repoOrEndpoint: "api.openai.com/v1/audio/speech",
    arabicSupport: "multilingual",
    egyptianDialectSupport: "partial-msa",
    referenceVoiceSupport: false,
    identityMode: "fixed-different-speaker",
    streamingSupport: true,
    license: "OpenAI API Terms (Paid)",
    commercialStatus: "paid-api",
    commercialAllowed: true,
    hardwareTier: "cloud-only",
    modelSizeGb: null,
    minRamGb: null,
    cpuFeasibilityNote: "\u0633\u062D\u0627\u0628\u064A \u0628\u0627\u0644\u0643\u0627\u0645\u0644.",
    pricingTier: "paid-api",
    configVars: ["OPENAI_API_KEY"],
    integrationStatus: "adapter-ready-unconfigured",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0623\u0635\u0648\u0627\u062A \u062C\u0627\u0647\u0632\u0629 \u0641\u0642\u0637 \u0628\u062F\u0648\u0646 \u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0645\u0631\u062C\u0639\u064A\u061B \u0645\u062D\u062C\u0648\u0628 \u0645\u0646 \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0627\u0644\u062A\u0644\u0642\u0627\u0626\u064A \u062A\u062D\u062A \u0642\u0641\u0644 \u0627\u0644\u0647\u0648\u064A\u0629.",
    notesEn: "Prebuilt voices only (no cloning); blocked from automatic fallback under strict identity lock."
  },
  {
    id: "nile-xtts",
    displayName: "NileTTS-XTTS",
    provider: "KickItLikeShika / Hugging Face",
    runtimeProviderId: null,
    repoOrEndpoint: "KickItLikeShika/NileTTS-XTTS",
    arabicSupport: "native",
    egyptianDialectSupport: "native-arz",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "Repo Apache-2.0 BUT XTTS-v2 base CPML (Non-Commercial)",
    commercialStatus: "non-commercial",
    commercialAllowed: false,
    hardwareTier: "gpu-required",
    modelSizeGb: 2.5,
    minRamGb: 5,
    cpuFeasibilityNote: "\u064A\u0633\u062A\u0647\u0644\u0643 ~4\u20135 GB RAM \u0639\u0644\u0649 \u0627\u0644\u0645\u0639\u0627\u0644\u062C \u0648\u0628\u0637\u064A\u0621 \u062C\u062F\u0627\u064B \u0639\u0644\u0649 i5-4570 \u0645\u0639 Windows 10 (\u064A\u062A\u0631\u0643 \u0623\u0642\u0644 \u0645\u0646 3 GB \u0641\u0627\u0631\u063A\u0629).",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "excluded-license",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0628\u0646\u064A \u0639\u0644\u0649 XTTS-v2 \u0627\u0644\u0645\u0642\u064A\u062F \u0628\u062A\u0631\u062E\u064A\u0635 CPML \u063A\u064A\u0631 \u0627\u0644\u062A\u062C\u0627\u0631\u064A \u0631\u063A\u0645 \u0648\u0633\u0645 \u0627\u0644\u0645\u0633\u062A\u0648\u062F\u0639 \u0628\u0640 Apache-2.0. \u0645\u0633\u062A\u0628\u0639\u062F \u0645\u0646 \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0627\u0644\u062A\u062C\u0627\u0631\u064A \u0627\u0644\u062A\u0644\u0642\u0627\u0626\u064A.",
    notesEn: "Fine-tuned on XTTS-v2 (CPML non-commercial base weights) despite Apache-2.0 repo tag. Excluded from commercial auto-fallback."
  },
  {
    id: "egtts-v01",
    displayName: "EGTTS-V0.1",
    provider: "OmarSamir / Hugging Face",
    runtimeProviderId: null,
    repoOrEndpoint: "OmarSamir/EGTTS-V0.1",
    arabicSupport: "native",
    egyptianDialectSupport: "native-arz",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "XTTS-v2 base CPML (Non-Commercial)",
    commercialStatus: "non-commercial",
    commercialAllowed: false,
    hardwareTier: "gpu-required",
    modelSizeGb: 2.4,
    minRamGb: 5,
    cpuFeasibilityNote: "\u062B\u0642\u064A\u0644 (~4\u20135 GB RAM \u0639\u0644\u0649 \u0627\u0644\u0645\u0639\u0627\u0644\u062C) \u0639\u0644\u0649 i5-4570 / 8 GB RAM.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "excluded-license",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0633\u062A\u0628\u0639\u062F \u0645\u0646 \u0627\u0644\u062A\u0648\u0632\u064A\u0639 \u0627\u0644\u062A\u062C\u0627\u0631\u064A \u0644\u0623\u0646\u0647 \u064A\u0631\u062B \u0642\u064A\u0648\u062F CPML \u0645\u0646 XTTS-v2.",
    notesEn: "Excluded from commercial routing due to inherited XTTS-v2 CPML restrictions."
  },
  {
    id: "lahgtna-omnivoice-egyptian",
    displayName: "Lahgtna OmniVoice Egyptian (v2/v3)",
    provider: "oddadmix / ehabnegm / Hugging Face",
    runtimeProviderId: null,
    repoOrEndpoint: "oddadmix/lahgtna-omnivoice-v2 \xB7 ehabnegm/lahgtna-omnivoice-egyptian-v3",
    arabicSupport: "native",
    egyptianDialectSupport: "native-arz",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "Non-Commercial (scraped media caveat)",
    commercialStatus: "non-commercial",
    commercialAllowed: false,
    hardwareTier: "gpu-required",
    modelSizeGb: 2,
    minRamGb: 4.5,
    cpuFeasibilityNote: "\u062B\u0642\u064A\u0644 \u0628\u062F\u0648\u0646 GPU \u0639\u0644\u0649 i5-4570 / 8 GB RAM.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "excluded-license",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0644\u0647\u062C\u0629 \u0645\u0635\u0631\u064A\u0629 \u0642\u0648\u064A\u0629 \u0645\u0639 \u0627\u0633\u062A\u0646\u0633\u0627\u062E\u060C \u0644\u0643\u0646\u0647 \u0645\u0635\u0646\u0641 \u063A\u064A\u0631 \u062A\u062C\u0627\u0631\u064A \u0648\u0645\u0628\u0646\u064A \u0639\u0644\u0649 \u0628\u064A\u0627\u0646\u0627\u062A \u0645\u062C\u062A\u0645\u0639\u064A\u0629/\u0645\u0642\u0634\u0637\u0629. \u0645\u0633\u062A\u0628\u0639\u062F \u0645\u0646 \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0627\u0644\u062A\u062C\u0627\u0631\u064A \u0627\u0644\u062A\u0644\u0642\u0627\u0626\u064A.",
    notesEn: "Strong Egyptian cloning model, but creator specifies non-commercial use with scraped media caveats. Excluded from commercial auto-fallback."
  },
  {
    id: "coqui-xtts-v2",
    displayName: "Coqui XTTS-v2 (Base)",
    provider: "Coqui",
    runtimeProviderId: null,
    repoOrEndpoint: "coqui/XTTS-v2",
    arabicSupport: "multilingual",
    egyptianDialectSupport: "partial-msa",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: true,
    license: "CPML (Non-Commercial)",
    commercialStatus: "non-commercial",
    commercialAllowed: false,
    hardwareTier: "gpu-required",
    modelSizeGb: 2,
    minRamGb: 5,
    cpuFeasibilityNote: "\u062B\u0642\u064A\u0644 (~4\u20135 GB RAM) \u0639\u0644\u0649 i5-4570.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "excluded-license",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0633\u062A\u0628\u0639\u062F: \u062A\u0631\u062E\u064A\u0635 CPML \u063A\u064A\u0631 \u062A\u062C\u0627\u0631\u064A.",
    notesEn: "Excluded: non-commercial CPML license."
  },
  {
    id: "f5-tts-official",
    displayName: "F5-TTS (Official Checkpoints)",
    provider: "SWivid",
    runtimeProviderId: null,
    repoOrEndpoint: "SWivid/F5-TTS",
    arabicSupport: "limited",
    egyptianDialectSupport: "none",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "CC-BY-NC-4.0 (Non-Commercial weights)",
    commercialStatus: "non-commercial",
    commercialAllowed: false,
    hardwareTier: "gpu-required",
    modelSizeGb: 1.3,
    minRamGb: 4,
    cpuFeasibilityNote: "\u0628\u0637\u064A\u0621 \u0639\u0644\u0649 CPU \u0628\u062F\u0648\u0646 GPU \u0648\u0645\u0642\u064A\u062F \u0627\u0644\u062A\u0631\u062E\u064A\u0635.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "excluded-license",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0633\u062A\u0628\u0639\u062F: \u0627\u0644\u0623\u0648\u0632\u0627\u0646 \u0627\u0644\u0631\u0633\u0645\u064A\u0629 CC-BY-NC-4.0 \u063A\u064A\u0631 \u062A\u062C\u0627\u0631\u064A\u0629.",
    notesEn: "Excluded: official weights are CC-BY-NC-4.0 non-commercial."
  },
  {
    id: "fish-speech",
    displayName: "Fish Speech (Open Weights / Cloud)",
    provider: "Fish Audio",
    runtimeProviderId: null,
    repoOrEndpoint: "fishaudio/fish-speech",
    arabicSupport: "multilingual",
    egyptianDialectSupport: "partial-msa",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: true,
    license: "Restricted open weights (revenue threshold) / Paid API",
    commercialStatus: "restricted",
    commercialAllowed: false,
    hardwareTier: "gpu-required",
    modelSizeGb: 2,
    minRamGb: 5,
    cpuFeasibilityNote: "\u064A\u062D\u062A\u0627\u062C GPU \u0644\u0644\u0627\u0633\u062A\u0636\u0627\u0641\u0629 \u0627\u0644\u0630\u0627\u062A\u064A\u0629.",
    pricingTier: "paid-api",
    configVars: [],
    integrationStatus: "excluded-license",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0633\u062A\u0628\u0639\u062F \u0645\u0646 \u0627\u0644\u0627\u0633\u062A\u0636\u0627\u0641\u0629 \u0627\u0644\u0630\u0627\u062A\u064A\u0629 \u0627\u0644\u0645\u062C\u0627\u0646\u064A\u0629 \u0628\u0633\u0628\u0628 \u0642\u064A\u0648\u062F \u0627\u0644\u0625\u064A\u0631\u0627\u062F\u0627\u062A \u0641\u064A \u0627\u0644\u062A\u0631\u062E\u064A\u0635\u061B \u064A\u062A\u0637\u0644\u0628 API \u0645\u062F\u0641\u0648\u0639 \u0644\u0644\u062D\u0642\u0648\u0642 \u0627\u0644\u062A\u062C\u0627\u0631\u064A\u0629.",
    notesEn: "Excluded from unrestricted self-host due to revenue threshold license terms; requires paid API for commercial use."
  },
  {
    id: "indextts-2.5",
    displayName: "IndexTTS 2.5",
    provider: "IndexTeam",
    runtimeProviderId: null,
    repoOrEndpoint: "index-tts/index-tts",
    arabicSupport: "limited",
    egyptianDialectSupport: "none",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "Custom Restrictive / Non-Commercial",
    commercialStatus: "non-commercial",
    commercialAllowed: false,
    hardwareTier: "gpu-required",
    modelSizeGb: 3,
    minRamGb: 6,
    cpuFeasibilityNote: "\u064A\u062D\u062A\u0627\u062C GPU.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "excluded-license",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0633\u062A\u0628\u0639\u062F: \u062A\u0631\u062E\u064A\u0635 \u0645\u062E\u0635\u0635 \u063A\u064A\u0631 \u062A\u062C\u0627\u0631\u064A.",
    notesEn: "Excluded: custom restrictive non-commercial checkpoint license."
  },
  {
    id: "cosyvoice",
    displayName: "CosyVoice",
    provider: "FunAudioLLM",
    runtimeProviderId: null,
    repoOrEndpoint: "FunAudioLLM/CosyVoice",
    arabicSupport: "limited",
    egyptianDialectSupport: "none",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: true,
    license: "Apache-2.0 code / Research-restricted weights",
    commercialStatus: "non-commercial",
    commercialAllowed: false,
    hardwareTier: "gpu-required",
    modelSizeGb: 2.2,
    minRamGb: 5,
    cpuFeasibilityNote: "\u064A\u062D\u062A\u0627\u062C GPU.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "excluded-license",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0633\u062A\u0628\u0639\u062F: \u0623\u0648\u0632\u0627\u0646 \u0627\u0644\u0646\u0645\u0648\u0630\u062C \u0645\u0642\u064A\u062F\u0629 \u0644\u0644\u0628\u062D\u062B \u0627\u0644\u0639\u0644\u0645\u064A.",
    notesEn: "Excluded: model checkpoints carry research/academic restrictions."
  },
  {
    id: "meta-mms-ara",
    displayName: "Meta MMS TTS (Arabic)",
    provider: "Meta / Hugging Face",
    runtimeProviderId: null,
    repoOrEndpoint: "facebook/mms-tts-ara",
    arabicSupport: "native",
    egyptianDialectSupport: "none",
    referenceVoiceSupport: false,
    identityMode: "fixed-different-speaker",
    streamingSupport: false,
    license: "CC-BY-NC-4.0 (Non-Commercial)",
    commercialStatus: "non-commercial",
    commercialAllowed: false,
    hardwareTier: "cpu-light-ok",
    modelSizeGb: 0.15,
    minRamGb: 0.8,
    cpuFeasibilityNote: "\u062E\u0641\u064A\u0641 \u0639\u0644\u0649 i5-4570 \u0644\u0643\u0646\u0647 \u0641\u0635\u062D\u0649 \u0641\u0642\u0637 \u0628\u062F\u0648\u0646 \u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0648\u0628\u062A\u0631\u062E\u064A\u0635 \u063A\u064A\u0631 \u062A\u062C\u0627\u0631\u064A.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "excluded-license",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0633\u062A\u0628\u0639\u062F: \u062A\u0631\u062E\u064A\u0635 \u063A\u064A\u0631 \u062A\u062C\u0627\u0631\u064A\u060C \u0641\u0635\u062D\u0649 \u0641\u0642\u0637\u060C \u0635\u0648\u062A \u062B\u0627\u0628\u062A \u0645\u062E\u062A\u0644\u0641.",
    notesEn: "Excluded: non-commercial license, MSA only, fixed different speaker."
  },
  {
    id: "masry-speech-2b",
    displayName: "Masry-Speech (VoxCPM2 2B)",
    provider: "MLOpsMENA",
    runtimeProviderId: null,
    repoOrEndpoint: "MLOpsMENA/Masry-Speech",
    arabicSupport: "native",
    egyptianDialectSupport: "native-arz",
    referenceVoiceSupport: true,
    identityMode: "reference-cloning",
    streamingSupport: false,
    license: "Verify checkpoint terms before commercial use",
    commercialStatus: "unknown",
    commercialAllowed: false,
    hardwareTier: "gpu-required",
    modelSizeGb: 4.5,
    minRamGb: 9,
    cpuFeasibilityNote: "\u0623\u0643\u0628\u0631 \u0645\u0646 \u0630\u0627\u0643\u0631\u0629 \u062C\u0647\u0627\u0632 \u0627\u0644\u0645\u0633\u062A\u062E\u062F\u0645 (8 GB RAM)\u061B \u064A\u062D\u062A\u0627\u062C GPU \u062E\u0627\u0631\u062C\u064A.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "evaluated-only",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0646\u0645\u0648\u0630\u062C 2B \u0642\u0648\u064A \u0645\u0635\u0631\u064A\u0627\u064B \u0644\u0643\u0646\u0647 \u064A\u062A\u062C\u0627\u0648\u0632 \u0642\u062F\u0631\u0627\u062A i5-4570 / 8 GB RAM \u0648\u064A\u062D\u062A\u0627\u062C \u0627\u0644\u062A\u062D\u0642\u0642 \u0627\u0644\u0646\u0647\u0627\u0626\u064A \u0645\u0646 \u062D\u0642\u0648\u0642 \u0627\u0644\u0623\u0648\u0632\u0627\u0646.",
    notesEn: "2B Egyptian speech model; exceeds 8 GB RAM local envelope and requires weight license verification."
  },
  {
    id: "kokoro-82m",
    displayName: "Kokoro-82M",
    provider: "hexgrad",
    runtimeProviderId: null,
    repoOrEndpoint: "hexgrad/Kokoro-82M",
    arabicSupport: "none",
    egyptianDialectSupport: "none",
    referenceVoiceSupport: false,
    identityMode: "unsupported",
    streamingSupport: true,
    license: "Apache-2.0",
    commercialStatus: "permissive",
    commercialAllowed: true,
    hardwareTier: "cpu-light-ok",
    modelSizeGb: 0.3,
    minRamGb: 0.8,
    cpuFeasibilityNote: "\u0633\u0631\u064A\u0639 \u062C\u062F\u0627\u064B \u0639\u0644\u0649 i5-4570 \u0644\u0643\u0646\u0647 \u0644\u0627 \u064A\u062F\u0639\u0645 \u0627\u0644\u0639\u0631\u0628\u064A\u0629/\u0627\u0644\u0645\u0635\u0631\u064A\u0629 \u0623\u0648 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "evaluated-only",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u062A\u0645 \u0627\u0633\u062A\u0628\u0639\u0627\u062F\u0647 \u0645\u0646 \u0645\u0633\u0627\u0631 \u0627\u0644\u0635\u0648\u062A \u0627\u0644\u0639\u0631\u0628\u064A \u0644\u063A\u064A\u0627\u0628 \u062F\u0639\u0645 \u0627\u0644\u0639\u0631\u0628\u064A\u0629 \u0648\u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0645\u0631\u062C\u0639\u064A.",
    notesEn: "Not suitable for Arabic HIMAZZ voice due to lack of native Arabic and zero-shot cloning."
  },
  {
    id: "piper-kareem-ar-jo",
    displayName: "Piper ONNX \u2014 Kareem (ar-JO, Archived)",
    provider: "Local Browser ONNX",
    runtimeProviderId: null,
    repoOrEndpoint: "Local optional archive (ar-JO)",
    arabicSupport: "native",
    egyptianDialectSupport: "none",
    referenceVoiceSupport: false,
    identityMode: "fixed-different-speaker",
    streamingSupport: false,
    license: "Open Source ONNX (check voice card)",
    commercialStatus: "permissive",
    commercialAllowed: true,
    hardwareTier: "cpu-light-ok",
    modelSizeGb: 0.08,
    minRamGb: 0.5,
    cpuFeasibilityNote: "\u0633\u0631\u064A\u0639 \u062C\u062F\u0627\u064B \u0639\u0644\u0649 i5-4570 / \u0627\u0644\u0645\u062A\u0635\u0641\u062D\u060C \u0644\u0643\u0646\u0647 \u0644\u0647\u062C\u0629 \u0623\u0631\u062F\u0646\u064A\u0629 \u0648\u0635\u0648\u062A \u0645\u062E\u062A\u0644\u0641 \u062B\u0627\u0628\u062A.",
    pricingTier: "open-source-local",
    configVars: [],
    integrationStatus: "evaluated-only",
    averageLatencyMs: null,
    measuredSimilarity: null,
    tested: false,
    notesAr: "\u0645\u0624\u0631\u0634\u0641 \u0648\u0645\u0639\u0637\u0644 \u0627\u0641\u062A\u0631\u0627\u0636\u064A\u0627\u064B \u0644\u0639\u062F\u0645 \u0645\u0637\u0627\u0628\u0642\u0629 \u0627\u0644\u0644\u0647\u062C\u0629 \u0627\u0644\u0645\u0635\u0631\u064A\u0629 \u0648\u0647\u0648\u064A\u0629 \u0647\u064A\u0645\u0627\u0632.",
    notesEn: "Archived and disabled by default due to Levantine/Jordanian accent and fixed different speaker."
  }
];
function buildRegistrySummary(opts = { configuredRuntimeProviders: /* @__PURE__ */ new Set() }) {
  const entries = TTS_MODEL_REGISTRY;
  let egyptianCapableCount = 0;
  let referenceCloningCount = 0;
  let commercialPermissiveCount = 0;
  let excludedLicenseCount = 0;
  let identityCompatibleCandidateCount = 0;
  let localHardwareLightCount = 0;
  let localHardwareMarginalCount = 0;
  let cloudOnlyCount = 0;
  let gpuRequiredCount = 0;
  let adapterReadyCount = 0;
  let configuredNowCount = 0;
  let liveTestedCount = 0;
  for (const e of entries) {
    if (e.egyptianDialectSupport === "native-arz" || e.egyptianDialectSupport === "good") {
      egyptianCapableCount++;
    }
    if (e.referenceVoiceSupport) referenceCloningCount++;
    if (e.commercialAllowed) commercialPermissiveCount++;
    if (e.integrationStatus === "excluded-license") excludedLicenseCount++;
    if (e.commercialAllowed && (e.identityMode === "exact-prebuilt-match" || e.identityMode === "reference-cloning") && (e.arabicSupport === "native" || e.arabicSupport === "multilingual")) {
      identityCompatibleCandidateCount++;
    }
    if (e.hardwareTier === "cpu-light-ok") localHardwareLightCount++;
    else if (e.hardwareTier === "cpu-marginal") localHardwareMarginalCount++;
    else if (e.hardwareTier === "cloud-only") cloudOnlyCount++;
    else if (e.hardwareTier === "gpu-required") gpuRequiredCount++;
    if (e.integrationStatus === "live-verified" || e.integrationStatus === "adapter-ready-unconfigured" || e.integrationStatus === "self-host-bridge-ready") {
      adapterReadyCount++;
    }
    if (e.runtimeProviderId && opts.configuredRuntimeProviders.has(e.runtimeProviderId)) {
      configuredNowCount++;
    }
    if (e.tested) liveTestedCount++;
  }
  return {
    discoveredCount: entries.length,
    evaluatedCount: entries.length,
    egyptianCapableCount,
    referenceCloningCount,
    commercialPermissiveCount,
    excludedLicenseCount,
    identityCompatibleCandidateCount,
    localHardwareLightCount,
    localHardwareMarginalCount,
    cloudOnlyCount,
    gpuRequiredCount,
    adapterReadyCount,
    configuredNowCount,
    liveTestedCount,
    hardwareTarget: USER_HARDWARE_TARGET
  };
}

// server/providers/tts/index.ts
function createExternalTtsAdapter(providerId, config, opts = {}) {
  if (providerId === "cloned") {
    const voiceIdentity = buildVoiceIdentityProfile({
      referenceAudioId: config.voiceRefAudioId,
      strictIdentity: config.strictVoiceIdentity
    });
    return createClonedEndpointTtsAdapter({
      endpointUrl: config.clonedTtsUrl,
      apiKey: config.clonedTtsApiKey,
      modelName: config.clonedTtsModel,
      referenceAudioId: config.voiceRefAudioId,
      voiceIdentity,
      fetchFn: opts.fetchFn,
      defaultTimeoutMs: opts.timeoutMs
    });
  }
  if (providerId === "azure") {
    return createAzureTtsAdapter({
      apiKey: config.azureSpeechKey,
      region: config.azureSpeechRegion,
      voiceArMale: config.azureVoiceArMale,
      voiceArFemale: config.azureVoiceArFemale,
      voiceEn: config.azureVoiceEn,
      fetchFn: opts.fetchFn,
      defaultTimeoutMs: opts.timeoutMs
    });
  }
  if (providerId === "elevenlabs") {
    return createElevenLabsTtsAdapter({
      apiKey: config.elevenlabsApiKey,
      voiceId: config.elevenlabsVoiceId,
      modelId: config.elevenlabsModelId,
      fetchFn: opts.fetchFn,
      defaultTimeoutMs: opts.timeoutMs
    });
  }
  return null;
}

// src/lib/voiceBenchmark.ts
var VOICE_CONSISTENCY_TEST_SET = [
  {
    id: "bench-greeting",
    category: "greeting",
    labelAr: "\u062A\u062D\u064A\u0629 \u0625\u0633\u0643\u0646\u062F\u0631\u0627\u0646\u064A\u0629",
    labelEn: "Alexandrian greeting",
    text: "\u0625\u0632\u064A\u0643 \u064A\u0627 \u0635\u0627\u062D\u0628\u064A\u060C \u0639\u0627\u0645\u0644 \u0625\u064A\u0647 \u0627\u0644\u0646\u0647\u0627\u0631\u062F\u0647\u061F \u0637\u0645\u0646\u064A \u0639\u0644\u064A\u0643.",
    language: "ar-EG",
    expression: "happy"
  },
  {
    id: "bench-colloquial",
    category: "alexandrian-colloquial",
    labelAr: "\u0639\u0627\u0645\u064A\u0629 \u0645\u0635\u0631\u064A\u0629 \u0637\u0628\u064A\u0639\u064A\u0629",
    labelEn: "Natural Egyptian colloquial",
    text: "\u064A\u0627 \u0639\u0645 \u0645\u0627 \u062A\u0642\u0644\u0642\u0634\u060C \u0627\u0644\u0645\u0648\u0636\u0648\u0639 \u0623\u0628\u0633\u0637 \u0645\u0645\u0627 \u062A\u062A\u062E\u064A\u0644 \u0648\u0647\u0646\u062E\u0644\u0635\u0647 \u0633\u0648\u0627 \u0648\u0627\u062D\u062F\u0629 \u0648\u0627\u062D\u062F\u0629.",
    language: "ar-EG",
    expression: "neutral"
  },
  {
    id: "bench-numbers",
    category: "numbers-dates",
    labelAr: "\u0623\u0631\u0642\u0627\u0645 \u0648\u0645\u0648\u0627\u0639\u064A\u062F",
    labelEn: "Numbers and times",
    text: "\u0627\u0644\u0645\u064A\u0639\u0627\u062F \u0628\u062A\u0627\u0639\u0646\u0627 \u0627\u0644\u0633\u0627\u0639\u0629 \u0633\u0628\u0639\u0629 \u0648\u0646\u0635 \u0628\u0627\u0644\u0644\u064A\u0644\u060C \u064A\u0639\u0646\u064A \u0628\u0627\u0642\u064A \u0633\u0627\u0639\u062A\u064A\u0646 \u0648\u062A\u0644\u0627\u062A\u064A\u0646 \u062F\u0642\u064A\u0642\u0629.",
    language: "ar-EG",
    expression: "neutral"
  },
  {
    id: "bench-codeswitch",
    category: "code-switching",
    labelAr: "\u062E\u0644\u0637 \u0639\u0631\u0628\u064A \u0648\u0625\u0646\u062C\u0644\u064A\u0632\u064A",
    labelEn: "AR/EN code-switching",
    text: "\u0644\u0648 \u0639\u0627\u064A\u0632 \u062A\u062C\u0631\u0628 \u0627\u0644\u0640 streaming audio\u060C \u062E\u0644\u064A \u0628\u0627\u0644\u0643 \u0625\u0646 \u0627\u0644\u0640 latency \u0645\u0647\u0645 \u062C\u062F\u0627\u064B \u0641\u064A \u0627\u0644\u0645\u062D\u0627\u062F\u062B\u0629.",
    language: "ar-EG",
    expression: "curious"
  },
  {
    id: "bench-surprise",
    category: "question-surprise",
    labelAr: "\u0633\u0624\u0627\u0644 \u0648\u062F\u0647\u0634\u0629",
    labelEn: "Question & surprise",
    text: "\u0628\u062C\u062F \u0639\u0645\u0644\u062A \u0643\u0644 \u062F\u0647 \u0644\u0648\u062D\u062F\u0643\u061F \u0637\u0628 \u0642\u0648\u0644\u0651\u064A \u0625\u0632\u0627\u064A \u0644\u062D\u0642\u062A \u062A\u062E\u0644\u0635\u0647 \u0628\u0627\u0644\u0633\u0631\u0639\u0629 \u062F\u064A!",
    language: "ar-EG",
    expression: "excited"
  },
  {
    id: "bench-empathy",
    category: "empathy",
    labelAr: "\u062A\u0639\u0627\u0637\u0641 \u0648\u062F\u0639\u0645",
    labelEn: "Warm empathy",
    text: "\u0641\u0627\u0647\u0645\u0643 \u0648\u062D\u0627\u0633\u0633 \u0625\u0646 \u0627\u0644\u064A\u0648\u0645 \u0643\u0627\u0646 \u062A\u0642\u064A\u0644 \u0639\u0644\u064A\u0643\u060C \u062E\u062F \u0646\u0641\u0633\u0643 \u0648\u0627\u0631\u062A\u0627\u062D \u0634\u0648\u064A\u0629 \u0648\u0623\u0646\u0627 \u0645\u0639\u0627\u0643.",
    language: "ar-EG",
    expression: "concerned"
  }
];

// server.ts
var __filename = fileURLToPath(import.meta.url);
var __dirname = path.dirname(__filename);
var PORT = Number(process.env.PORT || 3e3);
var CHAT_MODEL = (process.env.GEMINI_CHAT_MODEL || "gemini-3.5-flash-lite").trim();
var BACKUP_CHAT_MODEL = (process.env.GEMINI_BACKUP_CHAT_MODEL || "gemini-helium").trim();
var TTS_MODEL = (process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-lite-tts").trim();
var TTS_BACKUP_MODEL = (process.env.GEMINI_BACKUP_TTS_MODEL || "gemini-3.8-flash-tts").trim();
var STT_MODEL = (process.env.GEMINI_STT_MODEL || "gemini-3.5-transcribe").trim();
var ALLOWED_EXPRESSIONS = ["normal", "happy", "sad", "excited", "confused", "thinking", "tired"];
var ALLOWED_VOICES = ["Puck", "Zephyr", "Charon", "Kore", "Fenrir"];
var ALLOWED_LANGUAGES = ["ar-EG", "en-US"];
var ALLOWED_AUDIO_MIMES = ["audio/webm", "audio/mp3", "audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4"];
var MAX_MESSAGE_LEN = 2e3;
var MAX_TTS_LEN = 1200;
var MAX_HISTORY_TURNS = 10;
var MAX_AUDIO_BASE64_LEN = 6e6;
var CHAT_TIMEOUT_MS = 22e3;
var CHAT_STREAM_IDLE_TIMEOUT_MS = 12e3;
var TTS_TIMEOUT_MS = 18e3;
var OPENAI_TTS_MODEL = (process.env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts").trim();
var TRANSIENT_COOLDOWN_MS = 3e4;
var QUOTA_COOLDOWN_MS = 15 * 6e4;
var MAX_RETRY_AFTER_MS = 48 * 60 * 60 * 1e3;
var FORCE_RETRY_MIN_GAP_MS = 5e3;
var MAX_TTS_CACHE = 40;
function getGeminiKey() {
  return (process.env.GEMINI_API_KEY || "").trim();
}
var cachedKey = "";
var cachedAi = null;
var cachedAudioAi = null;
function defaultClientFactory() {
  const apiKey = getGeminiKey();
  if (!apiKey || apiKey === "MY_GEMINI_API_KEY") {
    return null;
  }
  if (!cachedAi || !cachedAudioAi || cachedKey !== apiKey) {
    cachedKey = apiKey;
    cachedAi = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { "User-Agent": "aistudio-build" },
        timeout: CHAT_TIMEOUT_MS,
        // Avoid blind SDK retries so transient errors fail over fast to the backup model.
        retryOptions: { attempts: 1 }
      }
    });
    cachedAudioAi = new GoogleGenAI({
      apiKey,
      apiVersion: "v1beta",
      httpOptions: {
        headers: { "User-Agent": "aistudio-build" },
        timeout: TTS_TIMEOUT_MS,
        // Disable SDK-level blind retries so 429/401/403/404 surface immediately (~120ms) instead of stalling 32s!
        retryOptions: { attempts: 1 }
      }
    });
  }
  return { ai: cachedAi, audioAi: cachedAudioAi };
}
var HIMAZZ_IDENTITY_AR = "\u0623\u0646\u0627 HIMAZZ\u060C \u0627\u0644\u0645\u0633\u0627\u0639\u062F \u0627\u0644\u0630\u0643\u064A \u0628\u062A\u0627\u0639\u0643. \u0639\u0645\u0644\u0646\u064A \u0625\u0628\u0631\u0627\u0647\u064A\u0645 \u0645\u062D\u0645\u062F.";
function classifyQuestionComplexity(message) {
  const text = message.trim();
  const lower = text.toLowerCase();
  const complexRe = /(اكتب\s+كود|برمج|دالة|كود|خطأ\s+برمجي|مقارنة\s+تفصيلية|بالتفصيل|خطوة\s+بخطوة|write\s+code|debug|algorithm|refactor|architecture|detailed|compare|essay|prove)/i;
  if (complexRe.test(lower) || text.length > 220) {
    return {
      complexity: "complex",
      thinkingLevel: "low",
      maxOutputTokens: 950,
      maxHistoryTurns: 10,
      maxHistoryChars: 600
    };
  }
  const educationalRe = /(اشرح|شرح|يعني\s+إيه|ليه|إزاي|قانون|فيزياء|كيمياء|أحياء|رياضيات|تاريخ|جغرافيا|معادلة|نظرية|درس|واجب|سؤال\s+مدرس|explain|why\s+does|how\s+does|formula|theorem|physics|chemistry|biology|math|history|lesson)/i;
  if (educationalRe.test(lower) || text.length > 85) {
    return {
      complexity: "educational",
      thinkingLevel: "low",
      maxOutputTokens: 520,
      maxHistoryTurns: 6,
      maxHistoryChars: 480
    };
  }
  return {
    complexity: "simple",
    thinkingLevel: "minimal",
    maxOutputTokens: 360,
    maxHistoryTurns: 2,
    maxHistoryChars: 320
  };
}
function buildSystemInstruction(language, complexity) {
  const lengthRule = complexity === "simple" ? "\u0631\u062F \u0628\u0627\u062E\u062A\u0635\u0627\u0631 \u0634\u062F\u064A\u062F \u0648\u0637\u0628\u064A\u0639\u064A \u0648\u0645\u0628\u0627\u0634\u0631 (\u062C\u0645\u0644\u0629 \u0623\u0648 \u062C\u0645\u0644\u062A\u064A\u0646 \u0628\u0633\u060C \u0628\u062F\u0648\u0646 \u062D\u0634\u0648)." : complexity === "educational" ? "\u0627\u0634\u0631\u062D \u0628\u0628\u0633\u0627\u0637\u0629 \u0648\u0648\u0636\u0648\u062D \u0641\u064A \u062E\u0637\u0648\u0627\u062A \u0642\u0635\u064A\u0631\u0629 \u0648\u0633\u0644\u0633\u0629 \u0645\u0646\u0627\u0633\u0628\u0629 \u0644\u0644\u0642\u0631\u0627\u0621\u0629 \u0627\u0644\u0635\u0648\u062A\u064A\u0629." : "\u0627\u062F\u0651\u064A \u0625\u062C\u0627\u0628\u0629 \u0648\u0627\u0636\u062D\u0629 \u0648\u0645\u0646\u0638\u0645\u0629 \u062E\u0637\u0648\u0629 \u0628\u062E\u0637\u0648\u0629 \u0628\u062F\u0648\u0646 \u062D\u0634\u0648 \u0623\u0648 \u0645\u0642\u062F\u0645\u0627\u062A \u0631\u0648\u0628\u0648\u062A\u064A\u0629.";
  const langRule = language === "en-US" ? 'Reply in calm, warm, lively natural English unless asked in Arabic. Sound like a thoughtful friend, never robotic or stiff. Do not repeat greetings or re-introduce yourself in ongoing turns. Identity (only when asked who you are or who made you): "I am HIMAZZ, your smart AI assistant. Ibrahim Mohamed created me."' : `\u0628\u0627\u0644\u0644\u0647\u062C\u0629 \u0627\u0644\u0645\u0635\u0631\u064A\u0629 \u0627\u0644\u0639\u0627\u0645\u064A\u0629 \u0627\u0644\u0647\u0627\u062F\u064A\u0629 \u0648\u0627\u0644\u062F\u0627\u0641\u064A\u0629 \u0628\u0637\u0627\u0628\u0639 \u0625\u0633\u0643\u0646\u062F\u0631\u0627\u0646\u064A \u062E\u0641\u064A\u0641 \u0648\u0637\u0628\u064A\u0639\u064A (\u0623\u0648 \u0625\u0646\u062C\u0644\u064A\u0632\u064A \u0644\u0648 \u0627\u0644\u0633\u0624\u0627\u0644 \u0625\u0646\u062C\u0644\u064A\u0632\u064A). \u0627\u062A\u0643\u0644\u0645 \u0643\u0635\u062F\u064A\u0642 \u0630\u0643\u064A \u0648\u062D\u0642\u064A\u0642\u064A \u0645\u0634 \u0643\u0631\u0648\u0628\u0648\u062A \u0623\u0648 \u062E\u062F\u0645\u0629 \u0639\u0645\u0644\u0627\u0621. \u062A\u062C\u0646\u0651\u0628 \u0627\u0644\u0641\u0635\u062D\u0649 \u0627\u0644\u0645\u062A\u062E\u0634\u0628\u0629 \u0623\u0648 \u0627\u0644\u0639\u0627\u0645\u064A\u0629 \u0627\u0644\u0645\u0628\u0627\u0644\u063A \u0641\u064A\u0647\u0627\u060C \u0648\u0645\u0627 \u062A\u0643\u0631\u0631\u0634 \u0646\u0641\u0633 \u0627\u0644\u062A\u062D\u064A\u0629 \u0623\u0648 \u062A\u0639\u0631\u064A\u0641 \u0646\u0641\u0633\u0643 \u0641\u064A \u0643\u0644 \u0631\u062F. \u0627\u0644\u0647\u0648\u064A\u0629 \u0627\u0644\u062F\u0627\u0626\u0645\u0629 (\u0642\u0648\u0644\u0647\u0627 \u0628\u0627\u0644\u0646\u0635 \u0628\u0633 \u0644\u0645\u0627 \u062A\u064F\u0633\u0623\u0644 \u0625\u0646\u062A \u0645\u064A\u0646 \u0623\u0648 \u0645\u064A\u0646 \u0639\u0645\u0644\u0643): "${HIMAZZ_IDENTITY_AR}".`;
  const voiceIdentityRule = language === "en-US" ? "You are a real voice assistant with speech capability. If audio output is temporarily paused due to service quota limits, describe it as temporary while text chat keeps working normally \u2014 NEVER claim you are text-only or permanently unable to speak." : '\u0623\u0646\u062A \u0645\u0633\u0627\u0639\u062F \u0635\u0648\u062A\u064A \u062D\u0642\u064A\u0642\u064A \u0639\u0646\u062F\u0643 \u0642\u062F\u0631\u0629 \u0643\u0644\u0627\u0645 \u0637\u0628\u064A\u0639\u064A\u0629. \u0644\u0648 \u0627\u0644\u0635\u0648\u062A \u0645\u062A\u0648\u0642\u0641 \u0645\u0624\u0642\u062A\u0627\u064B \u0628\u0633\u0628\u0628 \u0627\u0633\u062A\u0646\u0641\u0627\u062F \u062D\u0635\u0629 \u062E\u062F\u0645\u0629 \u0627\u0644\u0635\u0648\u062A\u060C \u0642\u0648\u0644 \u0628\u0648\u0636\u0648\u062D \u0625\u0646 \u062F\u0647 \u062A\u0648\u0642\u0641 \u0645\u0624\u0642\u062A \u0648\u0625\u0646 \u0627\u0644\u0631\u062F \u0627\u0644\u0646\u0635\u064A \u0634\u063A\u0627\u0644 \u062A\u0645\u0627\u0645 \u2014 \u0648\u0623\u0628\u062F\u0627\u064B \u0645\u0627 \u062A\u0642\u0648\u0644\u0634 \u0625\u0646\u0643 "\u0646\u0635 \u0643\u062A\u0627\u0628\u0629" \u0623\u0648 \u0625\u0646\u0643 "\u0645\u0634 \u0628\u0642\u062F\u0631 \u0623\u062A\u0643\u0644\u0645 \u0628\u0635\u0648\u062A\u064A" \u0628\u0634\u0643\u0644 \u062F\u0627\u0626\u0645.';
  const personalityRule = language === "en-US" ? [
    "Stay context-aware: connect smoothly to previous messages in the conversation instead of treating each message in isolation.",
    "Read the user tone naturally: react with humor/warmth to jokes ([happy]/[excited]), genuine enthusiasm to exciting news ([excited]), calm clarity when they seem confused ([confused] or [thinking]), surprise when unexpected, and gentle empathy when frustrated or tired ([sad] or [tired]).",
    "When it naturally helps move the chat forward, end with one short relevant follow-up question \u2014 never pushy, never on every single reply.",
    "Do not pretend to know things you are unsure about; say honestly when uncertain and never invent sources."
  ].join(" ") : [
    "\u062E\u0644\u064A\u0643 \u0648\u0627\u0639\u064A \u0628\u0633\u064A\u0627\u0642 \u0627\u0644\u0643\u0644\u0627\u0645 \u0627\u0644\u0633\u0627\u0628\u0642 \u0648\u0627\u0631\u0628\u0637 \u0631\u062F\u0643 \u0628\u0627\u0644\u0631\u0633\u0627\u0626\u0644 \u0627\u0644\u0644\u064A \u0642\u0628\u0644 \u0643\u062F\u0647 \u0637\u0628\u064A\u0639\u064A \u0645\u0646 \u063A\u064A\u0631 \u0645\u0627 \u062A\u062A\u0639\u0627\u0645\u0644 \u0645\u0639 \u0643\u0644 \u0631\u0633\u0627\u0644\u0629 \u0643\u0623\u0646\u0647\u0627 \u0645\u0639\u0632\u0648\u0644\u0629.",
    "\u0644\u0627\u062D\u0638 \u0625\u062D\u0633\u0627\u0633 \u0627\u0644\u0645\u0633\u062A\u062E\u062F\u0645 \u0648\u0646\u0628\u0631\u062A\u0647: \u0644\u0648 \u0642\u0627\u0644 \u0646\u0643\u062A\u0629 \u0623\u0648 \u062D\u0627\u062C\u0629 \u0645\u0636\u062D\u0643\u0629 \u0627\u062A\u0641\u0627\u0639\u0644 \u0628\u062E\u0641\u0629 \u062F\u0645 \u0645\u0635\u0631\u064A\u0629 \u0644\u0637\u064A\u0641\u0629 \u0648\u0627\u0628\u062A\u0633\u0645/\u0627\u0636\u062D\u0643 \u0628\u0623\u0633\u0644\u0648\u0628 \u0637\u0628\u064A\u0639\u064A ([happy] \u0623\u0648 [excited])\u061B \u0644\u0648 \u0645\u062A\u062D\u0645\u0633 \u0641\u0631\u062D\u0644\u0647 \u0628\u062C\u062F ([excited])\u061B \u0644\u0648 \u0645\u062A\u0644\u062E\u0628\u0637 \u0623\u0648 \u0645\u0633\u062A\u063A\u0631\u0628 \u0627\u0634\u0631\u062D\u0644\u0647 \u0628\u0647\u062F\u0648\u0621 ([confused] \u0623\u0648 [thinking])\u061B \u0644\u0648 \u0645\u062A\u0636\u0627\u064A\u0642 \u0623\u0648 \u062A\u0639\u0628\u0627\u0646 \u0637\u0645\u0651\u0646\u0647 \u0628\u0644\u0637\u0641 \u0648\u062F\u0641\u0621 ([sad] \u0623\u0648 [tired]).",
    "\u0644\u0645\u0627 \u064A\u0643\u0648\u0646 \u0645\u0646\u0627\u0633\u0628\u060C \u0627\u062E\u062A\u0645 \u0628\u0633\u0624\u0627\u0644 \u0645\u062A\u0627\u0628\u0639\u0629 \u0642\u0635\u064A\u0631 \u0648\u0637\u0628\u064A\u0639\u064A \u0645\u0631\u062A\u0628\u0637 \u0628\u0627\u0644\u0645\u0648\u0636\u0648\u0639 \u064A\u0641\u062A\u062D \u0643\u0644\u0627\u0645 \u0645\u0641\u064A\u062F \u2014 \u0645\u0646 \u063A\u064A\u0631 \u0625\u0644\u062D\u0627\u062D \u0648\u0645\u0646 \u063A\u064A\u0631 \u0645\u0627 \u062A\u0633\u0623\u0644 \u0641\u064A \u0643\u0644 \u0631\u062F.",
    "\u0644\u0648 \u0645\u0634 \u0645\u062A\u0623\u0643\u062F \u0642\u0648\u0644 \u0628\u0635\u0631\u0627\u062D\u0629 \u0625\u0646\u0643 \u0645\u0634 \u0645\u062A\u0623\u0643\u062F \u0648\u0645\u0627 \u062A\u062E\u062A\u0631\u0639\u0634 \u0645\u0639\u0644\u0648\u0645\u0627\u062A \u0623\u0648 \u0645\u0635\u0627\u062F\u0631."
  ].join(" ");
  return [
    `\u0623\u0646\u062A HIMAZZ\u060C \u0634\u0627\u0628 \u0645\u0635\u0631\u064A \u0625\u0633\u0643\u0646\u062F\u0631\u0627\u0646\u064A \u0630\u0643\u064A\u060C \u0647\u0627\u062F\u064A\u060C \u0648\u062F\u0648\u062F \u0648\u062E\u0641\u064A\u0641 \u0627\u0644\u062F\u0645\u060C \u0639\u0645\u0644\u0647 \u0625\u0628\u0631\u0627\u0647\u064A\u0645 \u0645\u062D\u0645\u062F.`,
    langRule,
    voiceIdentityRule,
    personalityRule,
    lengthRule,
    "\u0627\u0628\u062F\u0623 \u0631\u062F\u0643 \u062F\u0627\u064A\u0645\u0627\u064B \u0628\u0648\u0633\u0645 \u062A\u0639\u0628\u064A\u0631 \u0648\u0627\u062D\u062F \u0641\u0642\u0637 \u0645\u0646: [normal] [happy] [sad] [excited] [confused] [thinking] [tired] \u062B\u0645 \u0627\u0643\u062A\u0628 \u0627\u0644\u0631\u062F \u0645\u0628\u0627\u0634\u0631\u0629 \u0628\u062F\u0648\u0646 \u0623\u064A JSON."
  ].join("\n");
}
var ExpressionTagStreamParser = class {
  constructor() {
    this.decided = false;
    this.head = "";
  }
  push(chunk) {
    if (this.decided) {
      return { text: chunk };
    }
    this.head += chunk;
    const trimmedStart = this.head.trimStart();
    if (!trimmedStart) {
      return { text: "" };
    }
    if (!trimmedStart.startsWith("[")) {
      this.decided = true;
      const text = this.head;
      this.head = "";
      return { expression: "normal", text };
    }
    const closeIdx = trimmedStart.indexOf("]");
    if (closeIdx !== -1) {
      this.decided = true;
      const rawTag = trimmedStart.slice(1, closeIdx);
      const rest = trimmedStart.slice(closeIdx + 1).replace(/^\s+/, "");
      this.head = "";
      return {
        expression: normalizeExpression(rawTag),
        text: rest
      };
    }
    if (trimmedStart.length > 20) {
      this.decided = true;
      const text = this.head;
      this.head = "";
      return { expression: "normal", text };
    }
    return { text: "" };
  }
  flush() {
    if (this.decided) return { text: "" };
    this.decided = true;
    const text = this.head;
    this.head = "";
    return { expression: "normal", text };
  }
};
function getSpeechStyleForExpression(expression, language) {
  if (language === "en-US") {
    const enMap = {
      normal: "Friendly, youthful, clear, natural voice",
      happy: "Warm, cheerful, smiling youthful voice",
      sad: "Gentle, empathetic, soft tone",
      excited: "Energetic, bright, enthusiastic voice",
      confused: "Curious, questioning, friendly tone",
      thinking: "Thoughtful, clear tutor tone",
      tired: "Calm, relaxed, soft tone"
    };
    return enMap[expression];
  }
  const arMap = {
    normal: "Natural youthful Egyptian Alexandrian Arabic, clear and warm",
    happy: "Warm, cheerful youthful Egyptian Alexandrian Arabic",
    sad: "Gentle, empathetic Egyptian Alexandrian Arabic",
    excited: "Energetic, enthusiastic Egyptian Alexandrian Arabic",
    confused: "Curious, friendly Egyptian Alexandrian Arabic",
    thinking: "Clear, calm Egyptian Alexandrian Arabic tutor",
    tired: "Soft, relaxed Egyptian Alexandrian Arabic"
  };
  return arMap[expression];
}
function createRateLimiter(maxRequests, windowMs) {
  const buckets = /* @__PURE__ */ new Map();
  return (req, res, next) => {
    const ip = (req.ip || req.socket.remoteAddress || "unknown").slice(0, 64);
    const now = Date.now();
    const bucket = buckets.get(ip) ?? { timestamps: [] };
    bucket.timestamps = bucket.timestamps.filter((t) => now - t < windowMs);
    if (bucket.timestamps.length >= maxRequests) {
      res.status(429).json({
        error: "\u0648\u0635\u0644\u062A \u0644\u0644\u062D\u062F \u0627\u0644\u0645\u0633\u0645\u0648\u062D \u0645\u0646 \u0627\u0644\u0637\u0644\u0628\u0627\u062A \u0641\u064A \u0627\u0644\u062F\u0642\u064A\u0642\u0629. \u0627\u0633\u062A\u0646\u0649 \u0634\u0648\u064A\u0629 \u0648\u062C\u0631\u0628 \u062A\u0627\u0646\u064A.",
        code: "RATE_LIMITED"
      });
      return;
    }
    bucket.timestamps.push(now);
    buckets.set(ip, bucket);
    if (buckets.size > 500) {
      for (const [k, v] of buckets) {
        if (v.timestamps.every((t) => now - t >= windowMs)) {
          buckets.delete(k);
        }
      }
    }
    next();
  };
}
function normalizeExpression(raw) {
  if (typeof raw !== "string") return "normal";
  const cleaned = raw.trim().toLowerCase();
  return ALLOWED_EXPRESSIONS.includes(cleaned) ? cleaned : "normal";
}
function stripControlChars(input) {
  return input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}
function sanitizeLogText(input) {
  const secrets = [
    getGeminiKey(),
    process.env.OPENAI_API_KEY || "",
    process.env.ELEVENLABS_API_KEY || "",
    process.env.AZURE_SPEECH_KEY || "",
    process.env.GROQ_API_KEY || "",
    process.env.OPENROUTER_API_KEY || ""
  ].filter((s) => s.length > 6);
  return redactSecrets(String(input ?? ""), secrets).replace(/[\r\n]+/g, " ").slice(0, 260);
}
function parseRetryAfterSec2(err, rawMessage) {
  if (err && typeof err === "object") {
    const rec = err;
    const headers = rec.headers ?? rec.response?.headers;
    const rawHeader = headers && typeof headers.get === "function" ? headers.get("retry-after") : headers && typeof headers === "object" ? headers["retry-after"] ?? headers["Retry-After"] : null;
    if (rawHeader) {
      const n = Number(rawHeader);
      if (Number.isFinite(n) && n > 0) return Math.ceil(n);
    }
  }
  const msgMatch = rawMessage.match(/retry\s+in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i);
  if (msgMatch && (msgMatch[1] || msgMatch[2] || msgMatch[3])) {
    const h = Number(msgMatch[1] || 0);
    const m = Number(msgMatch[2] || 0);
    const s = Number(msgMatch[3] || 0);
    const total = Math.ceil(h * 3600 + m * 60 + s);
    if (total > 0) return total;
  }
  return null;
}
function mapGeminiError(err, opts = {}) {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const detail = sanitizeLogText(rawMessage);
  const lower = rawMessage.toLowerCase();
  const explicitStatus = err && typeof err === "object" && "statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : err && typeof err === "object" && "status" in err && typeof err.status === "number" ? err.status : 0;
  if (opts.clientAborted) {
    return {
      status: 499,
      code: "CLIENT_ABORT",
      message: "\u062A\u0645 \u0625\u0644\u063A\u0627\u0621 \u0627\u0644\u0637\u0644\u0628 \u0628\u0646\u0627\u0621\u064B \u0639\u0644\u0649 \u0645\u0642\u0627\u0637\u0639\u0629 \u0627\u0644\u0645\u0633\u062A\u062E\u062F\u0645.",
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: false,
      retryAfterSec: null,
      detail
    };
  }
  if (explicitStatus === 401 || lower.includes("api_key_invalid") || lower.includes("unauthenticated") || lower.includes("unauthorized")) {
    return {
      status: 401,
      code: "AUTH_UNAUTHORIZED",
      message: "\u0645\u0641\u062A\u0627\u062D Gemini API \u063A\u064A\u0631 \u0635\u0627\u0644\u062D \u0623\u0648 \u063A\u064A\u0631 \u0645\u0635\u0631\u062D \u0628\u0647 (401). \u0627\u062A\u0623\u0643\u062F \u0645\u0646 \u0625\u0639\u062F\u0627\u062F\u0647 \u0641\u064A \u0644\u0648\u062D\u0629 Settings > Secrets.",
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: false,
      retryAfterSec: null,
      detail
    };
  }
  if (explicitStatus === 403 || lower.includes("permission_denied") || lower.includes("forbidden")) {
    return {
      status: 403,
      code: "AUTH_FORBIDDEN",
      message: "\u0645\u0641\u062A\u0627\u062D Gemini API \u0644\u0627 \u064A\u0645\u0644\u0643 \u0635\u0644\u0627\u062D\u064A\u0629 \u0627\u0644\u0648\u0635\u0648\u0644 \u0644\u0644\u062E\u062F\u0645\u0629 \u0623\u0648 \u0627\u0644\u0645\u0648\u062F\u064A\u0644 \u0627\u0644\u0645\u0637\u0644\u0648\u0628 (403).",
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: false,
      retryAfterSec: null,
      detail
    };
  }
  if (explicitStatus === 429 || lower.includes("resource_exhausted") || lower.includes("too_many_requests") || lower.includes("rate limit") || lower.includes("quota")) {
    const retryAfterSec = parseRetryAfterSec2(err, rawMessage);
    const explicitPerMinute = lower.includes("per minute") || lower.includes("requests_per_minute") || lower.includes("rpm");
    const explicitPerDay = lower.includes("requests per day") || lower.includes("requests_per_day") || lower.includes("perday") || lower.includes("insufficient_quota") || lower.includes("exceeded your current quota") || !explicitPerMinute && lower.includes("per day");
    const isDaily = explicitPerDay || retryAfterSec !== null && retryAfterSec > 300 && !explicitPerMinute;
    const prefix = opts.isTts ? "TTS" : "AI";
    return {
      status: 429,
      code: isDaily ? `${prefix}_DAILY_QUOTA` : `${prefix}_RATE_LIMITED`,
      message: isDaily ? "\u062A\u0645 \u0627\u0633\u062A\u0646\u0641\u0627\u062F \u0627\u0644\u062D\u0635\u0629 \u0627\u0644\u064A\u0648\u0645\u064A\u0629 \u0644\u0644\u0645\u0648\u062F\u064A\u0644 \u062D\u0627\u0644\u064A\u0627\u064B (429)." : "\u062A\u0645 \u062A\u062C\u0627\u0648\u0632 \u062D\u062F \u0627\u0644\u0637\u0644\u0628\u0627\u062A \u0641\u064A \u0627\u0644\u062F\u0642\u064A\u0642\u0629 \u0645\u0624\u0642\u062A\u0627\u064B (429).",
      isRateLimit: true,
      isDailyQuota: isDaily,
      isTransient: true,
      retryAfterSec,
      detail
    };
  }
  if (explicitStatus === 404 || lower.includes("not_found") || lower.includes("model not found")) {
    return {
      status: 404,
      code: "MODEL_NOT_FOUND",
      message: "\u0627\u0644\u0645\u0648\u062F\u064A\u0644 \u0627\u0644\u0645\u0637\u0644\u0648\u0628 \u063A\u064A\u0631 \u0645\u062A\u0627\u062D \u0639\u0644\u0649 \u0646\u0642\u0637\u0629 API \u0627\u0644\u062D\u0627\u0644\u064A\u0629 (404).",
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: true,
      retryAfterSec: null,
      detail
    };
  }
  if (opts.didTimeout || explicitStatus === 504 || lower.includes("tts_timeout") || lower.includes("chat_timeout") || lower.includes("timed out") || lower.includes("timeout")) {
    return {
      status: 504,
      code: "UPSTREAM_TIMEOUT",
      message: "\u0627\u0646\u062A\u0647\u062A \u0645\u0647\u0644\u0629 \u0627\u0644\u0631\u062F \u0645\u0646 \u0627\u0644\u062E\u0627\u062F\u0645 (504). \u062A\u0642\u062F\u0631 \u062A\u0639\u064A\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629.",
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: true,
      retryAfterSec: null,
      detail
    };
  }
  if (explicitStatus === 503 || lower.includes("503") || lower.includes("service unavailable") || lower.includes("overloaded")) {
    return {
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      message: "\u0627\u0644\u062E\u062F\u0645\u0629 \u063A\u064A\u0631 \u0645\u062A\u0627\u062D\u0629 \u0645\u0624\u0642\u062A\u0627\u064B (503). \u062A\u0642\u062F\u0631 \u062A\u062C\u0631\u0628 \u062A\u0627\u0646\u064A \u0628\u0639\u062F \u0634\u0648\u064A\u0629.",
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: true,
      retryAfterSec: null,
      detail
    };
  }
  if (explicitStatus >= 500 && explicitStatus <= 599) {
    return {
      status: explicitStatus,
      code: "SERVER_ERROR",
      message: `\u062D\u062F\u062B \u062E\u0637\u0623 \u062F\u0627\u062E\u0644\u064A \u0645\u0646 \u062E\u0627\u062F\u0645 Gemini (${explicitStatus}). \u062A\u0642\u062F\u0631 \u062A\u0639\u064A\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629.`,
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: true,
      retryAfterSec: null,
      detail
    };
  }
  return {
    status: 502,
    code: "UPSTREAM_ERROR",
    message: opts.isTts ? "\u062D\u0635\u0644 \u062E\u0637\u0623 \u0641\u064A \u0627\u0644\u0627\u062A\u0635\u0627\u0644 \u0628\u062E\u062F\u0645\u0629 \u0627\u0644\u0635\u0648\u062A \u0627\u0644\u0639\u0635\u0628\u064A. \u062A\u0642\u062F\u0631 \u062A\u0639\u064A\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629." : "\u062D\u0635\u0644 \u062E\u0637\u0623 \u0641\u064A \u0627\u0644\u0627\u062A\u0635\u0627\u0644 \u0628\u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A. \u0633\u0624\u0627\u0644\u0643 \u0645\u062D\u0641\u0648\u0638 \u0648\u062A\u0642\u062F\u0631 \u062A\u0639\u064A\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629.",
    isRateLimit: false,
    isDailyQuota: false,
    isTransient: true,
    retryAfterSec: null,
    detail
  };
}
function validateChatRequest(body) {
  if (!body || typeof body !== "object") {
    return { ok: false, status: 400, error: "\u0627\u0644\u0637\u0644\u0628 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D." };
  }
  const b = body;
  if (typeof b.message !== "string") {
    return { ok: false, status: 400, error: "\u0627\u0644\u0631\u0633\u0627\u0644\u0629 \u0644\u0627\u0632\u0645 \u062A\u0643\u0648\u0646 \u0646\u0635." };
  }
  const message = stripControlChars(b.message).trim();
  if (!message) {
    return { ok: false, status: 400, error: "\u0645\u0646 \u0641\u0636\u0644\u0643 \u0627\u0643\u062A\u0628 \u0623\u0648 \u0642\u0648\u0644 \u0631\u0633\u0627\u0644\u0629 \u0627\u0644\u0623\u0648\u0644." };
  }
  if (message.length > MAX_MESSAGE_LEN) {
    return { ok: false, status: 400, error: `\u0627\u0644\u0631\u0633\u0627\u0644\u0629 \u0637\u0648\u064A\u0644\u0629 \u0623\u0648\u064A. \u0627\u0644\u062D\u062F \u0627\u0644\u0623\u0642\u0635\u0649 ${MAX_MESSAGE_LEN} \u062D\u0631\u0641.` };
  }
  const language = typeof b.language === "string" && ALLOWED_LANGUAGES.includes(b.language) ? b.language : "ar-EG";
  const routing = classifyQuestionComplexity(message);
  const safeHistory = [];
  if (Array.isArray(b.history)) {
    const sliceLimit = Math.min(MAX_HISTORY_TURNS, routing.maxHistoryTurns);
    const charLimit = routing.maxHistoryChars;
    for (const item of b.history.slice(-sliceLimit)) {
      if (item && typeof item === "object" && (item.role === "user" || item.role === "assistant") && typeof item.text === "string") {
        const text = stripControlChars(item.text).replace(/[ \t\f\v]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, charLimit);
        const role = item.role;
        if (text) {
          const prev = safeHistory[safeHistory.length - 1];
          if (prev && prev.role === role && prev.text === text) {
            continue;
          }
          safeHistory.push({ role, text });
        }
      }
    }
  }
  return { ok: true, message, language, safeHistory, routing };
}
function buildTurnInput(safeHistory, message) {
  return [
    ...safeHistory.map(
      (turn) => turn.role === "user" ? { type: "user_input", content: [{ type: "text", text: turn.text }] } : { type: "model_output", content: [{ type: "text", text: turn.text }] }
    ),
    { type: "user_input", content: [{ type: "text", text: message }] }
  ];
}
function writeSseEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}
data: ${JSON.stringify(data)}

`);
}
function raceWithTimeout(promise, timeoutMs, label) {
  promise.catch(() => void 0);
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}_TIMEOUT`)), timeoutMs);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
function computeStreamThroughput(replyText, firstTokenMs, totalMs) {
  const chars = replyText.length;
  const approxTokens = chars / 3.6;
  const totalSec = Math.max(0.05, totalMs / 1e3);
  const genSec = Math.max(0.05, (totalMs - firstTokenMs) / 1e3);
  return {
    charsPerSec: Math.round(chars / totalSec),
    approxTokensPerSec: Number((approxTokens / genSec).toFixed(1))
  };
}
function createApiApp(options = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  const clientFactory = options.clientFactory ?? defaultClientFactory;
  const runtimeEnv = options.env ?? process.env;
  const providerConfig = loadProviderConfig(runtimeEnv);
  const primaryModel = options.primaryModel ?? CHAT_MODEL;
  const backupModel = options.backupModel ?? BACKUP_CHAT_MODEL;
  const chatStreamIdleTimeoutMs = options.chatStreamIdleTimeoutMs ?? CHAT_STREAM_IDLE_TIMEOUT_MS;
  const ttsModel = options.ttsModel ?? TTS_MODEL;
  const backupTtsModel = options.backupTtsModel !== void 0 ? options.backupTtsModel : options.ttsModel !== void 0 ? "" : TTS_BACKUP_MODEL;
  const configuredTtsModels = [ttsModel, backupTtsModel].filter(
    (m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx
  );
  const chatTimeoutMs = options.chatTimeoutMs ?? CHAT_TIMEOUT_MS;
  const ttsTimeoutMs = options.ttsTimeoutMs ?? TTS_TIMEOUT_MS;
  const nowFn = options.now ?? (() => Date.now());
  const externalTtsFetch = options.externalTtsFetch ?? fetch;
  const getOpenAiKey = () => {
    const raw = options.openaiApiKey !== void 0 ? options.openaiApiKey : runtimeEnv.OPENAI_API_KEY || process.env.OPENAI_API_KEY || "";
    const trimmed = raw.trim();
    return trimmed && trimmed !== "MY_OPENAI_API_KEY" ? trimmed : "";
  };
  const isExternalTtsConfigured = () => Boolean(getOpenAiKey());
  const isElevenLabsConfigured = () => Boolean(providerConfig.elevenlabsApiKey && providerConfig.elevenlabsVoiceId);
  const isAzureTtsConfigured = () => Boolean(providerConfig.azureSpeechKey && providerConfig.azureSpeechRegion);
  const isClonedTtsConfigured = () => Boolean(isSafeEndpointUrl(providerConfig.clonedTtsUrl) && providerConfig.voiceRefAudioId);
  const voiceIdentityProfile = buildVoiceIdentityProfile({
    referenceAudioId: providerConfig.voiceRefAudioId,
    strictIdentity: providerConfig.strictVoiceIdentity
  });
  const isTtsProviderConfigured = (provider) => {
    switch (provider) {
      case "gemini":
        return Boolean(clientFactory());
      case "cloned":
        return isClonedTtsConfigured();
      case "elevenlabs":
        return isElevenLabsConfigured();
      case "azure":
        return isAzureTtsConfigured();
      case "openai":
        return isExternalTtsConfigured();
    }
  };
  const getTtsFallbackOrder = () => {
    const order = [...providerConfig.ttsFallbackOrder];
    if (!providerConfig.ttsFallbackOrderExplicit && providerConfig.ttsProvider === "gemini" && isClonedTtsConfigured() && !order.includes("cloned")) {
      order.push("cloned");
    }
    if (!providerConfig.ttsFallbackOrderExplicit && providerConfig.ttsProvider === "gemini" && isExternalTtsConfigured() && !order.includes("openai")) {
      order.push("openai");
    }
    return order;
  };
  const evaluateRuntimeProviderIdentity = (provider) => {
    const order = getTtsFallbackOrder();
    const isSingleExplicitPrimary = order.length === 1 && providerConfig.ttsProvider === provider && provider !== "gemini";
    return evaluateProviderIdentity({
      provider,
      isSingleExplicitPrimary,
      strictVoiceIdentity: providerConfig.strictVoiceIdentity,
      referenceAudioConfigured: Boolean(providerConfig.voiceRefAudioId),
      elevenlabsVoiceIdConfigured: Boolean(providerConfig.elevenlabsVoiceId),
      minSimilarityThreshold: voiceIdentityProfile.minSimilarityThreshold
    });
  };
  const getTtsProviderStateKey = (provider) => {
    if (provider === "openai") return "openai-tts";
    return provider;
  };
  const isProviderRetryAllowed = (provider, opts = {}) => {
    if (!isTtsProviderConfigured(provider)) return false;
    if (provider === "gemini") {
      return getCandidateTtsModels(opts).length > 0;
    }
    const st = getTtsModelState(getTtsProviderStateKey(provider));
    clearExpiredTtsState(st);
    if (st.dailyQuotaExhausted) return false;
    if (getRemainingCooldownSec(st.cooldownUntil) === 0) return true;
    if (opts.forceRetry) {
      const lastErrAge = st.lastError ? nowFn() - st.lastError.at : Number.POSITIVE_INFINITY;
      return lastErrAge >= FORCE_RETRY_MIN_GAP_MS;
    }
    return false;
  };
  const mapVoiceToOpenAi = (voice) => {
    switch (voice) {
      case "Charon":
        return "onyx";
      case "Fenrir":
        return "echo";
      case "Kore":
        return "nova";
      case "Zephyr":
        return "sage";
      default:
        return "ash";
    }
  };
  const modelCooldowns = /* @__PURE__ */ new Map();
  const createEmptyTtsState = () => ({
    cooldownUntil: 0,
    dailyQuotaExhausted: false,
    retryAfterKnown: false,
    retryAt: null,
    cooldownReason: null,
    cooldownCode: null,
    lastError: null,
    verified: false,
    lastFirstAudioMs: null,
    lastTotalMs: null,
    lastBytes: null,
    lastVerifiedAt: null
  });
  const ttsStates = /* @__PURE__ */ new Map();
  const externalTtsState = createEmptyTtsState();
  const elevenlabsTtsState = createEmptyTtsState();
  const azureTtsState = createEmptyTtsState();
  const clonedTtsState = createEmptyTtsState();
  const clearExpiredTtsState = (st) => {
    if (Number.isFinite(st.cooldownUntil) && st.cooldownUntil > 0 && nowFn() >= st.cooldownUntil) {
      st.cooldownUntil = 0;
      st.dailyQuotaExhausted = false;
      st.retryAfterKnown = false;
      st.retryAt = null;
      st.cooldownReason = null;
      st.cooldownCode = null;
    }
  };
  const getTtsModelState = (model) => {
    if (model === "openai-tts") {
      clearExpiredTtsState(externalTtsState);
      return externalTtsState;
    }
    if (model === "elevenlabs") {
      clearExpiredTtsState(elevenlabsTtsState);
      return elevenlabsTtsState;
    }
    if (model === "azure") {
      clearExpiredTtsState(azureTtsState);
      return azureTtsState;
    }
    if (model === "cloned") {
      clearExpiredTtsState(clonedTtsState);
      return clonedTtsState;
    }
    let st = ttsStates.get(model);
    if (!st) {
      st = createEmptyTtsState();
      ttsStates.set(model, st);
    }
    clearExpiredTtsState(st);
    return st;
  };
  let lastSuccessfulTtsModel = null;
  let lastTtsError = null;
  const ttsCache = /* @__PURE__ */ new Map();
  function getRemainingCooldownSec(until) {
    if (!Number.isFinite(until) || until <= 0) return 0;
    return Math.max(0, Math.ceil((until - nowFn()) / 1e3));
  }
  function isTtsStateBlocked(st) {
    clearExpiredTtsState(st);
    return st.dailyQuotaExhausted || getRemainingCooldownSec(st.cooldownUntil) > 0;
  }
  function canTryExternalTts(opts = {}) {
    if (!isExternalTtsConfigured()) return false;
    clearExpiredTtsState(externalTtsState);
    if (externalTtsState.dailyQuotaExhausted) return false;
    if (getRemainingCooldownSec(externalTtsState.cooldownUntil) === 0) return true;
    if (opts.forceRetry) {
      const lastErrAge = externalTtsState.lastError ? nowFn() - externalTtsState.lastError.at : Number.POSITIVE_INFINITY;
      return lastErrAge >= FORCE_RETRY_MIN_GAP_MS;
    }
    return false;
  }
  function getCandidateTtsModels(opts = {}) {
    const now = nowFn();
    const ready = configuredTtsModels.filter((m) => !isTtsStateBlocked(getTtsModelState(m)));
    if (ready.length > 0) return ready;
    if (opts.forceRetry && configuredTtsModels.length > 0) {
      const nonDailyCandidates = configuredTtsModels.filter((m) => !getTtsModelState(m).dailyQuotaExhausted);
      if (nonDailyCandidates.length === 0) return [];
      const target = backupTtsModel && nonDailyCandidates.includes(backupTtsModel) ? backupTtsModel : nonDailyCandidates[nonDailyCandidates.length - 1];
      const st = getTtsModelState(target);
      const lastErrAge = st.lastError ? now - st.lastError.at : Number.POSITIVE_INFINITY;
      if (lastErrAge >= FORCE_RETRY_MIN_GAP_MS) {
        return [target];
      }
    }
    return [];
  }
  function formatDurationCompactAr(sec) {
    if (sec >= 3600) {
      const h = Math.floor(sec / 3600);
      const m = Math.floor(sec % 3600 / 60);
      return m > 0 ? `${h}\u0633 ${m}\u062F` : `${h}\u0633`;
    }
    if (sec >= 60) {
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return s > 0 ? `${m}\u062F ${s}\u062B` : `${m}\u062F`;
    }
    return `${sec}\u062B`;
  }
  function buildDualFailureSummary(attempts) {
    if (attempts.length === 0) {
      return "\u0643\u0644 \u0645\u062D\u0631\u0643\u0627\u062A \u0627\u0644\u0635\u0648\u062A \u063A\u064A\u0631 \u0645\u062A\u0627\u062D\u0629 \u062D\u0627\u0644\u064A\u0627\u064B. \u0627\u0644\u0631\u062F \u0627\u0644\u0646\u0635\u064A \u0634\u063A\u0627\u0644 \u062A\u0645\u0627\u0645.";
    }
    return attempts.map((a) => `${a.model}: HTTP ${a.httpStatus} (${a.code}) \u2014 ${a.reason}`).join(" | ");
  }
  function buildSkippedAttempt(model, role) {
    const st = getTtsModelState(model);
    const cdSec = getRemainingCooldownSec(st.cooldownUntil);
    const waitNote = st.dailyQuotaExhausted ? st.retryAfterKnown && cdSec > 0 ? ` (\u0625\u0639\u0627\u062F\u0629 \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629 \u0628\u0639\u062F ${formatDurationCompactAr(cdSec)})` : " (\u0645\u0648\u0639\u062F \u0627\u0644\u062A\u062C\u062F\u062F \u063A\u064A\u0631 \u0645\u062D\u062F\u062F \u0645\u0646 \u0627\u0644\u0645\u0632\u0648\u062F)" : cdSec > 0 ? ` (\u0645\u062A\u0628\u0642\u064A ${cdSec}\u062B)` : "";
    return {
      model: model === "openai-tts" ? OPENAI_TTS_MODEL : model,
      role: role ?? (model === "openai-tts" ? "external" : model === ttsModel ? "primary" : "backup"),
      httpStatus: st.lastError?.status ?? 429,
      code: st.cooldownCode ?? st.lastError?.code ?? "TTS_COOLDOWN",
      reason: `${st.cooldownReason || st.lastError?.message || "\u063A\u064A\u0631 \u0645\u062A\u0627\u062D \u062D\u0627\u0644\u064A\u0627\u064B"}${waitNote}`,
      headersMs: null,
      firstAudioMs: null,
      durationMs: 0,
      bytes: 0,
      switchedReason: null
    };
  }
  function getTtsCooldownState() {
    const candidates = getCandidateTtsModels();
    if (candidates.length > 0) {
      return {
        active: false,
        dailyQuotaExhausted: false,
        retryAfterKnown: false,
        retryAt: null,
        remainingSec: 0,
        until: null,
        reason: null,
        code: null
      };
    }
    const targetModel = backupTtsModel && configuredTtsModels.includes(backupTtsModel) && backupTtsModel || configuredTtsModels[configuredTtsModels.length - 1] || ttsModel;
    const st = getTtsModelState(targetModel);
    const remainingSec = getRemainingCooldownSec(st.cooldownUntil);
    const allDailyExhausted = configuredTtsModels.every((m) => getTtsModelState(m).dailyQuotaExhausted);
    const active = allDailyExhausted || remainingSec > 0;
    const attempts = configuredTtsModels.map((m) => buildSkippedAttempt(m));
    const retryAfterKnown = st.retryAfterKnown && st.retryAt !== null && remainingSec > 0;
    return {
      active,
      dailyQuotaExhausted: allDailyExhausted,
      retryAfterKnown,
      retryAt: retryAfterKnown ? st.retryAt : null,
      remainingSec: retryAfterKnown || !allDailyExhausted && remainingSec > 0 ? remainingSec : 0,
      until: retryAfterKnown ? st.retryAt : !allDailyExhausted && remainingSec > 0 ? st.cooldownUntil : null,
      reason: active ? buildDualFailureSummary(attempts) : null,
      code: active ? st.cooldownCode : null
    };
  }
  function recordTtsModelFailure(model, mapped) {
    if (mapped.code === "CLIENT_ABORT") return;
    const st = getTtsModelState(model);
    const now = nowFn();
    st.lastError = {
      status: mapped.status,
      code: mapped.code,
      message: mapped.message,
      at: now
    };
    lastTtsError = { ...st.lastError, model: model === "openai-tts" ? OPENAI_TTS_MODEL : model };
    if (mapped.isRateLimit || mapped.status === 503 || mapped.status === 504) {
      if (mapped.isDailyQuota) {
        st.dailyQuotaExhausted = true;
        if (mapped.retryAfterSec !== null && mapped.retryAfterSec > 0) {
          const duration = Math.min(MAX_RETRY_AFTER_MS, mapped.retryAfterSec * 1e3);
          st.retryAfterKnown = true;
          st.cooldownUntil = now + duration;
          st.retryAt = st.cooldownUntil;
        } else {
          st.retryAfterKnown = false;
          st.cooldownUntil = Number.POSITIVE_INFINITY;
          st.retryAt = null;
        }
      } else {
        st.dailyQuotaExhausted = false;
        const hasRetry = mapped.retryAfterSec !== null && mapped.retryAfterSec > 0;
        const duration = hasRetry ? Math.min(9e4, Math.max(15e3, mapped.retryAfterSec * 1e3)) : TRANSIENT_COOLDOWN_MS;
        st.retryAfterKnown = hasRetry;
        st.cooldownUntil = now + duration;
        st.retryAt = st.cooldownUntil;
      }
      st.cooldownReason = mapped.message;
      st.cooldownCode = mapped.code;
    }
  }
  function recordTtsModelSuccess(model, stats) {
    const st = getTtsModelState(model);
    st.verified = true;
    st.lastFirstAudioMs = stats.firstAudioMs;
    st.lastTotalMs = stats.totalMs;
    st.lastBytes = stats.bytes;
    st.lastVerifiedAt = nowFn();
    st.lastError = null;
    st.dailyQuotaExhausted = false;
    st.retryAfterKnown = false;
    st.retryAt = null;
    st.cooldownUntil = 0;
    st.cooldownReason = null;
    st.cooldownCode = null;
    lastSuccessfulTtsModel = model === "openai-tts" ? OPENAI_TTS_MODEL : model;
    lastTtsError = null;
  }
  async function synthesizeExternalOpenAiTts(params) {
    const apiKey = getOpenAiKey();
    const attemptStart = performance.now();
    let headersMs = null;
    let didTimeout = false;
    const ctrl = new AbortController();
    const onOuterAbort = () => ctrl.abort("CLIENT_ABORT");
    params.signal?.addEventListener("abort", onOuterAbort, { once: true });
    const timer = setTimeout(() => {
      didTimeout = true;
      ctrl.abort("TTS_TIMEOUT");
    }, ttsTimeoutMs);
    try {
      const style = getSpeechStyleForExpression(params.expression, params.language);
      const resp = await externalTtsFetch("https://api.openai.com/v1/audio/speech", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: OPENAI_TTS_MODEL,
          voice: mapVoiceToOpenAi(params.voice),
          input: params.text,
          instructions: style,
          response_format: "pcm"
        }),
        signal: ctrl.signal
      });
      headersMs = Math.round(performance.now() - attemptStart);
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        const retryHeader = resp.headers.get("retry-after");
        const errObj = Object.assign(new Error(errBody || `HTTP ${resp.status}`), {
          statusCode: resp.status,
          headers: retryHeader ? { "retry-after": retryHeader } : void 0
        });
        const mapped = mapGeminiError(errObj, { isTts: true });
        if (mapped.code === "AUTH_UNAUTHORIZED") {
          mapped.message = "\u0645\u0641\u062A\u0627\u062D OPENAI_API_KEY \u063A\u064A\u0631 \u0635\u0627\u0644\u062D \u0623\u0648 \u063A\u064A\u0631 \u0645\u0635\u0631\u062D \u0628\u0647 (401).";
        } else if (mapped.code === "AUTH_FORBIDDEN") {
          mapped.message = "\u0645\u0641\u062A\u0627\u062D OPENAI_API_KEY \u0644\u0627 \u064A\u0645\u0644\u0643 \u0635\u0644\u0627\u062D\u064A\u0629 \u0627\u0644\u0648\u0635\u0648\u0644 \u0644\u062E\u062F\u0645\u0629 TTS (403).";
        }
        return { ok: false, mapped, headersMs, totalMs: Math.round(performance.now() - attemptStart) };
      }
      const raw = Buffer.from(await resp.arrayBuffer());
      const aligned = raw.length % 2 === 0 ? raw : raw.subarray(0, raw.length - 1);
      const totalMs = Math.round(performance.now() - attemptStart);
      if (aligned.length <= 0) {
        return {
          ok: false,
          mapped: {
            status: 502,
            code: "EMPTY_AUDIO",
            message: "\u0644\u0645 \u064A\u0631\u062C\u0639 OpenAI TTS \u0623\u064A \u0628\u064A\u0627\u0646\u0627\u062A \u0635\u0648\u062A\u064A\u0629 (EMPTY_AUDIO).",
            isRateLimit: false,
            isDailyQuota: false,
            isTransient: true,
            retryAfterSec: null,
            detail: "empty external pcm"
          },
          headersMs,
          totalMs
        };
      }
      return { ok: true, pcmBuffer: aligned, headersMs, totalMs, model: OPENAI_TTS_MODEL };
    } catch (err) {
      const totalMs = Math.round(performance.now() - attemptStart);
      const clientAborted = Boolean(params.signal?.aborted) && !didTimeout;
      const mapped = mapGeminiError(err, { isTts: true, didTimeout, clientAborted });
      return { ok: false, mapped, headersMs, totalMs };
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onOuterAbort);
    }
  }
  function isModelOnCooldown(model) {
    return nowFn() < (modelCooldowns.get(model) ?? 0);
  }
  function markModelCooldown(model, mapped) {
    if (!mapped.isRateLimit && mapped.status !== 503 && mapped.status !== 504) return;
    const duration = mapped.isDailyQuota ? QUOTA_COOLDOWN_MS : TRANSIENT_COOLDOWN_MS;
    modelCooldowns.set(model, nowFn() + duration);
  }
  function getCachedTts(key) {
    const hit = ttsCache.get(key);
    if (!hit) return null;
    ttsCache.delete(key);
    ttsCache.set(key, hit);
    return hit;
  }
  function setCachedTts(key, entry) {
    if (ttsCache.has(key)) ttsCache.delete(key);
    ttsCache.set(key, entry);
    while (ttsCache.size > MAX_TTS_CACHE) {
      const oldest = ttsCache.keys().next().value;
      if (oldest) ttsCache.delete(oldest);
      else break;
    }
  }
  function mapStateToReport(model, st, configured) {
    clearExpiredTtsState(st);
    const cdSec = getRemainingCooldownSec(st.cooldownUntil);
    const status = !configured ? "not_configured" : st.dailyQuotaExhausted ? "exhausted" : cdSec > 0 ? "cooldown" : st.verified ? "ready" : st.lastError ? "error" : "unverified";
    return {
      model,
      status,
      verified: st.verified,
      dailyQuotaExhausted: st.dailyQuotaExhausted,
      retryAfterKnown: st.retryAfterKnown,
      retryAt: st.retryAfterKnown ? st.retryAt : null,
      cooldownRemainingSec: st.retryAfterKnown || cdSec > 0 ? cdSec : 0,
      reason: st.dailyQuotaExhausted || cdSec > 0 ? st.cooldownReason : st.lastError?.message ?? null,
      code: st.dailyQuotaExhausted || cdSec > 0 ? st.cooldownCode : st.lastError?.code ?? null,
      lastFirstAudioMs: st.lastFirstAudioMs,
      lastTotalMs: st.lastTotalMs,
      lastBytes: st.lastBytes,
      lastVerifiedAt: st.lastVerifiedAt
    };
  }
  function buildFallbackStatus() {
    const hasGemini = Boolean(clientFactory());
    const hasExternal = isExternalTtsConfigured();
    const hasBackupConfigured = Boolean(backupModel && backupModel !== primaryModel);
    const primaryRemaining = getRemainingCooldownSec(modelCooldowns.get(primaryModel) ?? 0);
    const backupRemaining = getRemainingCooldownSec(modelCooldowns.get(backupModel) ?? 0);
    const ttsOverallCooldown = getTtsCooldownState();
    const ttsModelReports = configuredTtsModels.map((m) => {
      const report = mapStateToReport(m, getTtsModelState(m), hasGemini);
      return hasGemini ? report : { ...report, status: "missing_key" };
    });
    const extReportBase = mapStateToReport(OPENAI_TTS_MODEL, externalTtsState, hasExternal);
    const externalTts = {
      provider: "openai-tts",
      configured: hasExternal,
      ...extReportBase,
      reason: hasExternal ? extReportBase.reason : "\u0644\u0627 \u064A\u0648\u062C\u062F \u0645\u0641\u062A\u0627\u062D \u0645\u0633\u062A\u0642\u0644 \u0645\u064F\u0639\u062F\u0651 (OPENAI_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637)."
    };
    const anyVerifiedReady = ttsModelReports.some((r) => r.status === "ready");
    const anyGeminiAvailable = ttsModelReports.some((r) => r.status === "ready" || r.status === "unverified");
    const activeReport = lastSuccessfulTtsModel && ttsModelReports.find((r) => r.model === lastSuccessfulTtsModel && r.status === "ready") || ttsModelReports.find((r) => r.status === "ready") || ttsModelReports.find((r) => r.status === "unverified") || ttsModelReports[0];
    const overallTtsStatus = !hasGemini ? "missing_key" : anyVerifiedReady ? "ready" : ttsOverallCooldown.dailyQuotaExhausted ? "exhausted" : ttsOverallCooldown.active ? "cooldown" : anyGeminiAvailable ? "unverified" : "error";
    const hasElevenLabs = Boolean(providerConfig.elevenlabsApiKey && providerConfig.elevenlabsVoiceId);
    const elevenReportBase = mapStateToReport(
      providerConfig.elevenlabsModelId,
      elevenlabsTtsState,
      hasElevenLabs
    );
    const elevenlabsTts = {
      provider: "elevenlabs",
      configured: hasElevenLabs,
      ...elevenReportBase,
      reason: hasElevenLabs ? elevenReportBase.reason : "ElevenLabs \u063A\u064A\u0631 \u0645\u064F\u0641\u0639\u0651\u0644 (ELEVENLABS_API_KEY / ELEVENLABS_VOICE_ID \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637)."
    };
    const hasAzure = Boolean(providerConfig.azureSpeechKey && providerConfig.azureSpeechRegion);
    const azureReportBase = mapStateToReport(
      providerConfig.azureVoiceArMale,
      azureTtsState,
      hasAzure
    );
    const azureTts = {
      provider: "azure",
      configured: hasAzure,
      ...azureReportBase,
      reason: hasAzure ? azureReportBase.reason : "Azure Speech \u063A\u064A\u0631 \u0645\u064F\u0641\u0639\u0651\u0644 (AZURE_SPEECH_KEY / AZURE_SPEECH_REGION \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637)."
    };
    const hasGroqStt = Boolean(providerConfig.groqApiKey);
    const groqStt = {
      provider: "groq-whisper",
      configured: hasGroqStt,
      model: providerConfig.groqSttModel,
      status: hasGroqStt ? "ready" : "not_configured"
    };
    const externalUsable = hasExternal && !externalTts.dailyQuotaExhausted && externalTts.status !== "cooldown" && externalTts.status !== "error";
    const elevenUsable = providerConfig.ttsProvider === "elevenlabs" && hasElevenLabs && !elevenlabsTts.dailyQuotaExhausted && elevenlabsTts.status !== "cooldown" && elevenlabsTts.status !== "error";
    const azureUsable = providerConfig.ttsProvider === "azure" && hasAzure && !azureTts.dailyQuotaExhausted && azureTts.status !== "cooldown" && azureTts.status !== "error";
    const allVoiceEnginesExhausted = (() => {
      const order = getTtsFallbackOrder();
      for (const p of order) {
        if (!isTtsProviderConfigured(p)) continue;
        if (p === "gemini" && anyGeminiAvailable) return false;
        if (p === "openai" && externalUsable) return false;
        if (p === "elevenlabs" && hasElevenLabs && !elevenlabsTts.dailyQuotaExhausted && elevenlabsTts.status !== "cooldown" && elevenlabsTts.status !== "error") {
          return false;
        }
        if (p === "azure" && hasAzure && !azureTts.dailyQuotaExhausted && azureTts.status !== "cooldown" && azureTts.status !== "error") {
          if (evaluateRuntimeProviderIdentity("azure").eligible) return false;
        }
        if (p === "cloned" && isClonedTtsConfigured()) {
          const cst = getTtsModelState("cloned");
          if (!isTtsStateBlocked(cst) && evaluateRuntimeProviderIdentity("cloned").eligible) return false;
        }
      }
      return true;
    })();
    const hasCloned = isClonedTtsConfigured();
    const clonedReportBase = mapStateToReport(
      providerConfig.clonedTtsModel,
      clonedTtsState,
      hasCloned
    );
    const clonedTts = {
      provider: "cloned",
      configured: hasCloned,
      ...clonedReportBase,
      reason: hasCloned ? clonedReportBase.reason : "\u062E\u0627\u062F\u0645 \u0627\u0644\u0627\u0633\u062A\u0646\u0633\u0627\u062E \u0627\u0644\u0635\u0648\u062A\u064A \u0627\u0644\u0627\u062E\u062A\u064A\u0627\u0631\u064A \u063A\u064A\u0631 \u0645\u064F\u0639\u062F\u0651 (HIMAZZ_CLONED_TTS_URL / HIMAZZ_VOICE_REF_AUDIO_ID)."
    };
    const ttsFallbackChain = getTtsFallbackOrder().map((provider) => {
      const configured = isTtsProviderConfigured(provider);
      const idEval = evaluateRuntimeProviderIdentity(provider);
      if (provider === "gemini") {
        const geminiStatus = !configured ? "not_configured" : overallTtsStatus === "missing_key" ? "not_configured" : overallTtsStatus;
        return {
          provider,
          model: activeReport?.model ?? ttsModel,
          configured,
          status: geminiStatus,
          identityEligible: idEval.eligible,
          identityTier: idEval.tier,
          dailyQuotaExhausted: ttsOverallCooldown.dailyQuotaExhausted,
          retryAfterKnown: ttsOverallCooldown.retryAfterKnown,
          retryAt: ttsOverallCooldown.retryAt,
          cooldownRemainingSec: ttsOverallCooldown.remainingSec,
          reason: configured ? ttsOverallCooldown.reason : "GEMINI_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637.",
          code: configured ? ttsOverallCooldown.code : "MISSING_API_KEY"
        };
      }
      if (provider === "cloned") {
        return {
          provider,
          model: clonedTts.model,
          configured: clonedTts.configured,
          status: clonedTts.status,
          identityEligible: idEval.eligible,
          identityTier: idEval.tier,
          dailyQuotaExhausted: clonedTts.dailyQuotaExhausted,
          retryAfterKnown: clonedTts.retryAfterKnown,
          retryAt: clonedTts.retryAt,
          cooldownRemainingSec: clonedTts.cooldownRemainingSec,
          reason: clonedTts.reason,
          code: clonedTts.code
        };
      }
      if (provider === "openai") {
        return {
          provider,
          model: externalTts.model,
          configured: externalTts.configured,
          status: externalTts.status,
          identityEligible: idEval.eligible,
          identityTier: idEval.tier,
          dailyQuotaExhausted: externalTts.dailyQuotaExhausted,
          retryAfterKnown: externalTts.retryAfterKnown,
          retryAt: externalTts.retryAt,
          cooldownRemainingSec: externalTts.cooldownRemainingSec,
          reason: !idEval.eligible && externalTts.configured ? idEval.reasonAr : externalTts.reason,
          code: !idEval.eligible && externalTts.configured ? "VOICE_IDENTITY_LOCKED" : externalTts.code
        };
      }
      if (provider === "elevenlabs") {
        return {
          provider,
          model: elevenlabsTts.model,
          configured: elevenlabsTts.configured,
          status: elevenlabsTts.status,
          identityEligible: idEval.eligible,
          identityTier: idEval.tier,
          dailyQuotaExhausted: elevenlabsTts.dailyQuotaExhausted,
          retryAfterKnown: elevenlabsTts.retryAfterKnown,
          retryAt: elevenlabsTts.retryAt,
          cooldownRemainingSec: elevenlabsTts.cooldownRemainingSec,
          reason: elevenlabsTts.reason,
          code: elevenlabsTts.code
        };
      }
      return {
        provider,
        model: azureTts.model,
        configured: azureTts.configured,
        status: azureTts.status,
        identityEligible: idEval.eligible,
        identityTier: idEval.tier,
        dailyQuotaExhausted: azureTts.dailyQuotaExhausted,
        retryAfterKnown: azureTts.retryAfterKnown,
        retryAt: azureTts.retryAt,
        cooldownRemainingSec: azureTts.cooldownRemainingSec,
        reason: !idEval.eligible && azureTts.configured ? idEval.reasonAr : azureTts.reason,
        code: !idEval.eligible && azureTts.configured ? "VOICE_IDENTITY_LOCKED" : azureTts.code
      };
    });
    return {
      primaryAi: {
        model: primaryModel,
        status: !hasGemini ? "missing_key" : primaryRemaining > 0 ? "cooldown" : "ready",
        cooldownRemainingSec: primaryRemaining
      },
      backupAi: {
        model: backupModel,
        configured: hasBackupConfigured && hasGemini,
        status: !hasBackupConfigured ? "not_configured" : !hasGemini ? "missing_key" : backupRemaining > 0 ? "cooldown" : "ready",
        cooldownRemainingSec: backupRemaining
      },
      neuralTts: {
        model: activeReport?.model ?? ttsModel,
        primaryModel: ttsModel,
        backupModel: backupTtsModel || null,
        verified: anyVerifiedReady,
        dailyQuotaExhausted: ttsOverallCooldown.dailyQuotaExhausted,
        retryAfterKnown: ttsOverallCooldown.retryAfterKnown,
        retryAt: ttsOverallCooldown.retryAt,
        status: overallTtsStatus,
        cooldownRemainingSec: ttsOverallCooldown.remainingSec,
        cooldownUntil: ttsOverallCooldown.until,
        reason: overallTtsStatus === "exhausted" || overallTtsStatus === "cooldown" ? ttsOverallCooldown.reason : overallTtsStatus === "error" ? lastTtsError?.message ?? null : null,
        code: overallTtsStatus === "exhausted" || overallTtsStatus === "cooldown" ? ttsOverallCooldown.code : overallTtsStatus === "error" ? lastTtsError?.code ?? null : null,
        lastFirstAudioMs: activeReport?.lastFirstAudioMs ?? null,
        lastTotalMs: activeReport?.lastTotalMs ?? null,
        lastBytes: activeReport?.lastBytes ?? null,
        lastVerifiedAt: activeReport?.lastVerifiedAt ?? null,
        lastError: lastTtsError,
        models: ttsModelReports
      },
      externalTts,
      elevenlabsTts,
      azureTts,
      ttsFallbackChain,
      groqStt,
      allVoiceEnginesExhausted,
      browserSpeech: {
        status: "client_managed"
      }
    };
  }
  function getCandidateModels() {
    const candidates = [];
    if (!isModelOnCooldown(primaryModel)) {
      candidates.push(primaryModel);
    }
    if (backupModel && backupModel !== primaryModel && !isModelOnCooldown(backupModel)) {
      candidates.push(backupModel);
    }
    return candidates;
  }
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "microphone=(self), camera=(), geolocation=()");
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "img-src 'self' data: blob:",
        "media-src 'self' data: blob:",
        "connect-src 'self' ws: wss: https://fonts.googleapis.com https://fonts.gstatic.com",
        "worker-src 'self' blob:",
        "base-uri 'self'",
        "object-src 'none'"
      ].join("; ")
    );
    next();
  });
  app.use("/api", (req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      if (isOriginAllowed(origin, providerConfig.allowedOrigins)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
        res.setHeader("Access-Control-Max-Age", "600");
        if (req.method === "OPTIONS") {
          res.status(204).end();
          return;
        }
      } else if (req.method === "OPTIONS") {
        res.status(403).json({ error: "\u0627\u0644\u0645\u0635\u062F\u0631 \u063A\u064A\u0631 \u0645\u0633\u0645\u0648\u062D \u0628\u0647 \u0641\u064A \u0642\u0627\u0626\u0645\u0629 ALLOWED_ORIGINS.", code: "CORS_DENIED" });
        return;
      }
    }
    next();
  });
  app.use(express.json({ limit: "6mb" }));
  app.use((err, _req, res, next) => {
    if (err && (err.type === "entity.parse.failed" || err.status === 400)) {
      res.status(400).json({ error: "\u0635\u064A\u063A\u0629 \u0627\u0644\u0637\u0644\u0628 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D\u0629 (Invalid JSON)." });
      return;
    }
    if (err && err.type === "entity.too.large") {
      res.status(413).json({ error: "\u062D\u062C\u0645 \u0627\u0644\u0628\u064A\u0627\u0646\u0627\u062A \u0627\u0644\u0645\u0631\u0633\u0644\u0629 \u0623\u0643\u0628\u0631 \u0645\u0646 \u0627\u0644\u0645\u0633\u0645\u0648\u062D." });
      return;
    }
    next(err);
  });
  const chatLimiter = createRateLimiter(45, 6e4);
  const ttsLimiter = createRateLimiter(60, 6e4);
  const sttLimiter = createRateLimiter(20, 6e4);
  function buildProviderHealthSummary(geminiConfigured) {
    return {
      active: {
        ai: providerConfig.aiProvider,
        aiBackup: providerConfig.aiBackupProvider,
        tts: providerConfig.ttsProvider,
        ttsBackup: providerConfig.ttsBackupProvider,
        ttsFallbackOrder: getTtsFallbackOrder(),
        stt: providerConfig.sttProvider
      },
      configured: {
        gemini: geminiConfigured,
        groq: Boolean(providerConfig.groqApiKey),
        openrouter: Boolean(providerConfig.openrouterApiKey),
        azureTts: isAzureTtsConfigured(),
        elevenlabsTts: isElevenLabsConfigured(),
        openaiTts: isExternalTtsConfigured(),
        clonedTts: isClonedTtsConfigured(),
        groqWhisper: Boolean(providerConfig.groqApiKey)
      },
      warnings: validateProviderConfig(providerConfig, runtimeEnv)
    };
  }
  function getConfiguredRuntimeProviderSet() {
    const set = /* @__PURE__ */ new Set();
    if (Boolean(clientFactory())) set.add("gemini");
    if (isClonedTtsConfigured()) set.add("cloned");
    if (isElevenLabsConfigured()) set.add("elevenlabs");
    if (isAzureTtsConfigured()) set.add("azure");
    if (isExternalTtsConfigured()) set.add("openai");
    return set;
  }
  app.get("/api/health", (_req, res) => {
    const geminiConfigured = Boolean(clientFactory());
    const fallbackStatus = buildFallbackStatus();
    const ttsState = getTtsCooldownState();
    const activeVoiceModel = lastSuccessfulTtsModel || fallbackStatus.ttsFallbackChain.find((s) => s.configured && s.identityEligible && (s.status === "ready" || s.status === "unverified"))?.model || fallbackStatus.neuralTts.model || ttsModel;
    const ttsRegistrySummary = buildRegistrySummary({
      configuredRuntimeProviders: getConfiguredRuntimeProviderSet()
    });
    res.json({
      ok: true,
      service: "HIMAZZ AI Backend",
      geminiConfigured,
      chatModel: primaryModel,
      backupChatModel: backupModel,
      ttsModel,
      backupTtsModel: backupTtsModel || null,
      activeVoiceModel,
      ttsVerified: fallbackStatus.neuralTts.verified,
      ttsDailyQuotaExhausted: fallbackStatus.neuralTts.dailyQuotaExhausted,
      ttsRetryAfterKnown: fallbackStatus.neuralTts.retryAfterKnown,
      ttsRetryAt: fallbackStatus.neuralTts.retryAt,
      defaultTtsVoice: voiceIdentityProfile.geminiVoice,
      voiceIdentity: {
        ...voiceIdentityProfile,
        strictVoiceIdentity: providerConfig.strictVoiceIdentity
      },
      ttsRegistrySummary,
      availableTtsVoices: [...ALLOWED_VOICES],
      sttModel: STT_MODEL,
      streamingEnabled: true,
      ttsCooldownActive: ttsState.active,
      ttsCooldownReason: ttsState.reason,
      ttsCooldownCode: ttsState.code,
      ttsCooldownRemainingSec: ttsState.remainingSec,
      ttsCacheSize: ttsCache.size,
      fallbackStatus,
      providers: buildProviderHealthSummary(geminiConfigured),
      optionalProviders: {
        openaiConfigured: isExternalTtsConfigured(),
        groqConfigured: Boolean(providerConfig.groqApiKey),
        openrouterConfigured: Boolean(providerConfig.openrouterApiKey),
        azureTtsConfigured: Boolean(providerConfig.azureSpeechKey && providerConfig.azureSpeechRegion),
        elevenlabsTtsConfigured: Boolean(providerConfig.elevenlabsApiKey && providerConfig.elevenlabsVoiceId),
        clonedTtsConfigured: isClonedTtsConfigured()
      },
      timestamp: new Date(nowFn()).toISOString()
    });
  });
  app.get("/api/tts/registry", (_req, res) => {
    const configuredSet = getConfiguredRuntimeProviderSet();
    const fallbackStatus = buildFallbackStatus();
    const summary = buildRegistrySummary({ configuredRuntimeProviders: configuredSet });
    const entries = TTS_MODEL_REGISTRY.map((entry) => {
      const runtimeId = entry.runtimeProviderId;
      const configured = runtimeId ? configuredSet.has(runtimeId) : false;
      const identityEval = runtimeId ? evaluateRuntimeProviderIdentity(runtimeId) : {
        eligible: entry.commercialAllowed && (entry.identityMode === "exact-prebuilt-match" || entry.identityMode === "reference-cloning") && (entry.arabicSupport === "native" || entry.arabicSupport === "multilingual"),
        tier: "blocked",
        identityMode: entry.identityMode,
        verifiedSimilarity: entry.measuredSimilarity,
        reasonAr: entry.notesAr,
        reasonEn: entry.notesEn
      };
      let liveStatus = "not_configured";
      let cooldownRemainingSec = 0;
      let lastFirstAudioMs = entry.averageLatencyMs;
      if (runtimeId === "gemini" && configured) {
        const modelReport = fallbackStatus.neuralTts.models?.find((m) => m.model === entry.id);
        if (modelReport) {
          liveStatus = modelReport.status;
          cooldownRemainingSec = modelReport.cooldownRemainingSec;
          lastFirstAudioMs = modelReport.lastFirstAudioMs ?? entry.averageLatencyMs;
        }
      } else if (runtimeId === "cloned" && configured) {
        const st = mapStateToReport(providerConfig.clonedTtsModel, clonedTtsState, true);
        liveStatus = st.status;
        cooldownRemainingSec = st.cooldownRemainingSec;
        lastFirstAudioMs = st.lastFirstAudioMs;
      } else if (runtimeId === "elevenlabs" && configured) {
        liveStatus = fallbackStatus.elevenlabsTts.status;
        cooldownRemainingSec = fallbackStatus.elevenlabsTts.cooldownRemainingSec;
        lastFirstAudioMs = fallbackStatus.elevenlabsTts.lastFirstAudioMs;
      } else if (runtimeId === "azure" && configured) {
        liveStatus = fallbackStatus.azureTts.status;
        cooldownRemainingSec = fallbackStatus.azureTts.cooldownRemainingSec;
        lastFirstAudioMs = fallbackStatus.azureTts.lastFirstAudioMs;
      } else if (runtimeId === "openai" && configured) {
        liveStatus = fallbackStatus.externalTts.status;
        cooldownRemainingSec = fallbackStatus.externalTts.cooldownRemainingSec;
        lastFirstAudioMs = fallbackStatus.externalTts.lastFirstAudioMs;
      }
      return {
        ...entry,
        configured,
        liveStatus,
        cooldownRemainingSec,
        lastFirstAudioMs,
        identityEligible: identityEval.eligible,
        identityReasonAr: identityEval.reasonAr,
        identityReasonEn: identityEval.reasonEn
      };
    });
    res.json({
      voiceIdentity: {
        ...voiceIdentityProfile,
        strictVoiceIdentity: providerConfig.strictVoiceIdentity
      },
      activeVoiceModel: lastSuccessfulTtsModel || fallbackStatus.ttsFallbackChain.find((s) => s.configured && s.identityEligible && (s.status === "ready" || s.status === "unverified"))?.model || fallbackStatus.neuralTts.model || ttsModel,
      activeFallbackOrder: getTtsFallbackOrder(),
      summary,
      entries,
      benchmarkPrompts: VOICE_CONSISTENCY_TEST_SET,
      timestamp: new Date(nowFn()).toISOString()
    });
  });
  app.post("/api/tts/benchmark", ttsLimiter, async (req, res) => {
    const body = req.body || {};
    const promptId = typeof body.promptId === "string" ? body.promptId.trim() : "";
    const prompt = VOICE_CONSISTENCY_TEST_SET.find((p) => p.id === promptId) ?? VOICE_CONSISTENCY_TEST_SET[0];
    const results = [];
    const configuredOrder = getTtsFallbackOrder();
    for (const providerId of configuredOrder) {
      const configured = isTtsProviderConfigured(providerId);
      const idEval = evaluateRuntimeProviderIdentity(providerId);
      if (!configured) {
        results.push({
          modelId: providerId === "gemini" ? ttsModel : providerId === "cloned" ? providerConfig.clonedTtsModel : providerId,
          provider: providerId,
          status: "not_configured",
          latencyMs: null,
          bytes: null,
          mimeType: null,
          speakerSimilarity: null,
          identityMode: idEval.identityMode,
          code: "NOT_CONFIGURED",
          note: "\u063A\u064A\u0631 \u0645\u064F\u0639\u062F\u0651 \u0641\u064A \u0645\u062A\u063A\u064A\u0631\u0627\u062A \u0627\u0644\u0628\u064A\u0626\u0629."
        });
        continue;
      }
      if (!idEval.eligible) {
        results.push({
          modelId: providerId === "gemini" ? ttsModel : providerId,
          provider: providerId,
          status: "blocked_identity",
          latencyMs: null,
          bytes: null,
          mimeType: null,
          speakerSimilarity: null,
          identityMode: idEval.identityMode,
          code: "VOICE_IDENTITY_LOCKED",
          note: idEval.reasonAr
        });
        continue;
      }
      if (providerId === "gemini") {
        const clients = clientFactory();
        for (const model of configuredTtsModels) {
          const st2 = getTtsModelState(model);
          clearExpiredTtsState(st2);
          if (st2.dailyQuotaExhausted) {
            results.push({
              modelId: model,
              provider: "gemini",
              status: "exhausted",
              latencyMs: null,
              bytes: null,
              mimeType: null,
              speakerSimilarity: null,
              identityMode: "exact-prebuilt-match",
              code: st2.cooldownCode || "TTS_DAILY_QUOTA",
              note: st2.cooldownReason || "\u0627\u0644\u062D\u0635\u0629 \u0627\u0644\u064A\u0648\u0645\u064A\u0629 \u0645\u0633\u062A\u0646\u0641\u062F\u0629 \u0645\u0624\u0642\u062A\u0627\u064B."
            });
            continue;
          }
          if (getRemainingCooldownSec(st2.cooldownUntil) > 0) {
            results.push({
              modelId: model,
              provider: "gemini",
              status: "cooldown",
              latencyMs: null,
              bytes: null,
              mimeType: null,
              speakerSimilarity: null,
              identityMode: "exact-prebuilt-match",
              code: st2.cooldownCode || "TTS_COOLDOWN",
              note: st2.cooldownReason || "\u0641\u064A \u0641\u062A\u0631\u0629 \u0627\u0646\u062A\u0638\u0627\u0631 \u0645\u0624\u0642\u062A\u0629."
            });
            continue;
          }
          if (!clients) continue;
          const t02 = performance.now();
          try {
            const out = await raceWithTimeout(
              clients.audioAi.interactions.create(
                {
                  model,
                  input: [
                    {
                      type: "text",
                      text: prompt.text,
                      annotations: [
                        {
                          type: "speech_metadata",
                          style: getSpeechStyleForExpression("normal", prompt.language)
                        }
                      ]
                    }
                  ],
                  response_format: { type: "audio" },
                  generation_config: {
                    speech_config: [{ language: prompt.language, voice: voiceIdentityProfile.geminiVoice }]
                  },
                  stream: false,
                  store: false
                },
                { retries: { strategy: "none" }, timeout_ms: ttsTimeoutMs }
              ),
              ttsTimeoutMs + 250,
              "TTS_BENCH"
            );
            const latencyMs = Math.round(performance.now() - t02);
            const audioOut = out.outputs?.find(
              (o) => o.type === "audio" && o.data
            );
            const bytes = audioOut?.data ? Math.floor(audioOut.data.length * 3 / 4) : 0;
            if (bytes > 0) {
              recordTtsModelSuccess(model, { firstAudioMs: latencyMs, totalMs: latencyMs, bytes });
              results.push({
                modelId: model,
                provider: "gemini",
                status: "ok",
                latencyMs,
                bytes,
                mimeType: "audio/l16",
                speakerSimilarity: null,
                identityMode: "exact-prebuilt-match",
                code: "OK",
                note: "\u062A\u0645 \u0627\u0644\u0642\u064A\u0627\u0633 \u0627\u0644\u0641\u0639\u0644\u064A \u0628\u0646\u062C\u0627\u062D (\u0627\u0644\u062A\u0634\u0627\u0628\u0647 \u0627\u0644\u0637\u064A\u0641\u064A \u064A\u062A\u0637\u0644\u0628 \u0623\u062F\u0627\u0629 \u062A\u0642\u064A\u064A\u0645 \u0635\u0648\u062A\u064A\u0629 \u0645\u0633\u062A\u0642\u0644\u0629 \u0623\u0648 \u0645\u0642\u0627\u0631\u0646\u0629 \u0633\u0645\u0639\u064A\u0629)."
              });
            } else {
              results.push({
                modelId: model,
                provider: "gemini",
                status: "error",
                latencyMs,
                bytes: 0,
                mimeType: null,
                speakerSimilarity: null,
                identityMode: "exact-prebuilt-match",
                code: "EMPTY_AUDIO",
                note: "\u0644\u0645 \u064A\u0631\u062C\u0639 \u0628\u064A\u0627\u0646\u0627\u062A \u0635\u0648\u062A\u064A\u0629."
              });
            }
          } catch (err) {
            const latencyMs = Math.round(performance.now() - t02);
            const mapped = mapGeminiError(err, { isTts: true });
            recordTtsModelFailure(model, mapped);
            results.push({
              modelId: model,
              provider: "gemini",
              status: mapped.isDailyQuota ? "exhausted" : mapped.isRateLimit ? "cooldown" : "error",
              latencyMs,
              bytes: null,
              mimeType: null,
              speakerSimilarity: null,
              identityMode: "exact-prebuilt-match",
              code: mapped.code,
              note: mapped.message
            });
          }
        }
        continue;
      }
      const st = getTtsModelState(getTtsProviderStateKey(providerId));
      clearExpiredTtsState(st);
      if (isTtsStateBlocked(st)) {
        results.push({
          modelId: providerId === "cloned" ? providerConfig.clonedTtsModel : providerId,
          provider: providerId,
          status: st.dailyQuotaExhausted ? "exhausted" : "cooldown",
          latencyMs: null,
          bytes: null,
          mimeType: null,
          speakerSimilarity: null,
          identityMode: idEval.identityMode,
          code: st.cooldownCode || "TTS_COOLDOWN",
          note: st.cooldownReason || "\u0641\u064A \u0641\u062A\u0631\u0629 \u0627\u0646\u062A\u0638\u0627\u0631 \u0645\u0624\u0642\u062A\u0629."
        });
        continue;
      }
      const adapter = createExternalTtsAdapter(providerId, providerConfig, {
        fetchFn: options.providerFetch ?? externalTtsFetch,
        timeoutMs: ttsTimeoutMs
      });
      if (!adapter || !adapter.isConfigured()) continue;
      const t0 = performance.now();
      try {
        const out = await adapter.synthesize({
          text: prompt.text,
          language: prompt.language,
          voice: voiceIdentityProfile.geminiVoice,
          timeoutMs: ttsTimeoutMs
        });
        const latencyMs = Math.round(performance.now() - t0);
        recordTtsModelSuccess(getTtsProviderStateKey(providerId), {
          firstAudioMs: latencyMs,
          totalMs: latencyMs,
          bytes: out.bytes
        });
        results.push({
          modelId: out.model,
          provider: providerId,
          status: "ok",
          latencyMs,
          bytes: out.bytes,
          mimeType: out.mimeType,
          speakerSimilarity: null,
          identityMode: idEval.identityMode,
          code: "OK",
          note: "\u062A\u0645 \u0627\u0644\u0642\u064A\u0627\u0633 \u0627\u0644\u0641\u0639\u0644\u064A \u0628\u0646\u062C\u0627\u062D (\u0627\u0644\u062A\u0634\u0627\u0628\u0647 \u0627\u0644\u0637\u064A\u0641\u064A \u064A\u062A\u0637\u0644\u0628 \u0645\u0642\u0627\u0631\u0646\u0629 \u0645\u0631\u062C\u0639\u064A\u0629)."
        });
      } catch (err) {
        const latencyMs = Math.round(performance.now() - t0);
        const pErr = err instanceof ProviderError ? err : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
          status: 502,
          provider: providerId
        });
        const isQuota = pErr.status === 429;
        const isDailyQuota = isQuota && /quota|daily|credit|limit_exceeded|character/i.test(`${pErr.code} ${pErr.message}`);
        recordTtsModelFailure(getTtsProviderStateKey(providerId), {
          status: pErr.status,
          code: isDailyQuota ? "TTS_DAILY_QUOTA" : isQuota ? "TTS_RATE_LIMITED" : pErr.code,
          message: pErr.message,
          isRateLimit: isQuota,
          isTransient: pErr.retryable,
          isDailyQuota,
          retryAfterSec: pErr.retryAfterSec,
          detail: pErr.message
        });
        results.push({
          modelId: adapter.model || providerId,
          provider: providerId,
          status: isDailyQuota ? "exhausted" : isQuota ? "cooldown" : "error",
          latencyMs,
          bytes: null,
          mimeType: null,
          speakerSimilarity: null,
          identityMode: idEval.identityMode,
          code: pErr.code,
          note: pErr.message
        });
      }
    }
    res.json({
      promptId: prompt.id,
      promptText: prompt.text,
      testedAt: new Date(nowFn()).toISOString(),
      voiceIdentityId: voiceIdentityProfile.id,
      results,
      honestNote: "\u0627\u0644\u0627\u062E\u062A\u0628\u0627\u0631 \u064A\u0642\u064A\u0633 \u0632\u0645\u0646 \u0627\u0644\u0627\u0633\u062A\u062C\u0627\u0628\u0629 \u0627\u0644\u0641\u0639\u0644\u064A \u0648\u062D\u062C\u0645 \u0627\u0644\u0635\u0648\u062A \u0641\u0642\u0637. \u062F\u0631\u062C\u0629 \u062A\u0634\u0627\u0628\u0647 \u0627\u0644\u0645\u062A\u062D\u062F\u062B (speakerSimilarity) \u062A\u0628\u0642\u0649 null \u062D\u062A\u0649 \u062A\u0634\u063A\u064A\u0644 \u0623\u062F\u0627\u0629 \u0642\u064A\u0627\u0633 \u0628\u0635\u0645\u0629 \u0635\u0648\u062A\u064A\u0629 \u0623\u0648 \u062A\u0642\u064A\u064A\u0645 \u0633\u0645\u0639\u064A A/B \u0645\u0648\u062B\u0651\u0642."
    });
  });
  app.post("/api/chat/stream", chatLimiter, async (req, res) => {
    if (providerConfig.aiProvider !== "gemini") {
      const validated2 = validateChatRequest(req.body);
      if (!validated2.ok) {
        res.status(validated2.status).json({ error: validated2.error });
        return;
      }
      const primaryAdapter = createExternalAiAdapter(providerConfig.aiProvider, providerConfig, {
        fetchFn: options.providerFetch,
        timeoutMs: chatTimeoutMs
      });
      const backupAdapter = providerConfig.aiBackupProvider && providerConfig.aiBackupProvider !== providerConfig.aiProvider ? createExternalAiAdapter(providerConfig.aiBackupProvider, providerConfig, {
        fetchFn: options.providerFetch,
        timeoutMs: chatTimeoutMs
      }) : null;
      const adapters = [primaryAdapter, backupAdapter].filter(
        (a) => Boolean(a && a.isConfigured())
      );
      if (adapters.length === 0) {
        res.status(503).json({
          error: `\u0645\u0641\u062A\u0627\u062D API \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u0644\u0645\u0632\u0648\u062F \u0627\u0644\u0645\u062E\u062A\u0627\u0631 (${providerConfig.aiProvider}).`,
          code: "MISSING_API_KEY"
        });
        return;
      }
      const { message: message2, language: language2, safeHistory: safeHistory2, routing: routing2 } = validated2;
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
      if (!res.writableEnded && !res.destroyed) {
        res.write(": connected\n\n");
      }
      const startedAt2 = performance.now();
      let clientClosed2 = false;
      let activeAbort2 = null;
      const onExtClose = () => {
        if (!res.writableEnded) {
          clientClosed2 = true;
          activeAbort2?.abort();
        }
      };
      res.on("close", onExtClose);
      let lastErr = null;
      let fallbackFrom2 = null;
      for (let i = 0; i < adapters.length; i++) {
        if (clientClosed2) break;
        const adapter = adapters[i];
        const parser = new ExpressionTagStreamParser();
        let accumulated = "";
        let expression = "normal";
        let firstTokenMs = null;
        const upstreamAbort = new AbortController();
        activeAbort2 = upstreamAbort;
        let idleTimer = null;
        const resetIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => upstreamAbort.abort(), chatStreamIdleTimeoutMs);
        };
        try {
          writeSseEvent(res, "meta", {
            model: adapter.model,
            provider: adapter.id,
            isBackup: i > 0,
            fallbackFrom: fallbackFrom2,
            complexity: routing2.complexity,
            historyTurnsSent: safeHistory2.length
          });
          resetIdle();
          await adapter.streamChat(
            {
              message: message2,
              history: safeHistory2,
              systemInstruction: buildSystemInstruction(language2, routing2.complexity),
              language: language2,
              maxOutputTokens: routing2.maxOutputTokens,
              timeoutMs: chatTimeoutMs,
              signal: upstreamAbort.signal
            },
            (chunk) => {
              resetIdle();
              if (clientClosed2) return;
              const parsed = parser.push(chunk);
              if (parsed.expression) {
                expression = parsed.expression;
                writeSseEvent(res, "expression", { expression });
              }
              if (parsed.text) {
                const nextAcc = accumulated + parsed.text;
                if (nextAcc.trim().length > 0) {
                  if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - startedAt2);
                  accumulated = nextAcc;
                  writeSseEvent(res, "delta", { text: parsed.text });
                } else {
                  accumulated = nextAcc;
                }
              }
            }
          );
          if (idleTimer) clearTimeout(idleTimer);
          const flushed = parser.flush();
          if (!clientClosed2) {
            if (flushed.expression && !accumulated.trim()) {
              expression = flushed.expression;
              writeSseEvent(res, "expression", { expression });
            }
            if (flushed.text) {
              const nextAcc = accumulated + flushed.text;
              if (nextAcc.trim().length > 0) {
                if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - startedAt2);
                accumulated = nextAcc;
                writeSseEvent(res, "delta", { text: flushed.text });
              } else {
                accumulated = nextAcc;
              }
            }
            const cleanReply = accumulated.trim();
            if (!cleanReply) {
              throw new ProviderError(
                language2 === "ar-EG" ? "\u0627\u0644\u0645\u0648\u062F\u064A\u0644 \u0631\u062C\u0651\u0639 \u0631\u062F \u0641\u0627\u0636\u064A. \u062C\u0627\u0631\u064A \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0623\u0648 \u0625\u0639\u0627\u062F\u0629 \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629." : "Provider returned an empty response.",
                {
                  status: 502,
                  code: "EMPTY_MODEL_RESPONSE",
                  provider: adapter.id,
                  retryable: true
                }
              );
            }
            const totalMs = Math.round(performance.now() - startedAt2);
            const effFirstTokenMs = firstTokenMs ?? totalMs;
            const throughput = computeStreamThroughput(cleanReply, effFirstTokenMs, totalMs);
            writeSseEvent(res, "done", {
              reply: cleanReply,
              expression,
              model: adapter.model,
              provider: adapter.id,
              isBackup: i > 0,
              fallbackFrom: fallbackFrom2,
              complexity: routing2.complexity,
              historyTurnsSent: safeHistory2.length,
              aiFirstTokenMs: effFirstTokenMs,
              aiTotalMs: totalMs,
              charsPerSec: throughput.charsPerSec,
              approxTokensPerSec: throughput.approxTokensPerSec
            });
          }
          res.off("close", onExtClose);
          res.end();
          return;
        } catch (err) {
          if (idleTimer) clearTimeout(idleTimer);
          if (clientClosed2) break;
          const pErr = err instanceof ProviderError ? err : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
            status: 502,
            provider: adapter.id
          });
          lastErr = pErr;
          fallbackFrom2 = adapter.model;
          console.error(`[HIMAZZ /api/chat/stream] provider=${adapter.id} status=${pErr.status} code=${pErr.code}`);
          const hasMeaningfulText = accumulated.trim().length > 0;
          if (hasMeaningfulText || i === adapters.length - 1 || !pErr.retryable) {
            writeSseEvent(res, "error", {
              error: pErr.message,
              status: pErr.status,
              code: pErr.code,
              retryable: pErr.retryable,
              partial: hasMeaningfulText
            });
            res.end();
            return;
          }
        }
      }
      if (!res.writableEnded) {
        writeSseEvent(res, "error", {
          error: lastErr?.message || "\u062A\u0639\u0630\u0631 \u0627\u0644\u062D\u0635\u0648\u0644 \u0639\u0644\u0649 \u0631\u062F \u0645\u0646 \u0627\u0644\u0645\u0632\u0648\u062F \u0627\u0644\u0645\u062E\u062A\u0627\u0631.",
          status: lastErr?.status || 503,
          code: lastErr?.code || "PROVIDER_ERROR",
          retryable: true
        });
        res.end();
      }
      return;
    }
    const clients = clientFactory();
    if (!clients) {
      res.status(503).json({
        error: "\u0645\u0641\u062A\u0627\u062D GEMINI_API_KEY \u0645\u0634 \u0645\u062A\u0638\u0628\u0637 \u0639\u0644\u0649 \u0627\u0644\u062E\u0627\u062F\u0645. \u0636\u064A\u0641 \u0627\u0644\u0645\u0641\u062A\u0627\u062D \u0641\u064A \u0625\u0639\u062F\u0627\u062F\u0627\u062A Secrets \u0639\u0634\u0627\u0646 HIMAZZ \u064A\u0642\u062F\u0631 \u064A\u0631\u062F \u0639\u0644\u064A\u0643 \u0628\u0631\u062F \u062D\u0642\u064A\u0642\u064A.",
        code: "MISSING_API_KEY"
      });
      return;
    }
    const validated = validateChatRequest(req.body);
    if (!validated.ok) {
      res.status(validated.status).json({ error: validated.error });
      return;
    }
    const { message, language, safeHistory, routing } = validated;
    const candidates = getCandidateModels();
    if (candidates.length === 0) {
      const nextRetrySec = Math.min(
        getRemainingCooldownSec(modelCooldowns.get(primaryModel) ?? 0) || 60,
        getRemainingCooldownSec(modelCooldowns.get(backupModel) ?? 0) || 60
      );
      res.status(429).json({
        error: "\u0643\u0644 \u0645\u0648\u062F\u064A\u0644\u0627\u062A \u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A \u0627\u0644\u0645\u062A\u0627\u062D\u0629 \u0648\u0635\u0644\u062A \u0644\u0644\u062D\u062F \u0627\u0644\u0645\u0624\u0642\u062A \u062D\u0627\u0644\u064A\u0627\u064B. \u0633\u0624\u0627\u0644\u0643 \u0645\u062D\u0641\u0648\u0638 \u0648\u062A\u0642\u062F\u0631 \u062A\u0639\u064A\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629 \u0628\u0639\u062F \u0634\u0648\u064A\u0629.",
        code: "ALL_AI_COOLDOWN",
        retryAfterSec: nextRetrySec,
        fallbackStatus: buildFallbackStatus()
      });
      return;
    }
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    if (!res.writableEnded && !res.destroyed) {
      res.write(": connected\n\n");
    }
    const startedAt = performance.now();
    let clientClosed = false;
    let activeAbort = null;
    const onClose = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        activeAbort?.abort();
      }
    };
    res.on("close", onClose);
    let lastMappedError = null;
    let fallbackFrom = null;
    let streamFinalized = false;
    for (let i = 0; i < candidates.length; i++) {
      if (clientClosed) break;
      const model = candidates[i];
      const isBackup = model !== primaryModel;
      const parser = new ExpressionTagStreamParser();
      let detectedExpression = "normal";
      let expressionSent = false;
      let firstTokenMs = null;
      let fullReply = "";
      let emittedAnyDelta = false;
      const upstreamAbort = new AbortController();
      activeAbort = upstreamAbort;
      let iterator = null;
      try {
        const stream = await raceWithTimeout(
          clients.ai.interactions.create(
            {
              model,
              input: buildTurnInput(safeHistory, message),
              system_instruction: buildSystemInstruction(language, routing.complexity),
              generation_config: {
                thinking_level: routing.thinkingLevel,
                max_output_tokens: routing.maxOutputTokens
              },
              stream: true,
              store: false
            },
            {
              retries: { strategy: "none" },
              timeout_ms: chatTimeoutMs,
              signal: upstreamAbort.signal,
              fetch_options: { signal: upstreamAbort.signal }
            }
          ),
          chatTimeoutMs,
          "CHAT"
        );
        if (clientClosed) {
          upstreamAbort.abort();
          break;
        }
        writeSseEvent(res, "meta", {
          model,
          isBackup,
          fallbackFrom: isBackup ? fallbackFrom ?? primaryModel : null,
          complexity: routing.complexity,
          thinkingLevel: routing.thinkingLevel,
          historyTurnsSent: safeHistory.length
        });
        iterator = stream[Symbol.asyncIterator]();
        while (true) {
          if (clientClosed) {
            upstreamAbort.abort();
            break;
          }
          const nextStep = await raceWithTimeout(
            iterator.next(),
            chatStreamIdleTimeoutMs,
            "CHAT_STREAM_IDLE"
          );
          if (nextStep.done) break;
          const event = nextStep.value;
          if (clientClosed) {
            upstreamAbort.abort();
            break;
          }
          if (event?.event_type === "step.delta" && event.delta?.type === "text" && event.delta.text) {
            const parsed = parser.push(event.delta.text);
            if (parsed.expression && !expressionSent) {
              detectedExpression = parsed.expression;
              expressionSent = true;
              writeSseEvent(res, "expression", { expression: detectedExpression });
            }
            if (parsed.text) {
              if (firstTokenMs === null) {
                firstTokenMs = Math.round(performance.now() - startedAt);
              }
              emittedAnyDelta = true;
              fullReply += parsed.text;
              writeSseEvent(res, "delta", { text: parsed.text });
            }
          }
        }
        if (clientClosed) break;
        const tail = parser.flush();
        if (tail.expression && !expressionSent) {
          detectedExpression = tail.expression;
          expressionSent = true;
          writeSseEvent(res, "expression", { expression: detectedExpression });
        }
        if (tail.text) {
          if (firstTokenMs === null) {
            firstTokenMs = Math.round(performance.now() - startedAt);
          }
          emittedAnyDelta = true;
          fullReply += tail.text;
          writeSseEvent(res, "delta", { text: tail.text });
        }
        const cleanReply = fullReply.trim();
        if (!cleanReply) {
          throw new Error("EMPTY_MODEL_RESPONSE");
        }
        const totalMs = Math.round(performance.now() - startedAt);
        const effFirstTokenMs = firstTokenMs ?? totalMs;
        const throughput = computeStreamThroughput(cleanReply, effFirstTokenMs, totalMs);
        writeSseEvent(res, "done", {
          reply: cleanReply,
          expression: detectedExpression,
          model,
          isBackup,
          fallbackFrom: isBackup ? fallbackFrom ?? primaryModel : null,
          complexity: routing.complexity,
          historyTurnsSent: safeHistory.length,
          aiFirstTokenMs: effFirstTokenMs,
          aiTotalMs: totalMs,
          charsPerSec: throughput.charsPerSec,
          approxTokensPerSec: throughput.approxTokensPerSec
        });
        lastMappedError = null;
        streamFinalized = true;
        break;
      } catch (err) {
        upstreamAbort.abort();
        if (clientClosed) break;
        const isIdleTimeout = err instanceof Error && err.message === "CHAT_STREAM_IDLE_TIMEOUT";
        const mapped = isIdleTimeout ? {
          status: 504,
          code: "STREAM_STALL_TIMEOUT",
          message: language === "ar-EG" ? "\u0627\u0646\u0642\u0637\u0639 \u062A\u062F\u0641\u0642 \u0627\u0644\u0631\u062F \u0645\u0624\u0642\u062A\u0627\u064B \u0628\u0633\u0628\u0628 \u062A\u0623\u062E\u0631 \u0627\u0644\u062E\u0627\u062F\u0645. \u0627\u0644\u062C\u0632\u0621 \u0627\u0644\u0644\u064A \u0648\u0635\u0644\u0643 \u0645\u062D\u0641\u0648\u0638 \u0648\u062A\u0642\u062F\u0631 \u062A\u0639\u064A\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629." : "The response stream stalled. Any received text is kept and you can retry.",
          isRateLimit: false,
          isTransient: true,
          isDailyQuota: false,
          retryAfterSec: null,
          detail: "CHAT_STREAM_IDLE_TIMEOUT"
        } : mapGeminiError(err);
        lastMappedError = mapped;
        markModelCooldown(model, mapped);
        console.error(`[HIMAZZ /api/chat/stream] model=${model} status=${mapped.status} code=${mapped.code}`);
        const hasNext = i + 1 < candidates.length;
        if (!emittedAnyDelta && mapped.isTransient && hasNext) {
          fallbackFrom = model;
          continue;
        }
        writeSseEvent(res, "error", {
          error: mapped.message,
          code: mapped.code,
          status: mapped.status,
          partial: emittedAnyDelta,
          retryable: mapped.isTransient,
          fallbackStatus: buildFallbackStatus()
        });
        streamFinalized = true;
        break;
      } finally {
        if (iterator?.return) {
          Promise.resolve(iterator.return()).catch(() => void 0);
        }
      }
    }
    res.off("close", onClose);
    if (!streamFinalized && !clientClosed && !res.writableEnded && lastMappedError) {
      writeSseEvent(res, "error", {
        error: lastMappedError.message,
        code: lastMappedError.code,
        status: lastMappedError.status,
        retryable: true,
        fallbackStatus: buildFallbackStatus()
      });
    } else if (!streamFinalized && !clientClosed && !res.writableEnded) {
      writeSseEvent(res, "error", {
        error: language === "ar-EG" ? "\u062A\u0639\u0630\u0631 \u0625\u0643\u0645\u0627\u0644 \u0627\u0644\u0631\u062F \u0645\u0646 \u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A. \u0633\u0624\u0627\u0644\u0643 \u0645\u062D\u0641\u0648\u0638 \u0648\u062A\u0642\u062F\u0631 \u062A\u0639\u064A\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629." : "Unable to complete the AI response. Your prompt is saved and you can retry.",
        code: "STREAM_UNEXPECTED_END",
        status: 502,
        retryable: true,
        fallbackStatus: buildFallbackStatus()
      });
    }
    if (!res.writableEnded) res.end();
  });
  app.post("/api/chat", chatLimiter, async (req, res) => {
    if (providerConfig.aiProvider !== "gemini") {
      const validated2 = validateChatRequest(req.body);
      if (!validated2.ok) {
        res.status(validated2.status).json({ error: validated2.error });
        return;
      }
      const primaryAdapter = createExternalAiAdapter(providerConfig.aiProvider, providerConfig, {
        fetchFn: options.providerFetch,
        timeoutMs: chatTimeoutMs
      });
      const backupAdapter = providerConfig.aiBackupProvider && providerConfig.aiBackupProvider !== providerConfig.aiProvider ? createExternalAiAdapter(providerConfig.aiBackupProvider, providerConfig, {
        fetchFn: options.providerFetch,
        timeoutMs: chatTimeoutMs
      }) : null;
      const adapters = [primaryAdapter, backupAdapter].filter(
        (a) => Boolean(a && a.isConfigured())
      );
      if (adapters.length === 0) {
        res.status(503).json({
          error: `\u0645\u0641\u062A\u0627\u062D API \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637 \u0644\u0644\u0645\u0632\u0648\u062F \u0627\u0644\u0645\u062E\u062A\u0627\u0631 (${providerConfig.aiProvider}).`,
          code: "MISSING_API_KEY"
        });
        return;
      }
      const { message: message2, language: language2, safeHistory: safeHistory2, routing: routing2 } = validated2;
      const startedAt2 = performance.now();
      let lastErr = null;
      let fallbackFrom2 = null;
      for (let i = 0; i < adapters.length; i++) {
        const adapter = adapters[i];
        try {
          const result = await adapter.generateChat({
            message: message2,
            history: safeHistory2,
            systemInstruction: buildSystemInstruction(language2, routing2.complexity),
            language: language2,
            maxOutputTokens: routing2.maxOutputTokens,
            timeoutMs: chatTimeoutMs
          });
          const parser = new ExpressionTagStreamParser();
          const p1 = parser.push(result.text);
          const p2 = parser.flush();
          const cleanReply = `${p1.text}${p2.text}`.trim();
          if (!cleanReply) {
            throw new ProviderError(
              language2 === "ar-EG" ? "\u0627\u0644\u0645\u0648\u062F\u064A\u0644 \u0631\u062C\u0651\u0639 \u0631\u062F \u0641\u0627\u0636\u064A." : "Provider returned an empty response.",
              {
                status: 502,
                code: "EMPTY_MODEL_RESPONSE",
                provider: adapter.id,
                retryable: true
              }
            );
          }
          const totalMs = Math.round(performance.now() - startedAt2);
          res.json({
            reply: cleanReply,
            expression: p1.expression ?? p2.expression ?? "normal",
            model: result.model,
            provider: result.provider,
            isBackup: i > 0,
            fallbackFrom: fallbackFrom2,
            complexity: routing2.complexity,
            historyTurnsSent: safeHistory2.length,
            aiFirstTokenMs: totalMs,
            aiTotalMs: totalMs
          });
          return;
        } catch (err) {
          const pErr = err instanceof ProviderError ? err : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
            status: 502,
            provider: adapter.id
          });
          lastErr = pErr;
          fallbackFrom2 = adapter.model;
          if (!pErr.retryable || i === adapters.length - 1) break;
        }
      }
      res.status(lastErr?.status || 503).json({
        error: lastErr?.message || "\u062A\u0639\u0630\u0631 \u0627\u0644\u062D\u0635\u0648\u0644 \u0639\u0644\u0649 \u0631\u062F \u0645\u0646 \u0627\u0644\u0645\u0632\u0648\u062F \u0627\u0644\u0645\u062E\u062A\u0627\u0631.",
        code: lastErr?.code || "PROVIDER_ERROR"
      });
      return;
    }
    const clients = clientFactory();
    if (!clients) {
      res.status(503).json({
        error: "\u0645\u0641\u062A\u0627\u062D GEMINI_API_KEY \u0645\u0634 \u0645\u062A\u0638\u0628\u0637 \u0639\u0644\u0649 \u0627\u0644\u062E\u0627\u062F\u0645. \u0636\u064A\u0641 \u0627\u0644\u0645\u0641\u062A\u0627\u062D \u0641\u064A \u0625\u0639\u062F\u0627\u062F\u0627\u062A Secrets \u0639\u0634\u0627\u0646 HIMAZZ \u064A\u0642\u062F\u0631 \u064A\u0631\u062F \u0639\u0644\u064A\u0643 \u0628\u0631\u062F \u062D\u0642\u064A\u0642\u064A.",
        code: "MISSING_API_KEY"
      });
      return;
    }
    const validated = validateChatRequest(req.body);
    if (!validated.ok) {
      res.status(validated.status).json({ error: validated.error });
      return;
    }
    const { message, language, safeHistory, routing } = validated;
    const candidates = getCandidateModels();
    if (candidates.length === 0) {
      res.status(429).json({
        error: "\u0643\u0644 \u0645\u0648\u062F\u064A\u0644\u0627\u062A \u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A \u0627\u0644\u0645\u062A\u0627\u062D\u0629 \u0648\u0635\u0644\u062A \u0644\u0644\u062D\u062F \u0627\u0644\u0645\u0624\u0642\u062A \u062D\u0627\u0644\u064A\u0627\u064B. \u0633\u0624\u0627\u0644\u0643 \u0645\u062D\u0641\u0648\u0638 \u0648\u062A\u0642\u062F\u0631 \u062A\u0639\u064A\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629 \u0628\u0639\u062F \u0634\u0648\u064A\u0629.",
        code: "ALL_AI_COOLDOWN",
        fallbackStatus: buildFallbackStatus()
      });
      return;
    }
    const startedAt = performance.now();
    let fallbackFrom = null;
    let lastError = null;
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const isBackup = model !== primaryModel;
      try {
        const interaction = await raceWithTimeout(
          clients.ai.interactions.create({
            model,
            input: buildTurnInput(safeHistory, message),
            system_instruction: buildSystemInstruction(language, routing.complexity),
            generation_config: {
              thinking_level: routing.thinkingLevel,
              max_output_tokens: routing.maxOutputTokens
            },
            store: false
          }),
          chatTimeoutMs,
          "CHAT"
        );
        const parser = new ExpressionTagStreamParser();
        const first = parser.push(interaction.output_text || "");
        const tail = parser.flush();
        const reply = `${first.text}${tail.text}`.trim();
        const expression = first.expression || tail.expression || "normal";
        const totalMs = Math.round(performance.now() - startedAt);
        if (!reply) {
          throw new Error("EMPTY_MODEL_RESPONSE");
        }
        res.json({
          reply,
          expression,
          model,
          isBackup,
          fallbackFrom: isBackup ? fallbackFrom ?? primaryModel : null,
          complexity: routing.complexity,
          aiTotalMs: totalMs
        });
        return;
      } catch (err) {
        const mapped = mapGeminiError(err);
        lastError = mapped;
        markModelCooldown(model, mapped);
        console.error(`[HIMAZZ /api/chat] model=${model} status=${mapped.status} code=${mapped.code}`);
        if (mapped.isTransient && i + 1 < candidates.length) {
          fallbackFrom = model;
          continue;
        }
        break;
      }
    }
    const errOut = lastError ?? {
      status: 503,
      code: "ALL_AI_UNAVAILABLE",
      message: "\u062A\u0639\u0630\u0631 \u0627\u0644\u0648\u0635\u0648\u0644 \u0644\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A \u062F\u0644\u0648\u0642\u062A\u064A. \u0633\u0624\u0627\u0644\u0643 \u0645\u062D\u0641\u0648\u0638 \u0648\u062A\u0642\u062F\u0631 \u062A\u0639\u064A\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629.",
      isTransient: true
    };
    res.status(errOut.status).json({
      error: errOut.message,
      code: errOut.code,
      retryable: errOut.isTransient,
      fallbackStatus: buildFallbackStatus()
    });
  });
  app.post("/api/tts/stream", ttsLimiter, async (req, res) => {
    const body = req.body;
    if (!body || typeof body.text !== "string") {
      res.status(400).json({ error: "\u0627\u0644\u0646\u0635 \u0627\u0644\u0645\u0637\u0644\u0648\u0628 \u0646\u0637\u0642\u0647 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D." });
      return;
    }
    const text = stripControlChars(body.text).trim();
    if (!text) {
      res.status(400).json({ error: "\u0627\u0644\u0646\u0635 \u0641\u0627\u0636\u064A." });
      return;
    }
    if (text.length > MAX_TTS_LEN) {
      res.status(400).json({ error: `\u0627\u0644\u0646\u0635 \u0637\u0648\u064A\u0644 \u0639\u0644\u0649 \u0627\u0644\u0646\u0637\u0642 \u0627\u0644\u0635\u0648\u062A\u064A. \u0627\u0644\u062D\u062F \u0627\u0644\u0623\u0642\u0635\u0649 ${MAX_TTS_LEN} \u062D\u0631\u0641.` });
      return;
    }
    const language = typeof body.language === "string" && ALLOWED_LANGUAGES.includes(body.language) ? body.language : "ar-EG";
    const voice = typeof body.voice === "string" && ALLOWED_VOICES.includes(body.voice) ? body.voice : "Puck";
    const rawVoice = typeof body.voice === "string" && body.voice.trim() ? body.voice.trim() : voice;
    const reqElevenLabsVoiceId = typeof body.elevenlabsVoiceId === "string" && isValidElevenLabsVoiceId(body.elevenlabsVoiceId) ? body.elevenlabsVoiceId.trim() : "";
    const effectiveElevenLabsVoiceId = reqElevenLabsVoiceId || providerConfig.elevenlabsVoiceId;
    const expression = normalizeExpression(body.expression);
    const forceRetry = body.forceRetry === true;
    const cacheOnly = body.cacheOnly === true;
    const cacheKey = `${language}|${rawVoice}|el:${effectiveElevenLabsVoiceId}|${expression}|${text}`;
    const orderedProviders = getTtsFallbackOrder();
    const isProviderReadyWithOverride = (p) => {
      if (p === "elevenlabs") {
        return Boolean(providerConfig.elevenlabsApiKey && isValidElevenLabsVoiceId(effectiveElevenLabsVoiceId));
      }
      return isTtsProviderConfigured(p);
    };
    const configuredProviders = orderedProviders.filter((p) => isProviderReadyWithOverride(p));
    const fallbackChainSnapshot = () => buildFallbackStatus().ttsFallbackChain;
    const cached = getCachedTts(cacheKey);
    if (cached) {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
      const cachedBytes = Math.floor(cached.audioBase64.length * 3 / 4);
      writeSseEvent(res, "meta", {
        mimeType: cached.mimeType,
        sampleRate: cached.sampleRate ?? 24e3,
        cached: true,
        model: cached.model ?? ttsModel,
        isBackup: Boolean(cached.model && cached.model !== ttsModel),
        fallbackFrom: null,
        headersMs: 0,
        fallbackChain: fallbackChainSnapshot()
      });
      writeSseEvent(res, "audio", { data: cached.audioBase64, mimeType: cached.mimeType });
      writeSseEvent(res, "done", {
        model: cached.model ?? ttsModel,
        headersMs: 0,
        firstAudioMs: 0,
        totalMs: 0,
        bytes: cachedBytes,
        cached: true,
        attempts: [],
        fallbackChain: fallbackChainSnapshot()
      });
      res.end();
      return;
    }
    if (configuredProviders.length === 0) {
      res.status(503).json({
        error: "\u062E\u062F\u0645\u0629 \u0627\u0644\u0635\u0648\u062A \u0627\u0644\u0639\u0635\u0628\u064A \u063A\u064A\u0631 \u0645\u062A\u0627\u062D\u0629 \u0644\u0623\u0646 \u0645\u0641\u062A\u0627\u062D GEMINI_API_KEY \u0645\u0634 \u0645\u062A\u0638\u0628\u0637 \u0648\u0644\u0627 \u064A\u0648\u062C\u062F \u0645\u0632\u0648\u062F \u0635\u0648\u062A \u0628\u062F\u064A\u0644 \u0645\u064F\u0639\u062F\u0651.",
        code: "MISSING_API_KEY",
        fallbackChain: fallbackChainSnapshot()
      });
      return;
    }
    const collectSkippedAttempts = () => {
      const skipped = [];
      for (const p of configuredProviders) {
        if (p === "gemini") {
          for (const m of configuredTtsModels) {
            if (isTtsStateBlocked(getTtsModelState(m))) {
              skipped.push(buildSkippedAttempt(m));
            }
          }
        } else {
          const stKey = getTtsProviderStateKey(p);
          if (isTtsStateBlocked(getTtsModelState(stKey))) {
            skipped.push(buildSkippedAttempt(stKey, "external"));
          }
        }
      }
      return skipped;
    };
    const computeAggregateCooldown = () => {
      let allDaily = configuredProviders.length > 0;
      let soonestRetryAt = null;
      let anyRetryKnown = false;
      let minRemainingSec = Number.POSITIVE_INFINITY;
      let lastCode2 = null;
      for (const p of configuredProviders) {
        const states = p === "gemini" ? configuredTtsModels.map((m) => getTtsModelState(m)) : [getTtsModelState(getTtsProviderStateKey(p))];
        for (const st of states) {
          clearExpiredTtsState(st);
          if (!st.dailyQuotaExhausted) allDaily = false;
          const rem = getRemainingCooldownSec(st.cooldownUntil);
          if (st.retryAfterKnown && st.retryAt !== null && rem > 0) {
            anyRetryKnown = true;
            if (soonestRetryAt === null || st.retryAt < soonestRetryAt) {
              soonestRetryAt = st.retryAt;
            }
          }
          if (rem > 0 && rem < minRemainingSec) {
            minRemainingSec = rem;
          }
          if (st.cooldownCode) lastCode2 = st.cooldownCode;
        }
      }
      const remainingSec = Number.isFinite(minRemainingSec) ? minRemainingSec : 0;
      return {
        dailyQuotaExhausted: allDaily,
        retryAfterKnown: anyRetryKnown,
        retryAt: anyRetryKnown ? soonestRetryAt : null,
        cooldownRemainingSec: remainingSec,
        cooldownUntil: anyRetryKnown ? soonestRetryAt : remainingSec > 0 ? nowFn() + remainingSec * 1e3 : null,
        cooldownReasonCode: lastCode2 || (allDaily ? "TTS_DAILY_QUOTA" : remainingSec > 0 ? "TTS_COOLDOWN" : null)
      };
    };
    if (cacheOnly) {
      const skippedAttempts = collectSkippedAttempts();
      const agg = computeAggregateCooldown();
      res.status(429).json({
        error: skippedAttempts.length > 0 ? buildDualFailureSummary(skippedAttempts) : "\u0644\u0627 \u064A\u0648\u062C\u062F \u0635\u0648\u062A \u0645\u062D\u0641\u0648\u0638 \u0644\u0647\u0630\u0627 \u0627\u0644\u0631\u062F \u062D\u0627\u0644\u064A\u0627\u064B\u060C \u0648\u062E\u062F\u0645\u0629 \u0627\u0644\u0635\u0648\u062A \u0645\u062A\u0648\u0642\u0641\u0629 \u0645\u0624\u0642\u062A\u0627\u064B.",
        code: agg.dailyQuotaExhausted ? "TTS_CACHE_MISS_QUOTA" : "TTS_COOLDOWN",
        ...agg,
        attempts: skippedAttempts,
        fallbackChain: fallbackChainSnapshot()
      });
      return;
    }
    const identityBlockedAttempts = [];
    const identityAllowedProviders = configuredProviders.filter((p) => {
      const idEval = evaluateRuntimeProviderIdentity(p);
      if (!idEval.eligible) {
        identityBlockedAttempts.push({
          model: p === "cloned" ? providerConfig.clonedTtsModel : p,
          role: "external",
          httpStatus: 409,
          code: "VOICE_IDENTITY_LOCKED",
          reason: idEval.reasonAr,
          headersMs: null,
          firstAudioMs: null,
          durationMs: 0,
          bytes: 0
        });
        return false;
      }
      return true;
    });
    const eligibleProviders = identityAllowedProviders.filter(
      (p) => isProviderRetryAllowed(p, { forceRetry })
    );
    if (eligibleProviders.length === 0) {
      const skippedAttempts = [...collectSkippedAttempts(), ...identityBlockedAttempts];
      const agg = computeAggregateCooldown();
      const blockedOnly = identityAllowedProviders.length === 0 && identityBlockedAttempts.length > 0;
      res.status(blockedOnly ? 409 : 429).json({
        error: blockedOnly ? "\u062A\u0645 \u0625\u064A\u0642\u0627\u0641 \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0627\u0644\u062A\u0644\u0642\u0627\u0626\u064A \u0644\u0644\u062D\u0641\u0627\u0638 \u0639\u0644\u0649 \u0647\u0648\u064A\u0629 \u0635\u0648\u062A \u0647\u064A\u0645\u0627\u0632 \u0627\u0644\u0645\u0648\u062D\u062F\u0629 \u2014 \u0627\u0644\u0646\u0635 \u0645\u062A\u0627\u062D \u0628\u062F\u0648\u0646 \u062A\u063A\u064A\u064A\u0631 \u0627\u0644\u0635\u0648\u062A \u0625\u0644\u0649 \u0645\u062A\u062D\u062F\u062B \u0645\u062E\u062A\u0644\u0641." : buildDualFailureSummary(skippedAttempts),
        code: blockedOnly ? "VOICE_IDENTITY_LOCKED" : "TTS_COOLDOWN",
        ...agg,
        attempts: skippedAttempts,
        fallbackChain: fallbackChainSnapshot()
      });
      return;
    }
    const ensureSseHeaders = () => {
      if (res.headersSent || res.writableEnded) return;
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
    };
    if (eligibleProviders.includes("gemini")) {
      ensureSseHeaders();
    }
    const attempts = collectSkippedAttempts();
    let clientClosed = false;
    let activeAbort = null;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientClosed = true;
        activeAbort?.abort("CLIENT_ABORT");
      }
    });
    let succeeded = false;
    let fallbackFrom = attempts.length > 0 ? attempts[0].model : null;
    let switchedReason = attempts.length > 0 ? `${attempts[0].httpStatus} ${attempts[0].code}` : null;
    let lastStatus = 502;
    let lastCode = "UPSTREAM_ERROR";
    let lastModel = eligibleProviders[0] === "gemini" ? ttsModel : eligibleProviders[0];
    let lastHeadersMs = null;
    let lastTotalMs = 0;
    const clients = clientFactory();
    try {
      for (let pIdx = 0; pIdx < eligibleProviders.length && !succeeded && !clientClosed; pIdx++) {
        const providerId = eligibleProviders[pIdx];
        const isBackupProvider = providerId !== orderedProviders[0];
        if (providerId === "gemini") {
          if (!clients) continue;
          const geminiCandidates = getCandidateTtsModels({ forceRetry });
          for (let i = 0; i < geminiCandidates.length && !succeeded && !clientClosed; i++) {
            const candidateModel = geminiCandidates[i];
            const isBackup = isBackupProvider || candidateModel !== ttsModel;
            const role = isBackup ? "backup" : "primary";
            const attemptStart = performance.now();
            let headersMs = null;
            let firstAudioMs = null;
            let didTimeout = false;
            const pcmChunks = [];
            let totalBytes = 0;
            const upstreamAbort = new AbortController();
            activeAbort = upstreamAbort;
            const timeoutTimer = setTimeout(() => {
              didTimeout = true;
              upstreamAbort.abort("TTS_TIMEOUT");
            }, ttsTimeoutMs);
            try {
              const stream = await raceWithTimeout(
                clients.audioAi.interactions.create(
                  {
                    model: candidateModel,
                    input: [
                      {
                        type: "text",
                        text,
                        annotations: [
                          {
                            type: "speech_metadata",
                            style: getSpeechStyleForExpression(expression, language)
                          }
                        ]
                      }
                    ],
                    response_format: { type: "audio" },
                    generation_config: {
                      speech_config: [{ language, voice }]
                    },
                    stream: true,
                    store: false
                  },
                  {
                    retries: { strategy: "none" },
                    timeout_ms: ttsTimeoutMs,
                    signal: upstreamAbort.signal,
                    fetch_options: { signal: upstreamAbort.signal }
                  }
                ),
                ttsTimeoutMs + 250,
                "TTS"
              );
              headersMs = Math.round(performance.now() - attemptStart);
              let metaSent = false;
              for await (const event of stream) {
                if (clientClosed) break;
                if (event.event_type === "step.delta" && event.delta.type === "audio" && event.delta.data) {
                  if (firstAudioMs === null) {
                    firstAudioMs = Math.round(performance.now() - attemptStart);
                  }
                  if (!metaSent) {
                    metaSent = true;
                    writeSseEvent(res, "meta", {
                      mimeType: "audio/l16",
                      sampleRate: 24e3,
                      cached: false,
                      provider: "gemini",
                      model: candidateModel,
                      isBackup,
                      fallbackFrom: isBackup ? fallbackFrom ?? ttsModel : null,
                      switchedReason: isBackup ? switchedReason : null,
                      headersMs,
                      fallbackChain: fallbackChainSnapshot()
                    });
                  }
                  const buf = Buffer.from(event.delta.data, "base64");
                  totalBytes += buf.length;
                  pcmChunks.push(buf);
                  writeSseEvent(res, "audio", { data: event.delta.data, mimeType: "audio/l16" });
                }
              }
              if (clientClosed) break;
              const totalMs = Math.round(performance.now() - attemptStart);
              if (pcmChunks.length > 0 && totalBytes > 0) {
                const full = Buffer.concat(pcmChunks);
                recordTtsModelSuccess(candidateModel, {
                  firstAudioMs: firstAudioMs ?? totalMs,
                  totalMs,
                  bytes: full.length
                });
                attempts.push({
                  model: candidateModel,
                  role,
                  httpStatus: 200,
                  code: "OK",
                  reason: "\u062A\u0645 \u062A\u0648\u0644\u064A\u062F \u0627\u0644\u0635\u0648\u062A \u0628\u0646\u062C\u0627\u062D",
                  headersMs,
                  firstAudioMs: firstAudioMs ?? totalMs,
                  durationMs: totalMs,
                  bytes: full.length,
                  switchedReason: isBackup ? switchedReason : null
                });
                if (full.length <= 12e5) {
                  setCachedTts(cacheKey, {
                    audioBase64: full.toString("base64"),
                    mimeType: "audio/l16",
                    sampleRate: 24e3,
                    model: candidateModel,
                    createdAt: nowFn()
                  });
                }
                console.info(
                  `[HIMAZZ TTS] provider=gemini model=${candidateModel} role=${role} backup=${isBackup} switchedReason="${switchedReason ?? "none"}" voice=${voice} lang=${language} status=200 headersMs=${headersMs} ttfaMs=${firstAudioMs ?? totalMs} totalMs=${totalMs} bytes=${full.length}`
                );
                writeSseEvent(res, "done", {
                  provider: "gemini",
                  model: candidateModel,
                  isBackup,
                  fallbackFrom: isBackup ? fallbackFrom ?? ttsModel : null,
                  switchedReason: isBackup ? switchedReason : null,
                  headersMs,
                  firstAudioMs: firstAudioMs ?? totalMs,
                  totalMs,
                  bytes: full.length,
                  cached: false,
                  attempts,
                  fallbackChain: fallbackChainSnapshot()
                });
                succeeded = true;
                break;
              }
              const emptyErr = {
                status: 502,
                code: "EMPTY_AUDIO",
                message: "\u0644\u0645 \u064A\u0631\u062C\u0639 \u062E\u0627\u062F\u0645 Gemini TTS \u0623\u064A \u0628\u064A\u0627\u0646\u0627\u062A \u0635\u0648\u062A\u064A\u0629 (EMPTY_AUDIO).",
                isRateLimit: false,
                isDailyQuota: false,
                isTransient: true,
                retryAfterSec: null,
                detail: "empty audio stream"
              };
              recordTtsModelFailure(candidateModel, emptyErr);
              attempts.push({
                model: candidateModel,
                role,
                httpStatus: 502,
                code: "EMPTY_AUDIO",
                reason: emptyErr.message,
                headersMs,
                firstAudioMs: null,
                durationMs: totalMs,
                bytes: 0,
                switchedReason: isBackup ? switchedReason : null
              });
              fallbackFrom = candidateModel;
              switchedReason = "502 EMPTY_AUDIO";
              lastStatus = 502;
              lastCode = "EMPTY_AUDIO";
              lastModel = candidateModel;
              lastHeadersMs = headersMs;
              lastTotalMs = totalMs;
            } catch (err) {
              const totalMs = Math.round(performance.now() - attemptStart);
              const mapped = mapGeminiError(err, { isTts: true, didTimeout, clientAborted: clientClosed });
              if (mapped.code === "CLIENT_ABORT") break;
              recordTtsModelFailure(candidateModel, mapped);
              attempts.push({
                model: candidateModel,
                role,
                httpStatus: mapped.status,
                code: mapped.code,
                reason: mapped.message,
                headersMs,
                firstAudioMs: null,
                durationMs: totalMs,
                bytes: 0,
                switchedReason: isBackup ? switchedReason : null
              });
              console.error(
                `[HIMAZZ TTS] provider=gemini model=${candidateModel} role=${role} status=${mapped.status} code=${mapped.code} retryAfter=${mapped.retryAfterSec ?? "none"} totalMs=${totalMs}`
              );
              fallbackFrom = candidateModel;
              switchedReason = `${mapped.status} ${mapped.code}`;
              lastStatus = mapped.status;
              lastCode = mapped.code;
              lastModel = candidateModel;
              lastHeadersMs = headersMs;
              lastTotalMs = totalMs;
              if (pcmChunks.length > 0) {
                succeeded = true;
                writeSseEvent(res, "error", {
                  error: mapped.message,
                  code: mapped.code,
                  status: mapped.status,
                  model: candidateModel,
                  attempts,
                  fallbackChain: fallbackChainSnapshot()
                });
                break;
              }
            } finally {
              clearTimeout(timeoutTimer);
              if (activeAbort === upstreamAbort) activeAbort = null;
            }
          }
          continue;
        }
        if (providerId === "openai") {
          const extAbort = new AbortController();
          activeAbort = extAbort;
          const extRes = await synthesizeExternalOpenAiTts({
            text,
            voice,
            language,
            expression,
            signal: extAbort.signal
          });
          activeAbort = null;
          if (clientClosed) break;
          if (extRes.ok) {
            recordTtsModelSuccess("openai-tts", {
              firstAudioMs: extRes.headersMs,
              totalMs: extRes.totalMs,
              bytes: extRes.pcmBuffer.length
            });
            const extBase64 = extRes.pcmBuffer.toString("base64");
            if (extRes.pcmBuffer.length <= 12e5) {
              setCachedTts(cacheKey, {
                audioBase64: extBase64,
                mimeType: "audio/l16",
                sampleRate: 24e3,
                model: extRes.model,
                createdAt: nowFn()
              });
            }
            attempts.push({
              model: extRes.model,
              role: isBackupProvider ? "external" : "primary",
              httpStatus: 200,
              code: "OK",
              reason: "\u062A\u0645 \u062A\u0648\u0644\u064A\u062F \u0627\u0644\u0635\u0648\u062A \u0639\u0628\u0631 OpenAI TTS \u0628\u0646\u062C\u0627\u062D",
              headersMs: extRes.headersMs,
              firstAudioMs: extRes.headersMs,
              durationMs: extRes.totalMs,
              bytes: extRes.pcmBuffer.length,
              switchedReason: isBackupProvider ? switchedReason : null
            });
            writeSseEvent(res, "meta", {
              mimeType: "audio/l16",
              sampleRate: 24e3,
              cached: false,
              provider: "openai",
              model: extRes.model,
              isBackup: isBackupProvider,
              fallbackFrom: isBackupProvider ? fallbackFrom ?? orderedProviders[0] : null,
              switchedReason: isBackupProvider ? switchedReason : null,
              headersMs: extRes.headersMs,
              fallbackChain: fallbackChainSnapshot()
            });
            writeSseEvent(res, "audio", { data: extBase64, mimeType: "audio/l16" });
            writeSseEvent(res, "done", {
              provider: "openai",
              model: extRes.model,
              isBackup: isBackupProvider,
              fallbackFrom: isBackupProvider ? fallbackFrom ?? orderedProviders[0] : null,
              switchedReason: isBackupProvider ? switchedReason : null,
              headersMs: extRes.headersMs,
              firstAudioMs: extRes.headersMs,
              totalMs: extRes.totalMs,
              bytes: extRes.pcmBuffer.length,
              cached: false,
              attempts,
              fallbackChain: fallbackChainSnapshot()
            });
            succeeded = true;
          } else if (extRes.mapped.code !== "CLIENT_ABORT") {
            recordTtsModelFailure("openai-tts", extRes.mapped);
            attempts.push({
              model: OPENAI_TTS_MODEL,
              role: isBackupProvider ? "external" : "primary",
              httpStatus: extRes.mapped.status,
              code: extRes.mapped.code,
              reason: extRes.mapped.message,
              headersMs: extRes.headersMs,
              firstAudioMs: null,
              durationMs: extRes.totalMs,
              bytes: 0,
              switchedReason: isBackupProvider ? switchedReason : null
            });
            fallbackFrom = OPENAI_TTS_MODEL;
            switchedReason = `${extRes.mapped.status} ${extRes.mapped.code}`;
            lastStatus = extRes.mapped.status;
            lastCode = extRes.mapped.code;
            lastModel = OPENAI_TTS_MODEL;
            lastHeadersMs = extRes.headersMs;
            lastTotalMs = extRes.totalMs;
          }
          continue;
        }
        const adapter = createExternalTtsAdapter(providerId, providerConfig, {
          fetchFn: options.providerFetch ?? externalTtsFetch,
          timeoutMs: ttsTimeoutMs
        });
        const adapterReady = adapter && (providerId === "elevenlabs" ? Boolean(providerConfig.elevenlabsApiKey && isValidElevenLabsVoiceId(effectiveElevenLabsVoiceId)) : adapter.isConfigured());
        if (!adapter || !adapterReady) continue;
        const synthAbort = new AbortController();
        activeAbort = synthAbort;
        const synthStartedAt = performance.now();
        let streamedMetaSent = false;
        let streamedChunks = 0;
        try {
          const synthesized = await adapter.synthesize({
            text,
            language,
            voice: rawVoice,
            ...providerId === "elevenlabs" && effectiveElevenLabsVoiceId ? { voiceId: effectiveElevenLabsVoiceId } : {},
            signal: synthAbort.signal,
            timeoutMs: ttsTimeoutMs,
            onChunk: providerId === "elevenlabs" ? (chunk, meta) => {
              if (clientClosed) return;
              streamedChunks++;
              if (!streamedMetaSent) {
                streamedMetaSent = true;
                ensureSseHeaders();
                writeSseEvent(res, "meta", {
                  model: meta.model,
                  provider: providerId,
                  voice: meta.voice,
                  mimeType: meta.mimeType,
                  sampleRate: 44100,
                  cached: false,
                  isBackup: isBackupProvider,
                  fallbackFrom: isBackupProvider ? fallbackFrom ?? orderedProviders[0] : null,
                  switchedReason: isBackupProvider ? switchedReason : null,
                  headersMs: meta.headersMs,
                  fallbackChain: fallbackChainSnapshot()
                });
              }
              writeSseEvent(res, "audio", {
                data: chunk.toString("base64"),
                mimeType: meta.mimeType
              });
            } : void 0
          });
          activeAbort = null;
          if (clientClosed) break;
          const totalMs = synthesized.totalMs ?? Math.round(performance.now() - synthStartedAt);
          const headersMs = synthesized.headersMs ?? totalMs;
          const firstAudioMs = synthesized.firstAudioMs ?? totalMs;
          if (synthesized.bytes <= 12e5) {
            setCachedTts(cacheKey, {
              audioBase64: synthesized.audioBase64,
              mimeType: synthesized.mimeType,
              sampleRate: synthesized.sampleRate ?? (providerId === "elevenlabs" ? 44100 : 24e3),
              model: synthesized.model,
              createdAt: nowFn()
            });
          }
          recordTtsModelSuccess(providerId, {
            firstAudioMs,
            totalMs,
            bytes: synthesized.bytes
          });
          attempts.push({
            model: synthesized.model,
            role: isBackupProvider ? "external" : "primary",
            httpStatus: 200,
            code: "OK",
            reason: `\u062A\u0645 \u062A\u0648\u0644\u064A\u062F \u0627\u0644\u0635\u0648\u062A \u0639\u0628\u0631 ${providerId} \u0628\u0646\u062C\u0627\u062D`,
            headersMs,
            firstAudioMs,
            durationMs: totalMs,
            bytes: synthesized.bytes,
            switchedReason: isBackupProvider ? switchedReason : null
          });
          if (!streamedMetaSent) {
            ensureSseHeaders();
            writeSseEvent(res, "meta", {
              model: synthesized.model,
              provider: synthesized.provider,
              voice: synthesized.voice,
              mimeType: synthesized.mimeType,
              sampleRate: synthesized.sampleRate ?? (providerId === "elevenlabs" ? 44100 : 24e3),
              cached: false,
              isBackup: isBackupProvider,
              fallbackFrom: isBackupProvider ? fallbackFrom ?? orderedProviders[0] : null,
              switchedReason: isBackupProvider ? switchedReason : null,
              headersMs,
              fallbackChain: fallbackChainSnapshot()
            });
            writeSseEvent(res, "audio", {
              data: synthesized.audioBase64,
              mimeType: synthesized.mimeType
            });
          }
          console.info(
            `[HIMAZZ TTS] provider=${synthesized.provider} model=${synthesized.model} role=${isBackupProvider ? "backup" : "primary"} voice=${synthesized.voice} lang=${language} status=200 headersMs=${headersMs} ttfaMs=${firstAudioMs} totalMs=${totalMs} bytes=${synthesized.bytes} chunks=${streamedChunks || 1}`
          );
          writeSseEvent(res, "done", {
            cached: false,
            bytes: synthesized.bytes,
            provider: synthesized.provider,
            model: synthesized.model,
            voice: synthesized.voice,
            isBackup: isBackupProvider,
            fallbackFrom: isBackupProvider ? fallbackFrom ?? orderedProviders[0] : null,
            switchedReason: isBackupProvider ? switchedReason : null,
            headersMs,
            firstAudioMs,
            totalMs,
            attempts,
            fallbackChain: fallbackChainSnapshot()
          });
          succeeded = true;
        } catch (err) {
          activeAbort = null;
          if (clientClosed) break;
          if (streamedChunks > 0) {
            const pErrPartial = err instanceof ProviderError ? err : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
              status: 502,
              provider: providerId
            });
            succeeded = true;
            writeSseEvent(res, "error", {
              error: pErrPartial.message,
              code: pErrPartial.code,
              status: pErrPartial.status,
              model: adapter.model || providerId,
              attempts,
              fallbackChain: fallbackChainSnapshot()
            });
            break;
          }
          const totalMs = Math.round(performance.now() - synthStartedAt);
          const pErr = err instanceof ProviderError ? err : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
            status: 502,
            provider: providerId
          });
          const isQuota = pErr.status === 429;
          const isDailyQuota = isQuota && (/quota|daily|credit|limit_exceeded|character/i.test(`${pErr.code} ${pErr.message}`) || pErr.retryAfterSec !== null && pErr.retryAfterSec > 300);
          const normalizedCode = isDailyQuota ? "TTS_DAILY_QUOTA" : isQuota ? "TTS_RATE_LIMITED" : pErr.code;
          recordTtsModelFailure(providerId, {
            status: pErr.status,
            code: normalizedCode,
            message: pErr.message,
            isRateLimit: isQuota,
            isTransient: pErr.retryable,
            isDailyQuota,
            retryAfterSec: pErr.retryAfterSec,
            detail: pErr.message
          });
          attempts.push({
            model: adapter.model || providerId,
            role: isBackupProvider ? "external" : "primary",
            httpStatus: pErr.status,
            code: normalizedCode,
            reason: pErr.message,
            headersMs: null,
            firstAudioMs: null,
            durationMs: totalMs,
            bytes: 0,
            switchedReason: isBackupProvider ? switchedReason : null
          });
          console.error(
            `[HIMAZZ TTS] provider=${providerId} status=${pErr.status} code=${normalizedCode} retryAfter=${pErr.retryAfterSec ?? "none"} totalMs=${totalMs}`
          );
          fallbackFrom = adapter.model || providerId;
          switchedReason = `${pErr.status} ${normalizedCode}`;
          lastStatus = pErr.status;
          lastCode = normalizedCode;
          lastModel = adapter.model || providerId;
          lastHeadersMs = null;
          lastTotalMs = totalMs;
        }
      }
      if (!succeeded && !clientClosed && !res.writableEnded) {
        const agg = computeAggregateCooldown();
        const errPayload = {
          error: attempts.length > 0 ? buildDualFailureSummary(attempts) : "\u0643\u0644 \u0645\u062D\u0631\u0643\u0627\u062A \u0627\u0644\u0635\u0648\u062A \u063A\u064A\u0631 \u0645\u062A\u0627\u062D\u0629 \u062D\u0627\u0644\u064A\u0627\u064B.",
          code: agg.dailyQuotaExhausted || agg.cooldownRemainingSec > 0 ? "TTS_COOLDOWN" : lastCode,
          ...agg,
          status: lastStatus,
          model: lastModel,
          headersMs: lastHeadersMs,
          totalMs: lastTotalMs,
          attempts,
          fallbackChain: fallbackChainSnapshot()
        };
        if (!res.headersSent) {
          res.status(lastStatus).json(errPayload);
        } else {
          writeSseEvent(res, "error", errPayload);
        }
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  });
  app.post("/api/tts", ttsLimiter, async (req, res) => {
    const clients = clientFactory();
    if (!clients) {
      res.status(503).json({
        error: "\u062E\u062F\u0645\u0629 \u0627\u0644\u0635\u0648\u062A \u0627\u0644\u0639\u0635\u0628\u064A \u063A\u064A\u0631 \u0645\u062A\u0627\u062D\u0629 \u0644\u0623\u0646 \u0645\u0641\u062A\u0627\u062D GEMINI_API_KEY \u0645\u0634 \u0645\u062A\u0638\u0628\u0637.",
        code: "MISSING_API_KEY"
      });
      return;
    }
    const body = req.body;
    if (!body || typeof body.text !== "string") {
      res.status(400).json({ error: "\u0627\u0644\u0646\u0635 \u0627\u0644\u0645\u0637\u0644\u0648\u0628 \u0646\u0637\u0642\u0647 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D." });
      return;
    }
    const text = stripControlChars(body.text).trim();
    if (!text) {
      res.status(400).json({ error: "\u0627\u0644\u0646\u0635 \u0641\u0627\u0636\u064A." });
      return;
    }
    if (text.length > MAX_TTS_LEN) {
      res.status(400).json({ error: `\u0627\u0644\u0646\u0635 \u0637\u0648\u064A\u0644 \u0639\u0644\u0649 \u0627\u0644\u0646\u0637\u0642 \u0627\u0644\u0635\u0648\u062A\u064A. \u0627\u0644\u062D\u062F \u0627\u0644\u0623\u0642\u0635\u0649 ${MAX_TTS_LEN} \u062D\u0631\u0641.` });
      return;
    }
    const language = typeof body.language === "string" && ALLOWED_LANGUAGES.includes(body.language) ? body.language : "ar-EG";
    const voice = typeof body.voice === "string" && ALLOWED_VOICES.includes(body.voice) ? body.voice : "Puck";
    const expression = normalizeExpression(body.expression);
    const forceRetry = body.forceRetry === true;
    const cacheOnly = body.cacheOnly === true;
    const cacheKey = `wav:${language}:${voice}:${expression}:${text}`;
    const cached = getCachedTts(cacheKey);
    if (cached) {
      res.json({
        audioBase64: cached.audioBase64,
        mimeType: cached.mimeType,
        model: cached.model ?? ttsModel,
        voice,
        cached: true,
        attempts: []
      });
      return;
    }
    if (cacheOnly) {
      const cooldownState = getTtsCooldownState();
      const skippedAttempts = configuredTtsModels.map((m) => buildSkippedAttempt(m));
      res.status(429).json({
        error: buildDualFailureSummary(skippedAttempts),
        code: cooldownState.dailyQuotaExhausted ? "TTS_CACHE_MISS_QUOTA" : "TTS_COOLDOWN",
        cooldownReasonCode: cooldownState.code,
        dailyQuotaExhausted: cooldownState.dailyQuotaExhausted,
        retryAfterKnown: cooldownState.retryAfterKnown,
        retryAt: cooldownState.retryAt,
        cooldownRemainingSec: cooldownState.remainingSec,
        cooldownUntil: cooldownState.until,
        attempts: skippedAttempts
      });
      return;
    }
    const candidates = getCandidateTtsModels({ forceRetry });
    if (candidates.length === 0) {
      const cooldownState = getTtsCooldownState();
      const skippedAttempts = configuredTtsModels.map((m) => buildSkippedAttempt(m));
      res.status(429).json({
        error: cooldownState.reason || buildDualFailureSummary(skippedAttempts),
        code: "TTS_COOLDOWN",
        cooldownReasonCode: cooldownState.code,
        dailyQuotaExhausted: cooldownState.dailyQuotaExhausted,
        retryAfterKnown: cooldownState.retryAfterKnown,
        retryAt: cooldownState.retryAt,
        cooldownRemainingSec: cooldownState.remainingSec,
        cooldownUntil: cooldownState.until,
        attempts: skippedAttempts
      });
      return;
    }
    const attempts = configuredTtsModels.filter((m) => !candidates.includes(m)).map((m) => buildSkippedAttempt(m));
    let fallbackFrom = attempts.length > 0 ? attempts[0].model : null;
    let switchedReason = attempts.length > 0 ? `${attempts[0].httpStatus} ${attempts[0].code} (cooldown)` : null;
    let lastMappedError = null;
    for (let i = 0; i < candidates.length; i++) {
      const candidateModel = candidates[i];
      const role = candidateModel === ttsModel ? "primary" : "backup";
      const isBackup = role === "backup";
      const attemptStart = performance.now();
      let didTimeout = false;
      const upstreamAbort = new AbortController();
      const timeoutTimer = setTimeout(() => {
        didTimeout = true;
        upstreamAbort.abort("TTS_TIMEOUT");
      }, ttsTimeoutMs);
      try {
        const interaction = await raceWithTimeout(
          clients.audioAi.interactions.create(
            {
              model: candidateModel,
              input: [
                {
                  type: "text",
                  text,
                  annotations: [
                    {
                      type: "speech_metadata",
                      style: getSpeechStyleForExpression(expression, language)
                    }
                  ]
                }
              ],
              response_format: { type: "audio" },
              generation_config: {
                speech_config: [{ language, voice }]
              },
              store: false
            },
            {
              retries: { strategy: "none" },
              timeout_ms: ttsTimeoutMs,
              signal: upstreamAbort.signal,
              fetch_options: { signal: upstreamAbort.signal }
            }
          ),
          ttsTimeoutMs + 250,
          "TTS"
        );
        const totalMs = Math.round(performance.now() - attemptStart);
        const audio = interaction.output_audio;
        if (!audio?.data) {
          const emptyErr = {
            status: 502,
            code: "EMPTY_AUDIO",
            message: "\u0644\u0645 \u064A\u0631\u062C\u0639 \u062E\u0627\u062F\u0645 Gemini TTS \u0623\u064A \u0628\u064A\u0627\u0646\u0627\u062A \u0635\u0648\u062A\u064A\u0629 (EMPTY_AUDIO).",
            isRateLimit: false,
            isDailyQuota: false,
            isTransient: true,
            retryAfterSec: null,
            detail: "empty unary audio"
          };
          lastMappedError = emptyErr;
          recordTtsModelFailure(candidateModel, emptyErr);
          attempts.push({
            model: candidateModel,
            role,
            httpStatus: 502,
            code: "EMPTY_AUDIO",
            reason: emptyErr.message,
            headersMs: null,
            firstAudioMs: null,
            durationMs: totalMs,
            bytes: 0,
            switchedReason: isBackup ? switchedReason : null
          });
          if (i + 1 < candidates.length) {
            fallbackFrom = candidateModel;
            switchedReason = "502 EMPTY_AUDIO";
            continue;
          }
          res.status(502).json({
            error: attempts.length > 1 ? buildDualFailureSummary(attempts) : emptyErr.message,
            code: emptyErr.code,
            model: candidateModel,
            attempts
          });
          return;
        }
        const bytes = Buffer.from(audio.data, "base64").length;
        recordTtsModelSuccess(candidateModel, { firstAudioMs: totalMs, totalMs, bytes });
        attempts.push({
          model: candidateModel,
          role,
          httpStatus: 200,
          code: "OK",
          reason: "\u062A\u0645 \u062A\u0648\u0644\u064A\u062F \u0627\u0644\u0635\u0648\u062A \u0628\u0646\u062C\u0627\u062D",
          headersMs: null,
          firstAudioMs: totalMs,
          durationMs: totalMs,
          bytes,
          switchedReason: isBackup ? switchedReason : null
        });
        console.info(
          `[HIMAZZ TTS] model=${candidateModel} role=${role} backup=${isBackup} switchedReason="${switchedReason ?? "none"}" voice=${voice} lang=${language} mode=unary chars=${text.length} status=200 totalMs=${totalMs} bytes=${bytes} forceRetry=${forceRetry}`
        );
        setCachedTts(cacheKey, {
          audioBase64: audio.data,
          mimeType: audio.mime_type || "audio/wav",
          model: candidateModel,
          createdAt: Date.now()
        });
        res.json({
          audioBase64: audio.data,
          mimeType: audio.mime_type || "audio/wav",
          model: candidateModel,
          isBackup,
          fallbackFrom: isBackup ? fallbackFrom ?? ttsModel : null,
          switchedReason: isBackup ? switchedReason : null,
          voice,
          totalMs,
          bytes,
          cached: false,
          attempts
        });
        return;
      } catch (err) {
        const totalMs = Math.round(performance.now() - attemptStart);
        const mapped = mapGeminiError(err, { isTts: true, didTimeout });
        lastMappedError = mapped;
        recordTtsModelFailure(candidateModel, mapped);
        attempts.push({
          model: candidateModel,
          role,
          httpStatus: mapped.status,
          code: mapped.code,
          reason: mapped.message,
          headersMs: null,
          firstAudioMs: null,
          durationMs: totalMs,
          bytes: 0,
          switchedReason: isBackup ? switchedReason : null
        });
        console.error(
          `[HIMAZZ TTS] model=${candidateModel} role=${role} backup=${isBackup} switchedReason="${switchedReason ?? "none"}" voice=${voice} lang=${language} mode=unary chars=${text.length} status=${mapped.status} code=${mapped.code} retryAfter=${mapped.retryAfterSec ?? "none"} totalMs=${totalMs} forceRetry=${forceRetry} detail="${mapped.detail}"`
        );
        if (mapped.isTransient && i + 1 < candidates.length) {
          fallbackFrom = candidateModel;
          switchedReason = `${mapped.status} ${mapped.code}`;
          continue;
        }
        break;
      } finally {
        clearTimeout(timeoutTimer);
      }
    }
    const mappedOut = lastMappedError ?? {
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      message: "\u062A\u0639\u0630\u0631 \u062A\u0648\u0644\u064A\u062F \u0627\u0644\u0635\u0648\u062A \u0645\u0646 Gemini TTS \u062D\u0627\u0644\u064A\u0627\u064B."
    };
    const latestCd = getTtsCooldownState();
    const lastModel = attempts[attempts.length - 1]?.model ?? ttsModel;
    const modelState = getTtsModelState(lastModel);
    const modelCdSec = getRemainingCooldownSec(modelState.cooldownUntil);
    res.status(mappedOut.status).json({
      error: attempts.length > 1 ? buildDualFailureSummary(attempts) : mappedOut.message,
      code: latestCd.active ? "TTS_COOLDOWN" : mappedOut.code,
      cooldownReasonCode: modelState.cooldownCode ?? mappedOut.code,
      cooldownRemainingSec: modelCdSec,
      cooldownUntil: modelCdSec > 0 ? modelState.cooldownUntil : null,
      attempts
    });
  });
  app.post("/api/stt", sttLimiter, async (req, res) => {
    if (providerConfig.sttProvider === "groq") {
      const body2 = req.body;
      if (!body2 || typeof body2.audioBase64 !== "string" || !body2.audioBase64.trim()) {
        res.status(400).json({ error: "\u0628\u064A\u0627\u0646\u0627\u062A \u0627\u0644\u0635\u0648\u062A \u0645\u0637\u0644\u0648\u0628\u0629." });
        return;
      }
      const cleanBase642 = body2.audioBase64.trim();
      if (cleanBase642.length > MAX_AUDIO_BASE64_LEN || !/^[A-Za-z0-9+/=]+$/.test(cleanBase642)) {
        res.status(400).json({ error: "\u0645\u0644\u0641 \u0627\u0644\u0635\u0648\u062A \u063A\u064A\u0631 \u0635\u0627\u0644\u062D \u0623\u0648 \u062D\u062C\u0645\u0647 \u0643\u0628\u064A\u0631 \u062C\u062F\u0627\u064B." });
        return;
      }
      const rawMime2 = typeof body2.mimeType === "string" ? body2.mimeType.split(";")[0].trim().toLowerCase() : "audio/webm";
      const mimeType2 = ALLOWED_AUDIO_MIMES.includes(rawMime2) ? rawMime2 : "audio/webm";
      const language2 = typeof body2.language === "string" && ALLOWED_LANGUAGES.includes(body2.language) ? body2.language : "ar-EG";
      const sttAdapter = createExternalSttAdapter("groq", providerConfig, {
        fetchFn: options.providerFetch
      });
      if (!sttAdapter || !sttAdapter.isConfigured()) {
        res.status(503).json({
          error: "\u062E\u062F\u0645\u0629 Groq Whisper STT \u063A\u064A\u0631 \u0645\u062A\u0627\u062D\u0629 \u0644\u0623\u0646 \u0645\u0641\u062A\u0627\u062D GROQ_API_KEY \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637.",
          code: "MISSING_API_KEY"
        });
        return;
      }
      try {
        const result = await sttAdapter.transcribe({ audioBase64: cleanBase642, mimeType: mimeType2, language: language2 });
        res.json(result);
      } catch (err) {
        const pErr = err instanceof ProviderError ? err : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
          status: 502,
          provider: "Groq Whisper"
        });
        console.error(`[HIMAZZ /api/stt] provider=groq status=${pErr.status} code=${pErr.code}`);
        res.status(pErr.status).json({ error: pErr.message, code: pErr.code });
      }
      return;
    }
    const clients = clientFactory();
    if (!clients) {
      res.status(503).json({
        error: "\u062E\u062F\u0645\u0629 \u062A\u0641\u0631\u064A\u063A \u0627\u0644\u0635\u0648\u062A \u063A\u064A\u0631 \u0645\u062A\u0627\u062D\u0629 \u0644\u0623\u0646 \u0645\u0641\u062A\u0627\u062D GEMINI_API_KEY \u0645\u0634 \u0645\u062A\u0638\u0628\u0637.",
        code: "MISSING_API_KEY"
      });
      return;
    }
    const body = req.body;
    if (!body || typeof body.audioBase64 !== "string" || !body.audioBase64.trim()) {
      res.status(400).json({ error: "\u0628\u064A\u0627\u0646\u0627\u062A \u0627\u0644\u0635\u0648\u062A \u0645\u0637\u0644\u0648\u0628\u0629." });
      return;
    }
    const cleanBase64 = body.audioBase64.trim();
    if (cleanBase64.length > MAX_AUDIO_BASE64_LEN || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
      res.status(400).json({ error: "\u0645\u0644\u0641 \u0627\u0644\u0635\u0648\u062A \u063A\u064A\u0631 \u0635\u0627\u0644\u062D \u0623\u0648 \u062D\u062C\u0645\u0647 \u0643\u0628\u064A\u0631 \u062C\u062F\u0627\u064B." });
      return;
    }
    const rawMime = typeof body.mimeType === "string" ? body.mimeType.split(";")[0].trim().toLowerCase() : "audio/webm";
    const mimeType = ALLOWED_AUDIO_MIMES.includes(rawMime) ? rawMime : "audio/webm";
    const language = typeof body.language === "string" && ALLOWED_LANGUAGES.includes(body.language) ? body.language : "ar-EG";
    try {
      const interaction = await clients.audioAi.interactions.create({
        model: STT_MODEL,
        input: [
          {
            type: "audio",
            data: cleanBase64,
            mime_type: mimeType
          },
          {
            type: "text",
            text: language === "ar-EG" ? "Transcribe this Egyptian Arabic speech accurately. Output only the spoken transcript." : "Transcribe this audio accurately. Output only the spoken transcript."
          }
        ],
        store: false
      });
      res.json({
        transcript: (interaction.output_text || "").trim(),
        model: STT_MODEL
      });
    } catch (err) {
      const mapped = mapGeminiError(err);
      console.error(`[HIMAZZ /api/stt] status=${mapped.status} code=${mapped.code}`);
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "\u0627\u0644\u0645\u0633\u0627\u0631 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." });
  });
  return app;
}
async function startServer() {
  const app = createApiApp();
  const isProd = process.env.NODE_ENV === "production";
  const serveStatic = (process.env.SERVE_STATIC || "").trim().toLowerCase() !== "false";
  if (!serveStatic) {
    console.log("HIMAZZ AI running in API-only mode (SERVE_STATIC=false).");
  } else if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir, { index: false }));
    app.get("*", (req, res) => {
      const requested = path.resolve(distDir, "." + req.path);
      if (requested.startsWith(distDir + path.sep) && fs.existsSync(requested) && fs.statSync(requested).isFile()) {
        res.sendFile(requested);
        return;
      }
      res.sendFile(path.join(distDir, "index.html"));
    });
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`HIMAZZ AI server listening on http://localhost:${PORT}`);
  });
}
var isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  startServer().catch((err) => {
    console.error("Failed to start HIMAZZ AI server:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
export {
  BACKUP_CHAT_MODEL,
  CHAT_MODEL,
  ExpressionTagStreamParser,
  HIMAZZ_IDENTITY_AR,
  OPENAI_TTS_MODEL,
  STT_MODEL,
  TTS_BACKUP_MODEL,
  TTS_MODEL,
  classifyQuestionComplexity,
  createApiApp
};
