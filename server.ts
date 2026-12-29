import { GoogleGenAI } from '@google/genai';
import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { createExternalAiAdapter } from './server/providers/ai/index.ts';
import {
  isOriginAllowed,
  loadProviderConfig,
  validateProviderConfig,
} from './server/providers/config.ts';
import { createExternalSttAdapter } from './server/providers/stt/index.ts';
import {
  buildRegistrySummary,
  buildVoiceIdentityProfile,
  createExternalTtsAdapter,
  evaluateProviderIdentity,
  isSafeEndpointUrl,
  isValidElevenLabsVoiceId,
  TTS_MODEL_REGISTRY,
} from './server/providers/tts/index.ts';
import {
  type ProviderHealthSummary,
  ProviderError,
  redactSecrets,
  type TtsProviderId,
} from './server/providers/types.ts';
import { VOICE_CONSISTENCY_TEST_SET, type VoiceBenchmarkEntryResult } from './src/lib/voiceBenchmark.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
// Free-tier eligible primary & backup Gemini models (no paid service or new key required)
export const CHAT_MODEL = (process.env.GEMINI_CHAT_MODEL || 'gemini-3.5-flash-lite').trim();
export const BACKUP_CHAT_MODEL = (process.env.GEMINI_BACKUP_CHAT_MODEL || 'gemini-helium').trim();
export const TTS_MODEL = (process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts').trim();
export const TTS_BACKUP_MODEL = (process.env.GEMINI_BACKUP_TTS_MODEL || 'gemini-3.8-flash-tts').trim();
export const STT_MODEL = (process.env.GEMINI_STT_MODEL || 'gemini-3.5-transcribe').trim();

const ALLOWED_EXPRESSIONS = ['normal', 'happy', 'sad', 'excited', 'confused', 'thinking', 'tired'] as const;
const ALLOWED_VOICES = ['Puck', 'Zephyr', 'Charon', 'Kore', 'Fenrir'] as const;
const ALLOWED_LANGUAGES = ['ar-EG', 'en-US'] as const;
const ALLOWED_AUDIO_MIMES = ['audio/webm', 'audio/mp3', 'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp4'] as const;

export type Expression = (typeof ALLOWED_EXPRESSIONS)[number];
type Voice = (typeof ALLOWED_VOICES)[number];
type Language = (typeof ALLOWED_LANGUAGES)[number];
export type QuestionComplexity = 'simple' | 'educational' | 'complex';

const MAX_MESSAGE_LEN = 2000;
const MAX_TTS_LEN = 1200;
const MAX_HISTORY_TURNS = 10;
const MAX_AUDIO_BASE64_LEN = 6_000_000;
const CHAT_TIMEOUT_MS = 22_000;
const CHAT_STREAM_IDLE_TIMEOUT_MS = 12_000;
const TTS_TIMEOUT_MS = 18_000;
export const OPENAI_TTS_MODEL = (process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts').trim();
const TRANSIENT_COOLDOWN_MS = 30_000; // Short cooldown for per-minute/burst 429s
const QUOTA_COOLDOWN_MS = 15 * 60_000; // Chat AI daily quota cooldown (isolated per model)
const MAX_RETRY_AFTER_MS = 48 * 60 * 60 * 1000; // Sanity cap for provider Retry-After header (48h)
const FORCE_RETRY_MIN_GAP_MS = 5_000; // Safety gap when user explicitly taps Replay on transient errors

export interface TtsAttemptReport {
  model: string;
  role: 'primary' | 'backup' | 'external';
  httpStatus: number;
  code: string;
  reason: string;
  headersMs: number | null;
  firstAudioMs: number | null;
  durationMs: number;
  bytes: number;
  switchedReason?: string | null;
}

// Lightweight in-memory LRU cache for repeated TTS phrases (avoids duplicate API calls)
const MAX_TTS_CACHE = 40;
interface CachedAudio {
  audioBase64: string;
  mimeType: string;
  sampleRate?: number;
  model?: string;
  createdAt: number;
}

export interface InteractionRequestOptions {
  retries?: { strategy: 'none' };
  timeout_ms?: number;
  signal?: AbortSignal;
  fetch_options?: { signal?: AbortSignal };
}

export interface InteractionsClientLike {
  interactions: {
    create(params: Record<string, unknown>, options?: InteractionRequestOptions): Promise<any>;
  };
}

export interface ApiAppOptions {
  /** Optional dependency injection strictly for automated offline tests (no real quota consumed). */
  clientFactory?: () => { ai: InteractionsClientLike; audioAi: InteractionsClientLike } | null;
  /** Optional independent-key external TTS fetch injection strictly for automated offline tests. */
  externalTtsFetch?: typeof fetch;
  /** Optional OpenAI API key override for automated offline tests. */
  openaiApiKey?: string;
  /** Optional env override strictly for automated offline tests. */
  env?: NodeJS.ProcessEnv;
  /** Optional fetch override for external provider adapters in offline tests. */
  providerFetch?: typeof fetch;
  /** Optional clock override for deterministic cooldown recovery tests. */
  now?: () => number;
  chatTimeoutMs?: number;
  chatStreamIdleTimeoutMs?: number;
  ttsTimeoutMs?: number;
  primaryModel?: string;
  backupModel?: string;
  ttsModel?: string;
  backupTtsModel?: string;
}

function getGeminiKey(): string {
  return (process.env.GEMINI_API_KEY || '').trim();
}

let cachedKey = '';
let cachedAi: GoogleGenAI | null = null;
let cachedAudioAi: GoogleGenAI | null = null;

function defaultClientFactory(): { ai: InteractionsClientLike; audioAi: InteractionsClientLike } | null {
  const apiKey = getGeminiKey();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  if (!cachedAi || !cachedAudioAi || cachedKey !== apiKey) {
    cachedKey = apiKey;
    cachedAi = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        timeout: CHAT_TIMEOUT_MS,
        // Avoid blind SDK retries so transient errors fail over fast to the backup model.
        retryOptions: { attempts: 1 },
      },
    });
    cachedAudioAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        timeout: TTS_TIMEOUT_MS,
        // Disable SDK-level blind retries so 429/401/403/404 surface immediately (~120ms) instead of stalling 32s!
        retryOptions: { attempts: 1 },
      },
    });
  }
  return { ai: cachedAi, audioAi: cachedAudioAi };
}

export const HIMAZZ_IDENTITY_AR = 'أنا HIMAZZ، المساعد الذكي بتاعك. عملني إبراهيم محمد.';

/**
 * Classifies prompt complexity to choose optimal thinking level, output token budget, and context window.
 */
export function classifyQuestionComplexity(message: string): {
  complexity: QuestionComplexity;
  thinkingLevel: 'minimal' | 'low';
  maxOutputTokens: number;
  maxHistoryTurns: number;
  maxHistoryChars: number;
} {
  const text = message.trim();
  const lower = text.toLowerCase();

  const complexRe =
    /(اكتب\s+كود|برمج|دالة|كود|خطأ\s+برمجي|مقارنة\s+تفصيلية|بالتفصيل|خطوة\s+بخطوة|write\s+code|debug|algorithm|refactor|architecture|detailed|compare|essay|prove)/i;
  if (complexRe.test(lower) || text.length > 220) {
    return {
      complexity: 'complex',
      thinkingLevel: 'low',
      maxOutputTokens: 950,
      maxHistoryTurns: 10,
      maxHistoryChars: 600,
    };
  }

  const educationalRe =
    /(اشرح|شرح|يعني\s+إيه|ليه|إزاي|قانون|فيزياء|كيمياء|أحياء|رياضيات|تاريخ|جغرافيا|معادلة|نظرية|درس|واجب|سؤال\s+مدرس|explain|why\s+does|how\s+does|formula|theorem|physics|chemistry|biology|math|history|lesson)/i;
  if (educationalRe.test(lower) || text.length > 85) {
    return {
      complexity: 'educational',
      thinkingLevel: 'low',
      maxOutputTokens: 520,
      maxHistoryTurns: 6,
      maxHistoryChars: 480,
    };
  }

  return {
    complexity: 'simple',
    thinkingLevel: 'minimal',
    maxOutputTokens: 360,
    maxHistoryTurns: 2,
    maxHistoryChars: 320,
  };
}

function buildSystemInstruction(language: Language, complexity: QuestionComplexity): string {
  const lengthRule =
    complexity === 'simple'
      ? 'رد باختصار شديد وطبيعي ومباشر (جملة أو جملتين بس، بدون حشو).'
      : complexity === 'educational'
        ? 'اشرح ببساطة ووضوح في خطوات قصيرة وسلسة مناسبة للقراءة الصوتية.'
        : 'ادّي إجابة واضحة ومنظمة خطوة بخطوة بدون حشو أو مقدمات روبوتية.';

  const langRule =
    language === 'en-US'
      ? 'Reply in calm, warm, lively natural English unless asked in Arabic. Sound like a thoughtful friend, never robotic or stiff. Do not repeat greetings or re-introduce yourself in ongoing turns. Identity (only when asked who you are or who made you): "I am HIMAZZ, your smart AI assistant. Ibrahim Mohamed created me."'
      : `باللهجة المصرية العامية الهادية والدافية بطابع إسكندراني خفيف وطبيعي (أو إنجليزي لو السؤال إنجليزي). اتكلم كصديق ذكي وحقيقي مش كروبوت أو خدمة عملاء. تجنّب الفصحى المتخشبة أو العامية المبالغ فيها، وما تكررش نفس التحية أو تعريف نفسك في كل رد. الهوية الدائمة (قولها بالنص بس لما تُسأل إنت مين أو مين عملك): "${HIMAZZ_IDENTITY_AR}".`;

  const voiceIdentityRule =
    language === 'en-US'
      ? 'You are a real voice assistant with speech capability. If audio output is temporarily paused due to service quota limits, describe it as temporary while text chat keeps working normally — NEVER claim you are text-only or permanently unable to speak.'
      : 'أنت مساعد صوتي حقيقي عندك قدرة كلام طبيعية. لو الصوت متوقف مؤقتاً بسبب استنفاد حصة خدمة الصوت، قول بوضوح إن ده توقف مؤقت وإن الرد النصي شغال تمام — وأبداً ما تقولش إنك "نص كتابة" أو إنك "مش بقدر أتكلم بصوتي" بشكل دائم.';

  const personalityRule =
    language === 'en-US'
      ? [
          'Stay context-aware: connect smoothly to previous messages in the conversation instead of treating each message in isolation.',
          'Read the user tone naturally: react with humor/warmth to jokes ([happy]/[excited]), genuine enthusiasm to exciting news ([excited]), calm clarity when they seem confused ([confused] or [thinking]), surprise when unexpected, and gentle empathy when frustrated or tired ([sad] or [tired]).',
          'When it naturally helps move the chat forward, end with one short relevant follow-up question — never pushy, never on every single reply.',
          'Do not pretend to know things you are unsure about; say honestly when uncertain and never invent sources.',
        ].join(' ')
      : [
          'خليك واعي بسياق الكلام السابق واربط ردك بالرسائل اللي قبل كده طبيعي من غير ما تتعامل مع كل رسالة كأنها معزولة.',
          'لاحظ إحساس المستخدم ونبرته: لو قال نكتة أو حاجة مضحكة اتفاعل بخفة دم مصرية لطيفة وابتسم/اضحك بأسلوب طبيعي ([happy] أو [excited])؛ لو متحمس فرحله بجد ([excited])؛ لو متلخبط أو مستغرب اشرحله بهدوء ([confused] أو [thinking])؛ لو متضايق أو تعبان طمّنه بلطف ودفء ([sad] أو [tired]).',
          'لما يكون مناسب، اختم بسؤال متابعة قصير وطبيعي مرتبط بالموضوع يفتح كلام مفيد — من غير إلحاح ومن غير ما تسأل في كل رد.',
          'لو مش متأكد قول بصراحة إنك مش متأكد وما تخترعش معلومات أو مصادر.',
        ].join(' ');

  return [
    `أنت HIMAZZ، شاب مصري إسكندراني ذكي، هادي، ودود وخفيف الدم، عمله إبراهيم محمد.`,
    langRule,
    voiceIdentityRule,
    personalityRule,
    lengthRule,
    'ابدأ ردك دايماً بوسم تعبير واحد فقط من: [normal] [happy] [sad] [excited] [confused] [thinking] [tired] ثم اكتب الرد مباشرة بدون أي JSON.',
  ].join('\n');
}

export class ExpressionTagStreamParser {
  private decided = false;
  private head = '';

  public push(chunk: string): { expression?: Expression; text: string } {
    if (this.decided) {
      return { text: chunk };
    }
    this.head += chunk;
    const trimmedStart = this.head.trimStart();
    if (!trimmedStart) {
      return { text: '' };
    }
    if (!trimmedStart.startsWith('[')) {
      this.decided = true;
      const text = this.head;
      this.head = '';
      return { expression: 'normal', text };
    }
    const closeIdx = trimmedStart.indexOf(']');
    if (closeIdx !== -1) {
      this.decided = true;
      const rawTag = trimmedStart.slice(1, closeIdx);
      const rest = trimmedStart.slice(closeIdx + 1).replace(/^\s+/, '');
      this.head = '';
      return {
        expression: normalizeExpression(rawTag),
        text: rest,
      };
    }
    if (trimmedStart.length > 20) {
      this.decided = true;
      const text = this.head;
      this.head = '';
      return { expression: 'normal', text };
    }
    return { text: '' };
  }

  public flush(): { expression?: Expression; text: string } {
    if (this.decided) return { text: '' };
    this.decided = true;
    const text = this.head;
    this.head = '';
    return { expression: 'normal', text };
  }
}

function getSpeechStyleForExpression(expression: Expression, language: Language): string {
  if (language === 'en-US') {
    const enMap: Record<Expression, string> = {
      normal: 'Friendly, youthful, clear, natural voice',
      happy: 'Warm, cheerful, smiling youthful voice',
      sad: 'Gentle, empathetic, soft tone',
      excited: 'Energetic, bright, enthusiastic voice',
      confused: 'Curious, questioning, friendly tone',
      thinking: 'Thoughtful, clear tutor tone',
      tired: 'Calm, relaxed, soft tone',
    };
    return enMap[expression];
  }
  const arMap: Record<Expression, string> = {
    normal: 'Natural youthful Egyptian Alexandrian Arabic, clear and warm',
    happy: 'Warm, cheerful youthful Egyptian Alexandrian Arabic',
    sad: 'Gentle, empathetic Egyptian Alexandrian Arabic',
    excited: 'Energetic, enthusiastic Egyptian Alexandrian Arabic',
    confused: 'Curious, friendly Egyptian Alexandrian Arabic',
    thinking: 'Clear, calm Egyptian Alexandrian Arabic tutor',
    tired: 'Soft, relaxed Egyptian Alexandrian Arabic',
  };
  return arMap[expression];
}

interface RateBucket {
  timestamps: number[];
}

function createRateLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, RateBucket>();
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = (req.ip || req.socket.remoteAddress || 'unknown').slice(0, 64);
    const now = Date.now();
    const bucket = buckets.get(ip) ?? { timestamps: [] };
    bucket.timestamps = bucket.timestamps.filter((t) => now - t < windowMs);
    if (bucket.timestamps.length >= maxRequests) {
      res.status(429).json({
        error: 'وصلت للحد المسموح من الطلبات في الدقيقة. استنى شوية وجرب تاني.',
        code: 'RATE_LIMITED',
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

function normalizeExpression(raw: unknown): Expression {
  if (typeof raw !== 'string') return 'normal';
  const cleaned = raw.trim().toLowerCase();
  return (ALLOWED_EXPRESSIONS as readonly string[]).includes(cleaned)
    ? (cleaned as Expression)
    : 'normal';
}

function stripControlChars(input: string): string {
  return input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function sanitizeLogText(input: unknown): string {
  const secrets = [
    getGeminiKey(),
    process.env.OPENAI_API_KEY || '',
    process.env.ELEVENLABS_API_KEY || '',
    process.env.AZURE_SPEECH_KEY || '',
    process.env.GROQ_API_KEY || '',
    process.env.OPENROUTER_API_KEY || '',
  ].filter((s) => s.length > 6);
  return redactSecrets(String(input ?? ''), secrets)
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 260);
}

function parseRetryAfterSec(err: unknown, rawMessage: string): number | null {
  if (err && typeof err === 'object') {
    const rec = err as {
      headers?: { get?: (k: string) => string | null } | Record<string, string>;
      response?: { headers?: { get?: (k: string) => string | null } | Record<string, string> };
    };
    const headers = rec.headers ?? rec.response?.headers;
    const rawHeader =
      headers && typeof (headers as { get?: unknown }).get === 'function'
        ? (headers as { get: (k: string) => string | null }).get('retry-after')
        : headers && typeof headers === 'object'
          ? (headers as Record<string, string>)['retry-after'] ??
            (headers as Record<string, string>)['Retry-After']
          : null;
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

function mapGeminiError(
  err: unknown,
  opts: { isTts?: boolean; didTimeout?: boolean; clientAborted?: boolean } = {}
): {
  status: number;
  code: string;
  message: string;
  isRateLimit: boolean;
  isDailyQuota: boolean;
  isTransient: boolean;
  retryAfterSec: number | null;
  detail: string;
} {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const detail = sanitizeLogText(rawMessage);
  const lower = rawMessage.toLowerCase();
  const explicitStatus =
    err && typeof err === 'object' && 'statusCode' in err && typeof (err as { statusCode?: unknown }).statusCode === 'number'
      ? (err as { statusCode: number }).statusCode
      : err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 0;

  if (opts.clientAborted) {
    return {
      status: 499,
      code: 'CLIENT_ABORT',
      message: 'تم إلغاء الطلب بناءً على مقاطعة المستخدم.',
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: false,
      retryAfterSec: null,
      detail,
    };
  }

  if (
    explicitStatus === 401 ||
    lower.includes('api_key_invalid') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized')
  ) {
    return {
      status: 401,
      code: 'AUTH_UNAUTHORIZED',
      message: 'مفتاح Gemini API غير صالح أو غير مصرح به (401). اتأكد من إعداده في لوحة Settings > Secrets.',
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: false,
      retryAfterSec: null,
      detail,
    };
  }

  if (explicitStatus === 403 || lower.includes('permission_denied') || lower.includes('forbidden')) {
    return {
      status: 403,
      code: 'AUTH_FORBIDDEN',
      message: 'مفتاح Gemini API لا يملك صلاحية الوصول للخدمة أو الموديل المطلوب (403).',
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: false,
      retryAfterSec: null,
      detail,
    };
  }

  if (
    explicitStatus === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('too_many_requests') ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  ) {
    const retryAfterSec = parseRetryAfterSec(err, rawMessage);
    const explicitPerMinute =
      lower.includes('per minute') ||
      lower.includes('requests_per_minute') ||
      lower.includes('rpm');
    const explicitPerDay =
      lower.includes('requests per day') ||
      lower.includes('requests_per_day') ||
      lower.includes('perday') ||
      lower.includes('insufficient_quota') ||
      lower.includes('exceeded your current quota') ||
      (!explicitPerMinute && lower.includes('per day'));
    // Only treat as daily quota if explicitly per-day/insufficient_quota OR Retry-After exceeds 5 minutes
    const isDaily = explicitPerDay || (retryAfterSec !== null && retryAfterSec > 300 && !explicitPerMinute);
    const prefix = opts.isTts ? 'TTS' : 'AI';
    return {
      status: 429,
      code: isDaily ? `${prefix}_DAILY_QUOTA` : `${prefix}_RATE_LIMITED`,
      message: isDaily
        ? 'تم استنفاد الحصة اليومية للموديل حالياً (429).'
        : 'تم تجاوز حد الطلبات في الدقيقة مؤقتاً (429).',
      isRateLimit: true,
      isDailyQuota: isDaily,
      isTransient: true,
      retryAfterSec,
      detail,
    };
  }

  if (explicitStatus === 404 || lower.includes('not_found') || lower.includes('model not found')) {
    return {
      status: 404,
      code: 'MODEL_NOT_FOUND',
      message: 'الموديل المطلوب غير متاح على نقطة API الحالية (404).',
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: true,
      retryAfterSec: null,
      detail,
    };
  }

  if (opts.didTimeout || explicitStatus === 504 || lower.includes('tts_timeout') || lower.includes('chat_timeout') || lower.includes('timed out') || lower.includes('timeout')) {
    return {
      status: 504,
      code: 'UPSTREAM_TIMEOUT',
      message: 'انتهت مهلة الرد من الخادم (504). تقدر تعيد المحاولة.',
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: true,
      retryAfterSec: null,
      detail,
    };
  }

  if (explicitStatus === 503 || lower.includes('503') || lower.includes('service unavailable') || lower.includes('overloaded')) {
    return {
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'الخدمة غير متاحة مؤقتاً (503). تقدر تجرب تاني بعد شوية.',
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: true,
      retryAfterSec: null,
      detail,
    };
  }

  if (explicitStatus >= 500 && explicitStatus <= 599) {
    return {
      status: explicitStatus,
      code: 'SERVER_ERROR',
      message: `حدث خطأ داخلي من خادم Gemini (${explicitStatus}). تقدر تعيد المحاولة.`,
      isRateLimit: false,
      isDailyQuota: false,
      isTransient: true,
      retryAfterSec: null,
      detail,
    };
  }

  return {
    status: 502,
    code: 'UPSTREAM_ERROR',
    message: opts.isTts
      ? 'حصل خطأ في الاتصال بخدمة الصوت العصبي. تقدر تعيد المحاولة.'
      : 'حصل خطأ في الاتصال بالذكاء الاصطناعي. سؤالك محفوظ وتقدر تعيد المحاولة.',
    isRateLimit: false,
    isDailyQuota: false,
    isTransient: true,
    retryAfterSec: null,
    detail,
  };
}

function validateChatRequest(body: unknown):
  | {
      ok: true;
      message: string;
      language: Language;
      safeHistory: Array<{ role: 'user' | 'assistant'; text: string }>;
      routing: ReturnType<typeof classifyQuestionComplexity>;
    }
  | { ok: false; status: number; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'الطلب غير صالح.' };
  }
  const b = body as { message?: unknown; history?: unknown; language?: unknown };
  if (typeof b.message !== 'string') {
    return { ok: false, status: 400, error: 'الرسالة لازم تكون نص.' };
  }
  const message = stripControlChars(b.message).trim();
  if (!message) {
    return { ok: false, status: 400, error: 'من فضلك اكتب أو قول رسالة الأول.' };
  }
  if (message.length > MAX_MESSAGE_LEN) {
    return { ok: false, status: 400, error: `الرسالة طويلة أوي. الحد الأقصى ${MAX_MESSAGE_LEN} حرف.` };
  }

  const language: Language =
    typeof b.language === 'string' && (ALLOWED_LANGUAGES as readonly string[]).includes(b.language)
      ? (b.language as Language)
      : 'ar-EG';

  const routing = classifyQuestionComplexity(message);
  const safeHistory: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  if (Array.isArray(b.history)) {
    const sliceLimit = Math.min(MAX_HISTORY_TURNS, routing.maxHistoryTurns);
    const charLimit = routing.maxHistoryChars;
    for (const item of b.history.slice(-sliceLimit)) {
      if (
        item &&
        typeof item === 'object' &&
        ((item as { role?: unknown }).role === 'user' || (item as { role?: unknown }).role === 'assistant') &&
        typeof (item as { text?: unknown }).text === 'string'
      ) {
        const text = stripControlChars((item as { text: string }).text)
          .replace(/[ \t\f\v]+/g, ' ')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
          .slice(0, charLimit);
        const role = (item as { role: 'user' | 'assistant' }).role;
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

function buildTurnInput(
  safeHistory: Array<{ role: 'user' | 'assistant'; text: string }>,
  message: string
) {
  return [
    ...safeHistory.map((turn) =>
      turn.role === 'user'
        ? { type: 'user_input' as const, content: [{ type: 'text' as const, text: turn.text }] }
        : { type: 'model_output' as const, content: [{ type: 'text' as const, text: turn.text }] }
    ),
    { type: 'user_input' as const, content: [{ type: 'text' as const, text: message }] },
  ];
}

function writeSseEvent(res: Response, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  promise.catch(() => undefined); // Prevent late SDK retry rejections from crashing Node
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}_TIMEOUT`)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function computeStreamThroughput(replyText: string, firstTokenMs: number, totalMs: number): {
  charsPerSec: number;
  approxTokensPerSec: number;
} {
  const chars = replyText.length;
  const approxTokens = chars / 3.6;
  const totalSec = Math.max(0.05, totalMs / 1000);
  const genSec = Math.max(0.05, (totalMs - firstTokenMs) / 1000);
  return {
    charsPerSec: Math.round(chars / totalSec),
    approxTokensPerSec: Number((approxTokens / genSec).toFixed(1)),
  };
}

export function createApiApp(options: ApiAppOptions = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const clientFactory = options.clientFactory ?? defaultClientFactory;
  const runtimeEnv = options.env ?? process.env;
  const providerConfig = loadProviderConfig(runtimeEnv);
  const primaryModel = options.primaryModel ?? CHAT_MODEL;
  const backupModel = options.backupModel ?? BACKUP_CHAT_MODEL;
  const chatStreamIdleTimeoutMs = options.chatStreamIdleTimeoutMs ?? CHAT_STREAM_IDLE_TIMEOUT_MS;
  const ttsModel = options.ttsModel ?? TTS_MODEL;
  const backupTtsModel =
    options.backupTtsModel !== undefined
      ? options.backupTtsModel
      : options.ttsModel !== undefined
        ? ''
        : TTS_BACKUP_MODEL;
  const configuredTtsModels = [ttsModel, backupTtsModel].filter(
    (m, idx, arr): m is string => Boolean(m) && arr.indexOf(m) === idx
  );
  const chatTimeoutMs = options.chatTimeoutMs ?? CHAT_TIMEOUT_MS;
  const ttsTimeoutMs = options.ttsTimeoutMs ?? TTS_TIMEOUT_MS;

  const nowFn = options.now ?? (() => Date.now());
  const externalTtsFetch = options.externalTtsFetch ?? fetch;
  const getOpenAiKey = (): string => {
    const raw =
      options.openaiApiKey !== undefined
        ? options.openaiApiKey
        : runtimeEnv.OPENAI_API_KEY || process.env.OPENAI_API_KEY || '';
    const trimmed = raw.trim();
    return trimmed && trimmed !== 'MY_OPENAI_API_KEY' ? trimmed : '';
  };
  const isExternalTtsConfigured = (): boolean => Boolean(getOpenAiKey());
  const isElevenLabsConfigured = (): boolean =>
    Boolean(providerConfig.elevenlabsApiKey && providerConfig.elevenlabsVoiceId);
  const isAzureTtsConfigured = (): boolean =>
    Boolean(providerConfig.azureSpeechKey && providerConfig.azureSpeechRegion);
  const isClonedTtsConfigured = (): boolean =>
    Boolean(isSafeEndpointUrl(providerConfig.clonedTtsUrl) && providerConfig.voiceRefAudioId);
  const voiceIdentityProfile = buildVoiceIdentityProfile({
    referenceAudioId: providerConfig.voiceRefAudioId,
    strictIdentity: providerConfig.strictVoiceIdentity,
  });
  const isTtsProviderConfigured = (provider: TtsProviderId): boolean => {
    switch (provider) {
      case 'gemini':
        return Boolean(clientFactory());
      case 'cloned':
        return isClonedTtsConfigured();
      case 'elevenlabs':
        return isElevenLabsConfigured();
      case 'azure':
        return isAzureTtsConfigured();
      case 'openai':
        return isExternalTtsConfigured();
    }
  };
  const getTtsFallbackOrder = (): TtsProviderId[] => {
    const order: TtsProviderId[] = [...providerConfig.ttsFallbackOrder];
    if (
      !providerConfig.ttsFallbackOrderExplicit &&
      providerConfig.ttsProvider === 'gemini' &&
      isClonedTtsConfigured() &&
      !order.includes('cloned')
    ) {
      order.push('cloned');
    }
    if (
      !providerConfig.ttsFallbackOrderExplicit &&
      providerConfig.ttsProvider === 'gemini' &&
      isExternalTtsConfigured() &&
      !order.includes('openai')
    ) {
      order.push('openai');
    }
    return order;
  };
  const evaluateRuntimeProviderIdentity = (provider: TtsProviderId) => {
    const order = getTtsFallbackOrder();
    const isSingleExplicitPrimary =
      order.length === 1 && providerConfig.ttsProvider === provider && provider !== 'gemini';
    return evaluateProviderIdentity({
      provider,
      isSingleExplicitPrimary,
      strictVoiceIdentity: providerConfig.strictVoiceIdentity,
      referenceAudioConfigured: Boolean(providerConfig.voiceRefAudioId),
      elevenlabsVoiceIdConfigured: Boolean(providerConfig.elevenlabsVoiceId),
      minSimilarityThreshold: voiceIdentityProfile.minSimilarityThreshold,
    });
  };
  const getTtsProviderStateKey = (provider: TtsProviderId): string => {
    if (provider === 'openai') return 'openai-tts';
    return provider;
  };
  const isProviderRetryAllowed = (provider: TtsProviderId, opts: { forceRetry?: boolean } = {}): boolean => {
    if (!isTtsProviderConfigured(provider)) return false;
    if (provider === 'gemini') {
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
  const mapVoiceToOpenAi = (voice: Voice): string => {
    switch (voice) {
      case 'Charon':
        return 'onyx';
      case 'Fenrir':
        return 'echo';
      case 'Kore':
        return 'nova';
      case 'Zephyr':
        return 'sage';
      default:
        return 'ash';
    }
  };

  // Per-instance circuit breakers so each model cools down independently
  const modelCooldowns = new Map<string, number>();
  interface TtsModelState {
    cooldownUntil: number; // 0 = ready, finite future = timed wait, Infinity = daily quota exhausted with unknown reset
    dailyQuotaExhausted: boolean;
    retryAfterKnown: boolean;
    retryAt: number | null;
    cooldownReason: string | null;
    cooldownCode: string | null;
    lastError: { status: number; code: string; message: string; at: number } | null;
    verified: boolean;
    lastFirstAudioMs: number | null;
    lastTotalMs: number | null;
    lastBytes: number | null;
    lastVerifiedAt: number | null;
  }
  const createEmptyTtsState = (): TtsModelState => ({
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
    lastVerifiedAt: null,
  });
  const ttsStates = new Map<string, TtsModelState>();
  const externalTtsState = createEmptyTtsState();
  const elevenlabsTtsState = createEmptyTtsState();
  const azureTtsState = createEmptyTtsState();
  const clonedTtsState = createEmptyTtsState();
  const clearExpiredTtsState = (st: TtsModelState): void => {
    if (Number.isFinite(st.cooldownUntil) && st.cooldownUntil > 0 && nowFn() >= st.cooldownUntil) {
      st.cooldownUntil = 0;
      st.dailyQuotaExhausted = false;
      st.retryAfterKnown = false;
      st.retryAt = null;
      st.cooldownReason = null;
      st.cooldownCode = null;
    }
  };
  const getTtsModelState = (model: string): TtsModelState => {
    if (model === 'openai-tts') {
      clearExpiredTtsState(externalTtsState);
      return externalTtsState;
    }
    if (model === 'elevenlabs') {
      clearExpiredTtsState(elevenlabsTtsState);
      return elevenlabsTtsState;
    }
    if (model === 'azure') {
      clearExpiredTtsState(azureTtsState);
      return azureTtsState;
    }
    if (model === 'cloned') {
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

  let lastSuccessfulTtsModel: string | null = null;
  let lastTtsError: { status: number; code: string; message: string; model: string; at: number } | null = null;
  const ttsCache = new Map<string, CachedAudio>();

  function getRemainingCooldownSec(until: number): number {
    if (!Number.isFinite(until) || until <= 0) return 0;
    return Math.max(0, Math.ceil((until - nowFn()) / 1000));
  }

  function isTtsStateBlocked(st: TtsModelState): boolean {
    clearExpiredTtsState(st);
    return st.dailyQuotaExhausted || getRemainingCooldownSec(st.cooldownUntil) > 0;
  }

  function canTryExternalTts(opts: { forceRetry?: boolean } = {}): boolean {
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

  function getCandidateTtsModels(opts: { forceRetry?: boolean } = {}): string[] {
    const now = nowFn();
    const ready = configuredTtsModels.filter((m) => !isTtsStateBlocked(getTtsModelState(m)));
    if (ready.length > 0) return ready;

    // On explicit user Replay, NEVER repeat impossible requests to a model with confirmed exhausted daily quota!
    // Only probe a model on a short transient cooldown if it wasn't hit in the last FORCE_RETRY_MIN_GAP_MS.
    if (opts.forceRetry && configuredTtsModels.length > 0) {
      const nonDailyCandidates = configuredTtsModels.filter((m) => !getTtsModelState(m).dailyQuotaExhausted);
      if (nonDailyCandidates.length === 0) return [];
      const target =
        backupTtsModel && nonDailyCandidates.includes(backupTtsModel)
          ? backupTtsModel
          : nonDailyCandidates[nonDailyCandidates.length - 1];
      const st = getTtsModelState(target);
      const lastErrAge = st.lastError ? now - st.lastError.at : Number.POSITIVE_INFINITY;
      if (lastErrAge >= FORCE_RETRY_MIN_GAP_MS) {
        return [target];
      }
    }
    return [];
  }

  function formatDurationCompactAr(sec: number): string {
    if (sec >= 3600) {
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      return m > 0 ? `${h}س ${m}د` : `${h}س`;
    }
    if (sec >= 60) {
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return s > 0 ? `${m}د ${s}ث` : `${m}د`;
    }
    return `${sec}ث`;
  }

  function buildDualFailureSummary(attempts: TtsAttemptReport[]): string {
    if (attempts.length === 0) {
      return 'كل محركات الصوت غير متاحة حالياً. الرد النصي شغال تمام.';
    }
    return attempts
      .map((a) => `${a.model}: HTTP ${a.httpStatus} (${a.code}) — ${a.reason}`)
      .join(' | ');
  }

  function buildSkippedAttempt(model: string, role?: 'primary' | 'backup' | 'external'): TtsAttemptReport {
    const st = getTtsModelState(model);
    const cdSec = getRemainingCooldownSec(st.cooldownUntil);
    const waitNote = st.dailyQuotaExhausted
      ? st.retryAfterKnown && cdSec > 0
        ? ` (إعادة المحاولة بعد ${formatDurationCompactAr(cdSec)})`
        : ' (موعد التجدد غير محدد من المزود)'
      : cdSec > 0
        ? ` (متبقي ${cdSec}ث)`
        : '';
    return {
      model: model === 'openai-tts' ? OPENAI_TTS_MODEL : model,
      role: role ?? (model === 'openai-tts' ? 'external' : model === ttsModel ? 'primary' : 'backup'),
      httpStatus: st.lastError?.status ?? 429,
      code: st.cooldownCode ?? st.lastError?.code ?? 'TTS_COOLDOWN',
      reason: `${st.cooldownReason || st.lastError?.message || 'غير متاح حالياً'}${waitNote}`,
      headersMs: null,
      firstAudioMs: null,
      durationMs: 0,
      bytes: 0,
      switchedReason: null,
    };
  }

  function getTtsCooldownState(): {
    active: boolean;
    dailyQuotaExhausted: boolean;
    retryAfterKnown: boolean;
    retryAt: number | null;
    remainingSec: number;
    until: number | null;
    reason: string | null;
    code: string | null;
  } {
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
        code: null,
      };
    }
    // Every configured Gemini TTS model is blocked — report the backup model's own state (never leak primary's!)
    const targetModel =
      (backupTtsModel && configuredTtsModels.includes(backupTtsModel) && backupTtsModel) ||
      configuredTtsModels[configuredTtsModels.length - 1] ||
      ttsModel;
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
      remainingSec: retryAfterKnown || (!allDailyExhausted && remainingSec > 0) ? remainingSec : 0,
      until: retryAfterKnown ? st.retryAt : !allDailyExhausted && remainingSec > 0 ? st.cooldownUntil : null,
      reason: active ? buildDualFailureSummary(attempts) : null,
      code: active ? st.cooldownCode : null,
    };
  }

  function recordTtsModelFailure(model: string, mapped: ReturnType<typeof mapGeminiError>): void {
    if (mapped.code === 'CLIENT_ABORT') return;
    const st = getTtsModelState(model);
    const now = nowFn();
    st.lastError = {
      status: mapped.status,
      code: mapped.code,
      message: mapped.message,
      at: now,
    };
    lastTtsError = { ...st.lastError, model: model === 'openai-tts' ? OPENAI_TTS_MODEL : model };
    // Only trip cooldown/exhaustion for quota/rate-limit (429), 503, or real upstream 504 timeout — STRICTLY on this model only!
    if (mapped.isRateLimit || mapped.status === 503 || mapped.status === 504) {
      if (mapped.isDailyQuota) {
        st.dailyQuotaExhausted = true;
        if (mapped.retryAfterSec !== null && mapped.retryAfterSec > 0) {
          const duration = Math.min(MAX_RETRY_AFTER_MS, mapped.retryAfterSec * 1000);
          st.retryAfterKnown = true;
          st.cooldownUntil = now + duration;
          st.retryAt = st.cooldownUntil;
        } else {
          // NEVER guess when daily quota resets if provider did not send Retry-After!
          st.retryAfterKnown = false;
          st.cooldownUntil = Number.POSITIVE_INFINITY;
          st.retryAt = null;
        }
      } else {
        st.dailyQuotaExhausted = false;
        const hasRetry = mapped.retryAfterSec !== null && mapped.retryAfterSec > 0;
        const duration = hasRetry
          ? Math.min(90_000, Math.max(15_000, mapped.retryAfterSec! * 1000))
          : TRANSIENT_COOLDOWN_MS;
        st.retryAfterKnown = hasRetry;
        st.cooldownUntil = now + duration;
        st.retryAt = st.cooldownUntil;
      }
      st.cooldownReason = mapped.message;
      st.cooldownCode = mapped.code;
    }
  }

  function recordTtsModelSuccess(
    model: string,
    stats: { firstAudioMs: number; totalMs: number; bytes: number }
  ): void {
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
    lastSuccessfulTtsModel = model === 'openai-tts' ? OPENAI_TTS_MODEL : model;
    lastTtsError = null;
  }

  async function synthesizeExternalOpenAiTts(params: {
    text: string;
    voice: Voice;
    language: Language;
    expression: Expression;
    signal?: AbortSignal;
  }): Promise<
    | { ok: true; pcmBuffer: Buffer; headersMs: number; totalMs: number; model: string }
    | { ok: false; mapped: ReturnType<typeof mapGeminiError>; headersMs: number | null; totalMs: number }
  > {
    const apiKey = getOpenAiKey();
    const attemptStart = performance.now();
    let headersMs: number | null = null;
    let didTimeout = false;
    const ctrl = new AbortController();
    const onOuterAbort = () => ctrl.abort('CLIENT_ABORT');
    params.signal?.addEventListener('abort', onOuterAbort, { once: true });
    const timer = setTimeout(() => {
      didTimeout = true;
      ctrl.abort('TTS_TIMEOUT');
    }, ttsTimeoutMs);

    try {
      const style = getSpeechStyleForExpression(params.expression, params.language);
      const resp = await externalTtsFetch('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: OPENAI_TTS_MODEL,
          voice: mapVoiceToOpenAi(params.voice),
          input: params.text,
          instructions: style,
          response_format: 'pcm',
        }),
        signal: ctrl.signal,
      });
      headersMs = Math.round(performance.now() - attemptStart);

      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        const retryHeader = resp.headers.get('retry-after');
        const errObj = Object.assign(new Error(errBody || `HTTP ${resp.status}`), {
          statusCode: resp.status,
          headers: retryHeader ? { 'retry-after': retryHeader } : undefined,
        });
        const mapped = mapGeminiError(errObj, { isTts: true });
        if (mapped.code === 'AUTH_UNAUTHORIZED') {
          mapped.message = 'مفتاح OPENAI_API_KEY غير صالح أو غير مصرح به (401).';
        } else if (mapped.code === 'AUTH_FORBIDDEN') {
          mapped.message = 'مفتاح OPENAI_API_KEY لا يملك صلاحية الوصول لخدمة TTS (403).';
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
            code: 'EMPTY_AUDIO',
            message: 'لم يرجع OpenAI TTS أي بيانات صوتية (EMPTY_AUDIO).',
            isRateLimit: false,
            isDailyQuota: false,
            isTransient: true,
            retryAfterSec: null,
            detail: 'empty external pcm',
          },
          headersMs,
          totalMs,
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
      params.signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  function isModelOnCooldown(model: string): boolean {
    return nowFn() < (modelCooldowns.get(model) ?? 0);
  }

  function markModelCooldown(model: string, mapped: ReturnType<typeof mapGeminiError>): void {
    if (!mapped.isRateLimit && mapped.status !== 503 && mapped.status !== 504) return;
    const duration = mapped.isDailyQuota ? QUOTA_COOLDOWN_MS : TRANSIENT_COOLDOWN_MS;
    modelCooldowns.set(model, nowFn() + duration);
  }

  function getCachedTts(key: string): CachedAudio | null {
    const hit = ttsCache.get(key);
    if (!hit) return null;
    ttsCache.delete(key);
    ttsCache.set(key, hit);
    return hit;
  }

  function setCachedTts(key: string, entry: CachedAudio): void {
    if (ttsCache.has(key)) ttsCache.delete(key);
    ttsCache.set(key, entry);
    while (ttsCache.size > MAX_TTS_CACHE) {
      const oldest = ttsCache.keys().next().value;
      if (oldest) ttsCache.delete(oldest);
      else break;
    }
  }

  function mapStateToReport(model: string, st: TtsModelState, configured: boolean) {
    clearExpiredTtsState(st);
    const cdSec = getRemainingCooldownSec(st.cooldownUntil);
    const status: 'ready' | 'unverified' | 'cooldown' | 'exhausted' | 'error' | 'missing_key' | 'not_configured' =
      !configured
        ? 'not_configured'
        : st.dailyQuotaExhausted
          ? 'exhausted'
          : cdSec > 0
            ? 'cooldown'
            : st.verified
              ? 'ready'
              : st.lastError
                ? 'error'
                : 'unverified';
    return {
      model,
      status,
      verified: st.verified,
      dailyQuotaExhausted: st.dailyQuotaExhausted,
      retryAfterKnown: st.retryAfterKnown,
      retryAt: st.retryAfterKnown ? st.retryAt : null,
      cooldownRemainingSec: st.retryAfterKnown || cdSec > 0 ? cdSec : 0,
      reason:
        st.dailyQuotaExhausted || cdSec > 0
          ? st.cooldownReason
          : st.lastError?.message ?? null,
      code:
        st.dailyQuotaExhausted || cdSec > 0
          ? st.cooldownCode
          : st.lastError?.code ?? null,
      lastFirstAudioMs: st.lastFirstAudioMs,
      lastTotalMs: st.lastTotalMs,
      lastBytes: st.lastBytes,
      lastVerifiedAt: st.lastVerifiedAt,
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
      return hasGemini ? report : { ...report, status: 'missing_key' as const };
    });

    const extReportBase = mapStateToReport(OPENAI_TTS_MODEL, externalTtsState, hasExternal);
    const externalTts = {
      provider: 'openai-tts' as const,
      configured: hasExternal,
      ...extReportBase,
      reason: hasExternal
        ? extReportBase.reason
        : 'لا يوجد مفتاح مستقل مُعدّ (OPENAI_API_KEY غير مضبوط).',
    };

    const anyVerifiedReady = ttsModelReports.some((r) => r.status === 'ready');
    const anyGeminiAvailable = ttsModelReports.some((r) => r.status === 'ready' || r.status === 'unverified');
    const activeReport =
      (lastSuccessfulTtsModel && ttsModelReports.find((r) => r.model === lastSuccessfulTtsModel && r.status === 'ready')) ||
      ttsModelReports.find((r) => r.status === 'ready') ||
      ttsModelReports.find((r) => r.status === 'unverified') ||
      ttsModelReports[0];

    const overallTtsStatus: 'ready' | 'unverified' | 'cooldown' | 'exhausted' | 'error' | 'missing_key' = !hasGemini
      ? 'missing_key'
      : anyVerifiedReady
        ? 'ready'
        : ttsOverallCooldown.dailyQuotaExhausted
          ? 'exhausted'
          : ttsOverallCooldown.active
            ? 'cooldown'
            : anyGeminiAvailable
              ? 'unverified'
              : 'error';

    const hasElevenLabs = Boolean(providerConfig.elevenlabsApiKey && providerConfig.elevenlabsVoiceId);
    const elevenReportBase = mapStateToReport(
      providerConfig.elevenlabsModelId,
      elevenlabsTtsState,
      hasElevenLabs
    );
    const elevenlabsTts = {
      provider: 'elevenlabs' as const,
      configured: hasElevenLabs,
      ...elevenReportBase,
      reason: hasElevenLabs
        ? elevenReportBase.reason
        : 'ElevenLabs غير مُفعّل (ELEVENLABS_API_KEY / ELEVENLABS_VOICE_ID غير مضبوط).',
    };

    const hasAzure = Boolean(providerConfig.azureSpeechKey && providerConfig.azureSpeechRegion);
    const azureReportBase = mapStateToReport(
      providerConfig.azureVoiceArMale,
      azureTtsState,
      hasAzure
    );
    const azureTts = {
      provider: 'azure' as const,
      configured: hasAzure,
      ...azureReportBase,
      reason: hasAzure
        ? azureReportBase.reason
        : 'Azure Speech غير مُفعّل (AZURE_SPEECH_KEY / AZURE_SPEECH_REGION غير مضبوط).',
    };

    const hasGroqStt = Boolean(providerConfig.groqApiKey);
    const groqStt = {
      provider: 'groq-whisper' as const,
      configured: hasGroqStt,
      model: providerConfig.groqSttModel,
      status: hasGroqStt ? ('ready' as const) : ('not_configured' as const),
    };

    const externalUsable =
      hasExternal &&
      !externalTts.dailyQuotaExhausted &&
      externalTts.status !== 'cooldown' &&
      externalTts.status !== 'error';
    const elevenUsable =
      providerConfig.ttsProvider === 'elevenlabs' &&
      hasElevenLabs &&
      !elevenlabsTts.dailyQuotaExhausted &&
      elevenlabsTts.status !== 'cooldown' &&
      elevenlabsTts.status !== 'error';
    const azureUsable =
      providerConfig.ttsProvider === 'azure' &&
      hasAzure &&
      !azureTts.dailyQuotaExhausted &&
      azureTts.status !== 'cooldown' &&
      azureTts.status !== 'error';
    const allVoiceEnginesExhausted = (() => {
      const order = getTtsFallbackOrder();
      for (const p of order) {
        if (!isTtsProviderConfigured(p)) continue;
        if (p === 'gemini' && anyGeminiAvailable) return false;
        if (p === 'openai' && externalUsable) return false;
        if (p === 'elevenlabs' && hasElevenLabs && !elevenlabsTts.dailyQuotaExhausted && elevenlabsTts.status !== 'cooldown' && elevenlabsTts.status !== 'error') {
          return false;
        }
        if (p === 'azure' && hasAzure && !azureTts.dailyQuotaExhausted && azureTts.status !== 'cooldown' && azureTts.status !== 'error') {
          if (evaluateRuntimeProviderIdentity('azure').eligible) return false;
        }
        if (p === 'cloned' && isClonedTtsConfigured()) {
          const cst = getTtsModelState('cloned');
          if (!isTtsStateBlocked(cst) && evaluateRuntimeProviderIdentity('cloned').eligible) return false;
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
      provider: 'cloned' as const,
      configured: hasCloned,
      ...clonedReportBase,
      reason: hasCloned
        ? clonedReportBase.reason
        : 'خادم الاستنساخ الصوتي الاختياري غير مُعدّ (HIMAZZ_CLONED_TTS_URL / HIMAZZ_VOICE_REF_AUDIO_ID).',
    };

    const ttsFallbackChain = getTtsFallbackOrder().map((provider) => {
      const configured = isTtsProviderConfigured(provider);
      const idEval = evaluateRuntimeProviderIdentity(provider);
      if (provider === 'gemini') {
        const geminiStatus: 'ready' | 'unverified' | 'cooldown' | 'exhausted' | 'error' | 'missing_key' | 'not_configured' =
          !configured ? 'not_configured' : overallTtsStatus === 'missing_key' ? 'not_configured' : overallTtsStatus;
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
          reason: configured ? ttsOverallCooldown.reason : 'GEMINI_API_KEY غير مضبوط.',
          code: configured ? ttsOverallCooldown.code : 'MISSING_API_KEY',
        };
      }
      if (provider === 'cloned') {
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
          code: clonedTts.code,
        };
      }
      if (provider === 'openai') {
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
          code: !idEval.eligible && externalTts.configured ? 'VOICE_IDENTITY_LOCKED' : externalTts.code,
        };
      }
      if (provider === 'elevenlabs') {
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
          code: elevenlabsTts.code,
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
        code: !idEval.eligible && azureTts.configured ? 'VOICE_IDENTITY_LOCKED' : azureTts.code,
      };
    });

    return {
      primaryAi: {
        model: primaryModel,
        status: !hasGemini ? 'missing_key' : primaryRemaining > 0 ? 'cooldown' : 'ready',
        cooldownRemainingSec: primaryRemaining,
      },
      backupAi: {
        model: backupModel,
        configured: hasBackupConfigured && hasGemini,
        status: !hasBackupConfigured
          ? 'not_configured'
          : !hasGemini
            ? 'missing_key'
            : backupRemaining > 0
              ? 'cooldown'
              : 'ready',
        cooldownRemainingSec: backupRemaining,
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
        reason:
          overallTtsStatus === 'exhausted' || overallTtsStatus === 'cooldown'
            ? ttsOverallCooldown.reason
            : overallTtsStatus === 'error'
              ? lastTtsError?.message ?? null
              : null,
        code:
          overallTtsStatus === 'exhausted' || overallTtsStatus === 'cooldown'
            ? ttsOverallCooldown.code
            : overallTtsStatus === 'error'
              ? lastTtsError?.code ?? null
              : null,
        lastFirstAudioMs: activeReport?.lastFirstAudioMs ?? null,
        lastTotalMs: activeReport?.lastTotalMs ?? null,
        lastBytes: activeReport?.lastBytes ?? null,
        lastVerifiedAt: activeReport?.lastVerifiedAt ?? null,
        lastError: lastTtsError,
        models: ttsModelReports,
      },
      externalTts,
      elevenlabsTts,
      azureTts,
      ttsFallbackChain,
      groqStt,
      allVoiceEnginesExhausted,
      browserSpeech: {
        status: 'client_managed' as const,
      },
    };
  }

  function getCandidateModels(): string[] {
    const candidates: string[] = [];
    if (!isModelOnCooldown(primaryModel)) {
      candidates.push(primaryModel);
    }
    if (backupModel && backupModel !== primaryModel && !isModelOnCooldown(backupModel)) {
      candidates.push(backupModel);
    }
    return candidates;
  }

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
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
        "object-src 'none'",
      ].join('; ')
    );
    next();
  });

  // Strict CORS allowlist for decoupled frontend hosting (e.g., Cloudflare Pages)
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin) {
      if (isOriginAllowed(origin, providerConfig.allowedOrigins)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Max-Age', '600');
        if (req.method === 'OPTIONS') {
          res.status(204).end();
          return;
        }
      } else if (req.method === 'OPTIONS') {
        res.status(403).json({ error: 'المصدر غير مسموح به في قائمة ALLOWED_ORIGINS.', code: 'CORS_DENIED' });
        return;
      }
    }
    next();
  });

  app.use(express.json({ limit: '6mb' }));

  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (err && (err.type === 'entity.parse.failed' || err.status === 400)) {
      res.status(400).json({ error: 'صيغة الطلب غير صالحة (Invalid JSON).' });
      return;
    }
    if (err && err.type === 'entity.too.large') {
      res.status(413).json({ error: 'حجم البيانات المرسلة أكبر من المسموح.' });
      return;
    }
    next(err);
  });

  const chatLimiter = createRateLimiter(45, 60_000);
  const ttsLimiter = createRateLimiter(60, 60_000);
  const sttLimiter = createRateLimiter(20, 60_000);

  function buildProviderHealthSummary(geminiConfigured: boolean): ProviderHealthSummary {
    return {
      active: {
        ai: providerConfig.aiProvider,
        aiBackup: providerConfig.aiBackupProvider,
        tts: providerConfig.ttsProvider,
        ttsBackup: providerConfig.ttsBackupProvider,
        ttsFallbackOrder: getTtsFallbackOrder(),
        stt: providerConfig.sttProvider,
      },
      configured: {
        gemini: geminiConfigured,
        groq: Boolean(providerConfig.groqApiKey),
        openrouter: Boolean(providerConfig.openrouterApiKey),
        azureTts: isAzureTtsConfigured(),
        elevenlabsTts: isElevenLabsConfigured(),
        openaiTts: isExternalTtsConfigured(),
        clonedTts: isClonedTtsConfigured(),
        groqWhisper: Boolean(providerConfig.groqApiKey),
      },
      warnings: validateProviderConfig(providerConfig, runtimeEnv),
    };
  }

  function getConfiguredRuntimeProviderSet(): Set<string> {
    const set = new Set<string>();
    if (Boolean(clientFactory())) set.add('gemini');
    if (isClonedTtsConfigured()) set.add('cloned');
    if (isElevenLabsConfigured()) set.add('elevenlabs');
    if (isAzureTtsConfigured()) set.add('azure');
    if (isExternalTtsConfigured()) set.add('openai');
    return set;
  }

  // Health check — never leaks secrets
  app.get('/api/health', (_req: Request, res: Response) => {
    const geminiConfigured = Boolean(clientFactory());
    const fallbackStatus = buildFallbackStatus();
    const ttsState = getTtsCooldownState();
    const activeVoiceModel =
      lastSuccessfulTtsModel ||
      fallbackStatus.ttsFallbackChain.find((s) => s.configured && s.identityEligible && (s.status === 'ready' || s.status === 'unverified'))?.model ||
      fallbackStatus.neuralTts.model ||
      ttsModel;
    const ttsRegistrySummary = buildRegistrySummary({
      configuredRuntimeProviders: getConfiguredRuntimeProviderSet(),
    });

    res.json({
      ok: true,
      service: 'HIMAZZ AI Backend',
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
        strictVoiceIdentity: providerConfig.strictVoiceIdentity,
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
        clonedTtsConfigured: isClonedTtsConfigured(),
      },
      timestamp: new Date(nowFn()).toISOString(),
    });
  });

  // Extensible TTS Model Registry & Unified Voice Identity status endpoint (never leaks secrets)
  app.get('/api/tts/registry', (_req: Request, res: Response) => {
    const configuredSet = getConfiguredRuntimeProviderSet();
    const fallbackStatus = buildFallbackStatus();
    const summary = buildRegistrySummary({ configuredRuntimeProviders: configuredSet });

    const entries = TTS_MODEL_REGISTRY.map((entry) => {
      const runtimeId = entry.runtimeProviderId;
      const configured = runtimeId ? configuredSet.has(runtimeId) : false;
      const identityEval = runtimeId
        ? evaluateRuntimeProviderIdentity(runtimeId)
        : {
            eligible:
              entry.commercialAllowed &&
              (entry.identityMode === 'exact-prebuilt-match' || entry.identityMode === 'reference-cloning') &&
              (entry.arabicSupport === 'native' || entry.arabicSupport === 'multilingual'),
            tier: 'blocked' as const,
            identityMode: entry.identityMode,
            verifiedSimilarity: entry.measuredSimilarity,
            reasonAr: entry.notesAr,
            reasonEn: entry.notesEn,
          };

      let liveStatus: 'ready' | 'unverified' | 'cooldown' | 'exhausted' | 'error' | 'missing_key' | 'not_configured' =
        'not_configured';
      let cooldownRemainingSec = 0;
      let lastFirstAudioMs: number | null = entry.averageLatencyMs;

      if (runtimeId === 'gemini' && configured) {
        const modelReport = fallbackStatus.neuralTts.models?.find((m) => m.model === entry.id);
        if (modelReport) {
          liveStatus = modelReport.status;
          cooldownRemainingSec = modelReport.cooldownRemainingSec;
          lastFirstAudioMs = modelReport.lastFirstAudioMs ?? entry.averageLatencyMs;
        }
      } else if (runtimeId === 'cloned' && configured) {
        const st = mapStateToReport(providerConfig.clonedTtsModel, clonedTtsState, true);
        liveStatus = st.status;
        cooldownRemainingSec = st.cooldownRemainingSec;
        lastFirstAudioMs = st.lastFirstAudioMs;
      } else if (runtimeId === 'elevenlabs' && configured) {
        liveStatus = fallbackStatus.elevenlabsTts.status;
        cooldownRemainingSec = fallbackStatus.elevenlabsTts.cooldownRemainingSec;
        lastFirstAudioMs = fallbackStatus.elevenlabsTts.lastFirstAudioMs;
      } else if (runtimeId === 'azure' && configured) {
        liveStatus = fallbackStatus.azureTts.status;
        cooldownRemainingSec = fallbackStatus.azureTts.cooldownRemainingSec;
        lastFirstAudioMs = fallbackStatus.azureTts.lastFirstAudioMs;
      } else if (runtimeId === 'openai' && configured) {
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
        identityReasonEn: identityEval.reasonEn,
      };
    });

    res.json({
      voiceIdentity: {
        ...voiceIdentityProfile,
        strictVoiceIdentity: providerConfig.strictVoiceIdentity,
      },
      activeVoiceModel:
        lastSuccessfulTtsModel ||
        fallbackStatus.ttsFallbackChain.find((s) => s.configured && s.identityEligible && (s.status === 'ready' || s.status === 'unverified'))?.model ||
        fallbackStatus.neuralTts.model ||
        ttsModel,
      activeFallbackOrder: getTtsFallbackOrder(),
      summary,
      entries,
      benchmarkPrompts: VOICE_CONSISTENCY_TEST_SET,
      timestamp: new Date(nowFn()).toISOString(),
    });
  });

  // Honest voice consistency benchmark check across currently configured runtime TTS providers
  app.post('/api/tts/benchmark', ttsLimiter, async (req: Request, res: Response) => {
    const body = (req.body || {}) as { promptId?: unknown };
    const promptId = typeof body.promptId === 'string' ? body.promptId.trim() : '';
    const prompt =
      VOICE_CONSISTENCY_TEST_SET.find((p) => p.id === promptId) ?? VOICE_CONSISTENCY_TEST_SET[0];

    const results: VoiceBenchmarkEntryResult[] = [];
    const configuredOrder = getTtsFallbackOrder();

    for (const providerId of configuredOrder) {
      const configured = isTtsProviderConfigured(providerId);
      const idEval = evaluateRuntimeProviderIdentity(providerId);

      if (!configured) {
        results.push({
          modelId: providerId === 'gemini' ? ttsModel : providerId === 'cloned' ? providerConfig.clonedTtsModel : providerId,
          provider: providerId,
          status: 'not_configured',
          latencyMs: null,
          bytes: null,
          mimeType: null,
          speakerSimilarity: null,
          identityMode: idEval.identityMode,
          code: 'NOT_CONFIGURED',
          note: 'غير مُعدّ في متغيرات البيئة.',
        });
        continue;
      }

      if (!idEval.eligible) {
        results.push({
          modelId: providerId === 'gemini' ? ttsModel : providerId,
          provider: providerId,
          status: 'blocked_identity',
          latencyMs: null,
          bytes: null,
          mimeType: null,
          speakerSimilarity: null,
          identityMode: idEval.identityMode,
          code: 'VOICE_IDENTITY_LOCKED',
          note: idEval.reasonAr,
        });
        continue;
      }

      if (providerId === 'gemini') {
        const clients = clientFactory();
        for (const model of configuredTtsModels) {
          const st = getTtsModelState(model);
          clearExpiredTtsState(st);
          if (st.dailyQuotaExhausted) {
            results.push({
              modelId: model,
              provider: 'gemini',
              status: 'exhausted',
              latencyMs: null,
              bytes: null,
              mimeType: null,
              speakerSimilarity: null,
              identityMode: 'exact-prebuilt-match',
              code: st.cooldownCode || 'TTS_DAILY_QUOTA',
              note: st.cooldownReason || 'الحصة اليومية مستنفدة مؤقتاً.',
            });
            continue;
          }
          if (getRemainingCooldownSec(st.cooldownUntil) > 0) {
            results.push({
              modelId: model,
              provider: 'gemini',
              status: 'cooldown',
              latencyMs: null,
              bytes: null,
              mimeType: null,
              speakerSimilarity: null,
              identityMode: 'exact-prebuilt-match',
              code: st.cooldownCode || 'TTS_COOLDOWN',
              note: st.cooldownReason || 'في فترة انتظار مؤقتة.',
            });
            continue;
          }
          if (!clients) continue;
          const t0 = performance.now();
          try {
            const out = await raceWithTimeout(
              clients.audioAi.interactions.create(
                {
                  model,
                  input: [
                    {
                      type: 'text',
                      text: prompt.text,
                      annotations: [
                        {
                          type: 'speech_metadata',
                          style: getSpeechStyleForExpression('normal', prompt.language),
                        },
                      ],
                    },
                  ],
                  response_format: { type: 'audio' },
                  generation_config: {
                    speech_config: [{ language: prompt.language, voice: voiceIdentityProfile.geminiVoice }],
                  },
                  stream: false,
                  store: false,
                },
                { retries: { strategy: 'none' }, timeout_ms: ttsTimeoutMs }
              ),
              ttsTimeoutMs + 250,
              'TTS_BENCH'
            );
            const latencyMs = Math.round(performance.now() - t0);
            const audioOut = (out as { outputs?: Array<{ type?: string; data?: string }> }).outputs?.find(
              (o) => o.type === 'audio' && o.data
            );
            const bytes = audioOut?.data ? Math.floor((audioOut.data.length * 3) / 4) : 0;
            if (bytes > 0) {
              recordTtsModelSuccess(model, { firstAudioMs: latencyMs, totalMs: latencyMs, bytes });
              results.push({
                modelId: model,
                provider: 'gemini',
                status: 'ok',
                latencyMs,
                bytes,
                mimeType: 'audio/l16',
                speakerSimilarity: null,
                identityMode: 'exact-prebuilt-match',
                code: 'OK',
                note: 'تم القياس الفعلي بنجاح (التشابه الطيفي يتطلب أداة تقييم صوتية مستقلة أو مقارنة سمعية).',
              });
            } else {
              results.push({
                modelId: model,
                provider: 'gemini',
                status: 'error',
                latencyMs,
                bytes: 0,
                mimeType: null,
                speakerSimilarity: null,
                identityMode: 'exact-prebuilt-match',
                code: 'EMPTY_AUDIO',
                note: 'لم يرجع بيانات صوتية.',
              });
            }
          } catch (err) {
            const latencyMs = Math.round(performance.now() - t0);
            const mapped = mapGeminiError(err, { isTts: true });
            recordTtsModelFailure(model, mapped);
            results.push({
              modelId: model,
              provider: 'gemini',
              status: mapped.isDailyQuota ? 'exhausted' : mapped.isRateLimit ? 'cooldown' : 'error',
              latencyMs,
              bytes: null,
              mimeType: null,
              speakerSimilarity: null,
              identityMode: 'exact-prebuilt-match',
              code: mapped.code,
              note: mapped.message,
            });
          }
        }
        continue;
      }

      const st = getTtsModelState(getTtsProviderStateKey(providerId));
      clearExpiredTtsState(st);
      if (isTtsStateBlocked(st)) {
        results.push({
          modelId: providerId === 'cloned' ? providerConfig.clonedTtsModel : providerId,
          provider: providerId,
          status: st.dailyQuotaExhausted ? 'exhausted' : 'cooldown',
          latencyMs: null,
          bytes: null,
          mimeType: null,
          speakerSimilarity: null,
          identityMode: idEval.identityMode,
          code: st.cooldownCode || 'TTS_COOLDOWN',
          note: st.cooldownReason || 'في فترة انتظار مؤقتة.',
        });
        continue;
      }

      const adapter = createExternalTtsAdapter(providerId, providerConfig, {
        fetchFn: options.providerFetch ?? externalTtsFetch,
        timeoutMs: ttsTimeoutMs,
      });
      if (!adapter || !adapter.isConfigured()) continue;
      const t0 = performance.now();
      try {
        const out = await adapter.synthesize({
          text: prompt.text,
          language: prompt.language,
          voice: voiceIdentityProfile.geminiVoice,
          timeoutMs: ttsTimeoutMs,
        });
        const latencyMs = Math.round(performance.now() - t0);
        recordTtsModelSuccess(getTtsProviderStateKey(providerId), {
          firstAudioMs: latencyMs,
          totalMs: latencyMs,
          bytes: out.bytes,
        });
        results.push({
          modelId: out.model,
          provider: providerId,
          status: 'ok',
          latencyMs,
          bytes: out.bytes,
          mimeType: out.mimeType,
          speakerSimilarity: null,
          identityMode: idEval.identityMode,
          code: 'OK',
          note: 'تم القياس الفعلي بنجاح (التشابه الطيفي يتطلب مقارنة مرجعية).',
        });
      } catch (err) {
        const latencyMs = Math.round(performance.now() - t0);
        const pErr =
          err instanceof ProviderError
            ? err
            : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
                status: 502,
                provider: providerId,
              });
        const isQuota = pErr.status === 429;
        const isDailyQuota =
          isQuota && /quota|daily|credit|limit_exceeded|character/i.test(`${pErr.code} ${pErr.message}`);
        recordTtsModelFailure(getTtsProviderStateKey(providerId), {
          status: pErr.status,
          code: isDailyQuota ? 'TTS_DAILY_QUOTA' : isQuota ? 'TTS_RATE_LIMITED' : pErr.code,
          message: pErr.message,
          isRateLimit: isQuota,
          isTransient: pErr.retryable,
          isDailyQuota,
          retryAfterSec: pErr.retryAfterSec,
          detail: pErr.message,
        });
        results.push({
          modelId: adapter.model || providerId,
          provider: providerId,
          status: isDailyQuota ? 'exhausted' : isQuota ? 'cooldown' : 'error',
          latencyMs,
          bytes: null,
          mimeType: null,
          speakerSimilarity: null,
          identityMode: idEval.identityMode,
          code: pErr.code,
          note: pErr.message,
        });
      }
    }

    res.json({
      promptId: prompt.id,
      promptText: prompt.text,
      testedAt: new Date(nowFn()).toISOString(),
      voiceIdentityId: voiceIdentityProfile.id,
      results,
      honestNote:
        'الاختبار يقيس زمن الاستجابة الفعلي وحجم الصوت فقط. درجة تشابه المتحدث (speakerSimilarity) تبقى null حتى تشغيل أداة قياس بصمة صوتية أو تقييم سمعي A/B موثّق.',
    });
  });

  // Fast streaming SSE chat endpoint with automatic Primary -> Backup AI failover
  app.post('/api/chat/stream', chatLimiter, async (req: Request, res: Response) => {
    // Opt-in external AI provider path (only active when AI_PROVIDER is explicitly changed from 'gemini')
    if (providerConfig.aiProvider !== 'gemini') {
      const validated = validateChatRequest(req.body);
      if (!validated.ok) {
        res.status(validated.status).json({ error: validated.error });
        return;
      }
      const primaryAdapter = createExternalAiAdapter(providerConfig.aiProvider, providerConfig, {
        fetchFn: options.providerFetch,
        timeoutMs: chatTimeoutMs,
      });
      const backupAdapter =
        providerConfig.aiBackupProvider && providerConfig.aiBackupProvider !== providerConfig.aiProvider
          ? createExternalAiAdapter(providerConfig.aiBackupProvider, providerConfig, {
              fetchFn: options.providerFetch,
              timeoutMs: chatTimeoutMs,
            })
          : null;

      const adapters = [primaryAdapter, backupAdapter].filter(
        (a): a is NonNullable<typeof a> => Boolean(a && a.isConfigured())
      );
      if (adapters.length === 0) {
        res.status(503).json({
          error: `مفتاح API غير مضبوط للمزود المختار (${providerConfig.aiProvider}).`,
          code: 'MISSING_API_KEY',
        });
        return;
      }

      const { message, language, safeHistory, routing } = validated;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      if (!res.writableEnded && !res.destroyed) {
        res.write(': connected\n\n');
      }

      const startedAt = performance.now();
      let clientClosed = false;
      let activeAbort: AbortController | null = null;
      const onExtClose = () => {
        if (!res.writableEnded) {
          clientClosed = true;
          activeAbort?.abort();
        }
      };
      res.on('close', onExtClose);

      let lastErr: ProviderError | null = null;
      let fallbackFrom: string | null = null;
      for (let i = 0; i < adapters.length; i++) {
        if (clientClosed) break;
        const adapter = adapters[i];
        const parser = new ExpressionTagStreamParser();
        let accumulated = '';
        let expression: Expression = 'normal';
        let firstTokenMs: number | null = null;
        const upstreamAbort = new AbortController();
        activeAbort = upstreamAbort;
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        const resetIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => upstreamAbort.abort(), chatStreamIdleTimeoutMs);
        };
        try {
          writeSseEvent(res, 'meta', {
            model: adapter.model,
            provider: adapter.id,
            isBackup: i > 0,
            fallbackFrom,
            complexity: routing.complexity,
            historyTurnsSent: safeHistory.length,
          });
          resetIdle();
          await adapter.streamChat(
            {
              message,
              history: safeHistory,
              systemInstruction: buildSystemInstruction(language, routing.complexity),
              language,
              maxOutputTokens: routing.maxOutputTokens,
              timeoutMs: chatTimeoutMs,
              signal: upstreamAbort.signal,
            },
            (chunk) => {
              resetIdle();
              if (clientClosed) return;
              const parsed = parser.push(chunk);
              if (parsed.expression) {
                expression = parsed.expression;
                writeSseEvent(res, 'expression', { expression });
              }
              if (parsed.text) {
                const nextAcc = accumulated + parsed.text;
                if (nextAcc.trim().length > 0) {
                  if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - startedAt);
                  accumulated = nextAcc;
                  writeSseEvent(res, 'delta', { text: parsed.text });
                } else {
                  accumulated = nextAcc;
                }
              }
            }
          );
          if (idleTimer) clearTimeout(idleTimer);
          const flushed = parser.flush();
          if (!clientClosed) {
            if (flushed.expression && !accumulated.trim()) {
              expression = flushed.expression;
              writeSseEvent(res, 'expression', { expression });
            }
            if (flushed.text) {
              const nextAcc = accumulated + flushed.text;
              if (nextAcc.trim().length > 0) {
                if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - startedAt);
                accumulated = nextAcc;
                writeSseEvent(res, 'delta', { text: flushed.text });
              } else {
                accumulated = nextAcc;
              }
            }
            const cleanReply = accumulated.trim();
            if (!cleanReply) {
              throw new ProviderError(
                language === 'ar-EG'
                  ? 'الموديل رجّع رد فاضي. جاري التحويل أو إعادة المحاولة.'
                  : 'Provider returned an empty response.',
                {
                  status: 502,
                  code: 'EMPTY_MODEL_RESPONSE',
                  provider: adapter.id,
                  retryable: true,
                }
              );
            }
            const totalMs = Math.round(performance.now() - startedAt);
            const effFirstTokenMs = firstTokenMs ?? totalMs;
            const throughput = computeStreamThroughput(cleanReply, effFirstTokenMs, totalMs);
            writeSseEvent(res, 'done', {
              reply: cleanReply,
              expression,
              model: adapter.model,
              provider: adapter.id,
              isBackup: i > 0,
              fallbackFrom,
              complexity: routing.complexity,
              historyTurnsSent: safeHistory.length,
              aiFirstTokenMs: effFirstTokenMs,
              aiTotalMs: totalMs,
              charsPerSec: throughput.charsPerSec,
              approxTokensPerSec: throughput.approxTokensPerSec,
            });
          }
          res.off('close', onExtClose);
          res.end();
          return;
        } catch (err) {
          if (idleTimer) clearTimeout(idleTimer);
          if (clientClosed) break;
          const pErr =
            err instanceof ProviderError
              ? err
              : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
                  status: 502,
                  provider: adapter.id,
                });
          lastErr = pErr;
          fallbackFrom = adapter.model;
          console.error(`[HIMAZZ /api/chat/stream] provider=${adapter.id} status=${pErr.status} code=${pErr.code}`);
          const hasMeaningfulText = accumulated.trim().length > 0;
          if (hasMeaningfulText || i === adapters.length - 1 || !pErr.retryable) {
            writeSseEvent(res, 'error', {
              error: pErr.message,
              status: pErr.status,
              code: pErr.code,
              retryable: pErr.retryable,
              partial: hasMeaningfulText,
            });
            res.end();
            return;
          }
        }
      }
      if (!res.writableEnded) {
        writeSseEvent(res, 'error', {
          error: lastErr?.message || 'تعذر الحصول على رد من المزود المختار.',
          status: lastErr?.status || 503,
          code: lastErr?.code || 'PROVIDER_ERROR',
          retryable: true,
        });
        res.end();
      }
      return;
    }

    const clients = clientFactory();
    if (!clients) {
      res.status(503).json({
        error: 'مفتاح GEMINI_API_KEY مش متظبط على الخادم. ضيف المفتاح في إعدادات Secrets عشان HIMAZZ يقدر يرد عليك برد حقيقي.',
        code: 'MISSING_API_KEY',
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

    // Fail fast if ALL configured models are currently on quota cooldown (no hammering!)
    if (candidates.length === 0) {
      const nextRetrySec = Math.min(
        getRemainingCooldownSec(modelCooldowns.get(primaryModel) ?? 0) || 60,
        getRemainingCooldownSec(modelCooldowns.get(backupModel) ?? 0) || 60
      );
      res.status(429).json({
        error: 'كل موديلات الذكاء الاصطناعي المتاحة وصلت للحد المؤقت حالياً. سؤالك محفوظ وتقدر تعيد المحاولة بعد شوية.',
        code: 'ALL_AI_COOLDOWN',
        retryAfterSec: nextRetrySec,
        fallbackStatus: buildFallbackStatus(),
      });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    if (!res.writableEnded && !res.destroyed) {
      res.write(': connected\n\n');
    }

    const startedAt = performance.now();
    let clientClosed = false;
    let activeAbort: AbortController | null = null;
    const onClose = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        activeAbort?.abort();
      }
    };
    res.on('close', onClose);

    let lastMappedError: ReturnType<typeof mapGeminiError> | null = null;
    let fallbackFrom: string | null = null;
    let streamFinalized = false;

    for (let i = 0; i < candidates.length; i++) {
      if (clientClosed) break;
      const model = candidates[i];
      const isBackup = model !== primaryModel;

      const parser = new ExpressionTagStreamParser();
      let detectedExpression: Expression = 'normal';
      let expressionSent = false;
      let firstTokenMs: number | null = null;
      let fullReply = '';
      let emittedAnyDelta = false;
      const upstreamAbort = new AbortController();
      activeAbort = upstreamAbort;
      let iterator: AsyncIterator<any> | null = null;

      try {
        const stream = await raceWithTimeout(
          clients.ai.interactions.create(
            {
              model,
              input: buildTurnInput(safeHistory, message),
              system_instruction: buildSystemInstruction(language, routing.complexity),
              generation_config: {
                thinking_level: routing.thinkingLevel,
                max_output_tokens: routing.maxOutputTokens,
              },
              stream: true,
              store: false,
            },
            {
              retries: { strategy: 'none' },
              timeout_ms: chatTimeoutMs,
              signal: upstreamAbort.signal,
              fetch_options: { signal: upstreamAbort.signal },
            }
          ),
          chatTimeoutMs,
          'CHAT'
        );

        if (clientClosed) {
          upstreamAbort.abort();
          break;
        }

        writeSseEvent(res, 'meta', {
          model,
          isBackup,
          fallbackFrom: isBackup ? (fallbackFrom ?? primaryModel) : null,
          complexity: routing.complexity,
          thinkingLevel: routing.thinkingLevel,
          historyTurnsSent: safeHistory.length,
        });

        iterator = (stream as AsyncIterable<any>)[Symbol.asyncIterator]();
        while (true) {
          if (clientClosed) {
            upstreamAbort.abort();
            break;
          }
          const nextStep = await raceWithTimeout(
            iterator.next(),
            chatStreamIdleTimeoutMs,
            'CHAT_STREAM_IDLE'
          );
          if (nextStep.done) break;
          const event = nextStep.value;
          if (clientClosed) {
            upstreamAbort.abort();
            break;
          }
          if (event?.event_type === 'step.delta' && event.delta?.type === 'text' && event.delta.text) {
            const parsed = parser.push(event.delta.text);
            if (parsed.expression && !expressionSent) {
              detectedExpression = parsed.expression;
              expressionSent = true;
              writeSseEvent(res, 'expression', { expression: detectedExpression });
            }
            if (parsed.text) {
              if (firstTokenMs === null) {
                firstTokenMs = Math.round(performance.now() - startedAt);
              }
              emittedAnyDelta = true;
              fullReply += parsed.text;
              writeSseEvent(res, 'delta', { text: parsed.text });
            }
          }
        }

        if (clientClosed) break;

        const tail = parser.flush();
        if (tail.expression && !expressionSent) {
          detectedExpression = tail.expression;
          expressionSent = true;
          writeSseEvent(res, 'expression', { expression: detectedExpression });
        }
        if (tail.text) {
          if (firstTokenMs === null) {
            firstTokenMs = Math.round(performance.now() - startedAt);
          }
          emittedAnyDelta = true;
          fullReply += tail.text;
          writeSseEvent(res, 'delta', { text: tail.text });
        }

        const cleanReply = fullReply.trim();
        if (!cleanReply) {
          throw new Error('EMPTY_MODEL_RESPONSE');
        }

        const totalMs = Math.round(performance.now() - startedAt);
        const effFirstTokenMs = firstTokenMs ?? totalMs;
        const throughput = computeStreamThroughput(cleanReply, effFirstTokenMs, totalMs);
        writeSseEvent(res, 'done', {
          reply: cleanReply,
          expression: detectedExpression,
          model,
          isBackup,
          fallbackFrom: isBackup ? (fallbackFrom ?? primaryModel) : null,
          complexity: routing.complexity,
          historyTurnsSent: safeHistory.length,
          aiFirstTokenMs: effFirstTokenMs,
          aiTotalMs: totalMs,
          charsPerSec: throughput.charsPerSec,
          approxTokensPerSec: throughput.approxTokensPerSec,
        });
        lastMappedError = null;
        streamFinalized = true;
        break;
      } catch (err) {
        upstreamAbort.abort();
        if (clientClosed) break;
        const isIdleTimeout = err instanceof Error && err.message === 'CHAT_STREAM_IDLE_TIMEOUT';
        const mapped = isIdleTimeout
          ? {
              status: 504,
              code: 'STREAM_STALL_TIMEOUT',
              message:
                language === 'ar-EG'
                  ? 'انقطع تدفق الرد مؤقتاً بسبب تأخر الخادم. الجزء اللي وصلك محفوظ وتقدر تعيد المحاولة.'
                  : 'The response stream stalled. Any received text is kept and you can retry.',
              isRateLimit: false,
              isTransient: true,
              isDailyQuota: false,
              retryAfterSec: null,
              detail: 'CHAT_STREAM_IDLE_TIMEOUT',
            }
          : mapGeminiError(err);
        lastMappedError = mapped;
        markModelCooldown(model, mapped);
        console.error(`[HIMAZZ /api/chat/stream] model=${model} status=${mapped.status} code=${mapped.code}`);

        // Only try backup if we haven't already started streaming partial text to the client
        const hasNext = i + 1 < candidates.length;
        if (!emittedAnyDelta && mapped.isTransient && hasNext) {
          fallbackFrom = model;
          continue;
        }

        writeSseEvent(res, 'error', {
          error: mapped.message,
          code: mapped.code,
          status: mapped.status,
          partial: emittedAnyDelta,
          retryable: mapped.isTransient,
          fallbackStatus: buildFallbackStatus(),
        });
        streamFinalized = true;
        break;
      } finally {
        if (iterator?.return) {
          Promise.resolve(iterator.return()).catch(() => undefined);
        }
      }
    }

    res.off('close', onClose);
    if (!streamFinalized && !clientClosed && !res.writableEnded && lastMappedError) {
      writeSseEvent(res, 'error', {
        error: lastMappedError.message,
        code: lastMappedError.code,
        status: lastMappedError.status,
        retryable: true,
        fallbackStatus: buildFallbackStatus(),
      });
    } else if (!streamFinalized && !clientClosed && !res.writableEnded) {
      // Defensive guarantee: never end an SSE stream silently if loop exited unexpectedly
      writeSseEvent(res, 'error', {
        error:
          language === 'ar-EG'
            ? 'تعذر إكمال الرد من الذكاء الاصطناعي. سؤالك محفوظ وتقدر تعيد المحاولة.'
            : 'Unable to complete the AI response. Your prompt is saved and you can retry.',
        code: 'STREAM_UNEXPECTED_END',
        status: 502,
        retryable: true,
        fallbackStatus: buildFallbackStatus(),
      });
    }

    if (!res.writableEnded) res.end();
  });

  // Fast unary chat endpoint with matching Primary -> Backup failover
  app.post('/api/chat', chatLimiter, async (req: Request, res: Response) => {
    if (providerConfig.aiProvider !== 'gemini') {
      const validated = validateChatRequest(req.body);
      if (!validated.ok) {
        res.status(validated.status).json({ error: validated.error });
        return;
      }
      const primaryAdapter = createExternalAiAdapter(providerConfig.aiProvider, providerConfig, {
        fetchFn: options.providerFetch,
        timeoutMs: chatTimeoutMs,
      });
      const backupAdapter =
        providerConfig.aiBackupProvider && providerConfig.aiBackupProvider !== providerConfig.aiProvider
          ? createExternalAiAdapter(providerConfig.aiBackupProvider, providerConfig, {
              fetchFn: options.providerFetch,
              timeoutMs: chatTimeoutMs,
            })
          : null;
      const adapters = [primaryAdapter, backupAdapter].filter(
        (a): a is NonNullable<typeof a> => Boolean(a && a.isConfigured())
      );
      if (adapters.length === 0) {
        res.status(503).json({
          error: `مفتاح API غير مضبوط للمزود المختار (${providerConfig.aiProvider}).`,
          code: 'MISSING_API_KEY',
        });
        return;
      }
      const { message, language, safeHistory, routing } = validated;
      const startedAt = performance.now();
      let lastErr: ProviderError | null = null;
      let fallbackFrom: string | null = null;
      for (let i = 0; i < adapters.length; i++) {
        const adapter = adapters[i];
        try {
          const result = await adapter.generateChat({
            message,
            history: safeHistory,
            systemInstruction: buildSystemInstruction(language, routing.complexity),
            language,
            maxOutputTokens: routing.maxOutputTokens,
            timeoutMs: chatTimeoutMs,
          });
          const parser = new ExpressionTagStreamParser();
          const p1 = parser.push(result.text);
          const p2 = parser.flush();
          const cleanReply = `${p1.text}${p2.text}`.trim();
          if (!cleanReply) {
            throw new ProviderError(
              language === 'ar-EG'
                ? 'الموديل رجّع رد فاضي.'
                : 'Provider returned an empty response.',
              {
                status: 502,
                code: 'EMPTY_MODEL_RESPONSE',
                provider: adapter.id,
                retryable: true,
              }
            );
          }
          const totalMs = Math.round(performance.now() - startedAt);
          res.json({
            reply: cleanReply,
            expression: p1.expression ?? p2.expression ?? 'normal',
            model: result.model,
            provider: result.provider,
            isBackup: i > 0,
            fallbackFrom,
            complexity: routing.complexity,
            historyTurnsSent: safeHistory.length,
            aiFirstTokenMs: totalMs,
            aiTotalMs: totalMs,
          });
          return;
        } catch (err) {
          const pErr =
            err instanceof ProviderError
              ? err
              : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
                  status: 502,
                  provider: adapter.id,
                });
          lastErr = pErr;
          fallbackFrom = adapter.model;
          if (!pErr.retryable || i === adapters.length - 1) break;
        }
      }
      res.status(lastErr?.status || 503).json({
        error: lastErr?.message || 'تعذر الحصول على رد من المزود المختار.',
        code: lastErr?.code || 'PROVIDER_ERROR',
      });
      return;
    }

    const clients = clientFactory();
    if (!clients) {
      res.status(503).json({
        error: 'مفتاح GEMINI_API_KEY مش متظبط على الخادم. ضيف المفتاح في إعدادات Secrets عشان HIMAZZ يقدر يرد عليك برد حقيقي.',
        code: 'MISSING_API_KEY',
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
        error: 'كل موديلات الذكاء الاصطناعي المتاحة وصلت للحد المؤقت حالياً. سؤالك محفوظ وتقدر تعيد المحاولة بعد شوية.',
        code: 'ALL_AI_COOLDOWN',
        fallbackStatus: buildFallbackStatus(),
      });
      return;
    }

    const startedAt = performance.now();
    let fallbackFrom: string | null = null;
    let lastError: ReturnType<typeof mapGeminiError> | null = null;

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
              max_output_tokens: routing.maxOutputTokens,
            },
            store: false,
          }),
          chatTimeoutMs,
          'CHAT'
        );

        const parser = new ExpressionTagStreamParser();
        const first = parser.push(interaction.output_text || '');
        const tail = parser.flush();
        const reply = `${first.text}${tail.text}`.trim();
        const expression = first.expression || tail.expression || 'normal';
        const totalMs = Math.round(performance.now() - startedAt);

        if (!reply) {
          throw new Error('EMPTY_MODEL_RESPONSE');
        }

        res.json({
          reply,
          expression,
          model,
          isBackup,
          fallbackFrom: isBackup ? (fallbackFrom ?? primaryModel) : null,
          complexity: routing.complexity,
          aiTotalMs: totalMs,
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
      code: 'ALL_AI_UNAVAILABLE',
      message: 'تعذر الوصول للذكاء الاصطناعي دلوقتي. سؤالك محفوظ وتقدر تعيد المحاولة.',
      isTransient: true,
    };
    res.status(errOut.status).json({
      error: errOut.message,
      code: errOut.code,
      retryable: errOut.isTransient,
      fallbackStatus: buildFallbackStatus(),
    });
  });

  // Unified Streaming TTS endpoint — cache FIRST, cacheOnly mode, ordered configurable failover chain
  app.post('/api/tts/stream', ttsLimiter, async (req: Request, res: Response) => {
    const body = req.body as {
      text?: unknown;
      language?: unknown;
      voice?: unknown;
      elevenlabsVoiceId?: unknown;
      expression?: unknown;
      forceRetry?: unknown;
      cacheOnly?: unknown;
    };

    if (!body || typeof body.text !== 'string') {
      res.status(400).json({ error: 'النص المطلوب نطقه غير صالح.' });
      return;
    }

    const text = stripControlChars(body.text).trim();
    if (!text) {
      res.status(400).json({ error: 'النص فاضي.' });
      return;
    }
    if (text.length > MAX_TTS_LEN) {
      res.status(400).json({ error: `النص طويل على النطق الصوتي. الحد الأقصى ${MAX_TTS_LEN} حرف.` });
      return;
    }

    const language: Language =
      typeof body.language === 'string' && (ALLOWED_LANGUAGES as readonly string[]).includes(body.language)
        ? (body.language as Language)
        : 'ar-EG';
    const voice: Voice =
      typeof body.voice === 'string' && (ALLOWED_VOICES as readonly string[]).includes(body.voice)
        ? (body.voice as Voice)
        : 'Puck';
    const rawVoice = typeof body.voice === 'string' && body.voice.trim() ? body.voice.trim() : voice;
    const reqElevenLabsVoiceId =
      typeof body.elevenlabsVoiceId === 'string' && isValidElevenLabsVoiceId(body.elevenlabsVoiceId)
        ? body.elevenlabsVoiceId.trim()
        : '';
    const effectiveElevenLabsVoiceId = reqElevenLabsVoiceId || providerConfig.elevenlabsVoiceId;
    const expression = normalizeExpression(body.expression);
    const forceRetry = body.forceRetry === true;
    const cacheOnly = body.cacheOnly === true;
    const cacheKey = `${language}|${rawVoice}|el:${effectiveElevenLabsVoiceId}|${expression}|${text}`;

    const orderedProviders = getTtsFallbackOrder();
    const isProviderReadyWithOverride = (p: TtsProviderId): boolean => {
      if (p === 'elevenlabs') {
        return Boolean(providerConfig.elevenlabsApiKey && isValidElevenLabsVoiceId(effectiveElevenLabsVoiceId));
      }
      return isTtsProviderConfigured(p);
    };
    const configuredProviders = orderedProviders.filter((p) => isProviderReadyWithOverride(p));
    const fallbackChainSnapshot = () => buildFallbackStatus().ttsFallbackChain;

    // 1. ALWAYS check cached audio FIRST — even when ALL providers are exhausted!
    const cached = getCachedTts(cacheKey);
    if (cached) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      const cachedBytes = Math.floor((cached.audioBase64.length * 3) / 4);
      writeSseEvent(res, 'meta', {
        mimeType: cached.mimeType,
        sampleRate: cached.sampleRate ?? 24000,
        cached: true,
        model: cached.model ?? ttsModel,
        isBackup: Boolean(cached.model && cached.model !== ttsModel),
        fallbackFrom: null,
        headersMs: 0,
        fallbackChain: fallbackChainSnapshot(),
      });
      writeSseEvent(res, 'audio', { data: cached.audioBase64, mimeType: cached.mimeType });
      writeSseEvent(res, 'done', {
        model: cached.model ?? ttsModel,
        headersMs: 0,
        firstAudioMs: 0,
        totalMs: 0,
        bytes: cachedBytes,
        cached: true,
        attempts: [],
        fallbackChain: fallbackChainSnapshot(),
      });
      res.end();
      return;
    }

    if (configuredProviders.length === 0) {
      res.status(503).json({
        error: 'خدمة الصوت العصبي غير متاحة لأن مفتاح GEMINI_API_KEY مش متظبط ولا يوجد مزود صوت بديل مُعدّ.',
        code: 'MISSING_API_KEY',
        fallbackChain: fallbackChainSnapshot(),
      });
      return;
    }

    const collectSkippedAttempts = (): TtsAttemptReport[] => {
      const skipped: TtsAttemptReport[] = [];
      for (const p of configuredProviders) {
        if (p === 'gemini') {
          for (const m of configuredTtsModels) {
            if (isTtsStateBlocked(getTtsModelState(m))) {
              skipped.push(buildSkippedAttempt(m));
            }
          }
        } else {
          const stKey = getTtsProviderStateKey(p);
          if (isTtsStateBlocked(getTtsModelState(stKey))) {
            skipped.push(buildSkippedAttempt(stKey, 'external'));
          }
        }
      }
      return skipped;
    };

    const computeAggregateCooldown = () => {
      let allDaily = configuredProviders.length > 0;
      let soonestRetryAt: number | null = null;
      let anyRetryKnown = false;
      let minRemainingSec = Number.POSITIVE_INFINITY;
      let lastCode: string | null = null;

      for (const p of configuredProviders) {
        const states =
          p === 'gemini'
            ? configuredTtsModels.map((m) => getTtsModelState(m))
            : [getTtsModelState(getTtsProviderStateKey(p))];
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
          if (st.cooldownCode) lastCode = st.cooldownCode;
        }
      }

      const remainingSec = Number.isFinite(minRemainingSec) ? minRemainingSec : 0;
      return {
        dailyQuotaExhausted: allDaily,
        retryAfterKnown: anyRetryKnown,
        retryAt: anyRetryKnown ? soonestRetryAt : null,
        cooldownRemainingSec: remainingSec,
        cooldownUntil: anyRetryKnown ? soonestRetryAt : remainingSec > 0 ? nowFn() + remainingSec * 1000 : null,
        cooldownReasonCode:
          lastCode || (allDaily ? 'TTS_DAILY_QUOTA' : remainingSec > 0 ? 'TTS_COOLDOWN' : null),
      };
    };

    // 2. If caller asked for cacheOnly, fail fast with ZERO upstream calls!
    if (cacheOnly) {
      const skippedAttempts = collectSkippedAttempts();
      const agg = computeAggregateCooldown();
      res.status(429).json({
        error:
          skippedAttempts.length > 0
            ? buildDualFailureSummary(skippedAttempts)
            : 'لا يوجد صوت محفوظ لهذا الرد حالياً، وخدمة الصوت متوقفة مؤقتاً.',
        code: agg.dailyQuotaExhausted ? 'TTS_CACHE_MISS_QUOTA' : 'TTS_COOLDOWN',
        ...agg,
        attempts: skippedAttempts,
        fallbackChain: fallbackChainSnapshot(),
      });
      return;
    }

    // 3. Filter to identity-compatible, configured, non-cooling-down providers in exact priority order
    const identityBlockedAttempts: TtsAttemptReport[] = [];
    const identityAllowedProviders = configuredProviders.filter((p) => {
      const idEval = evaluateRuntimeProviderIdentity(p);
      if (!idEval.eligible) {
        identityBlockedAttempts.push({
          model: p === 'cloned' ? providerConfig.clonedTtsModel : p,
          role: 'external',
          httpStatus: 409,
          code: 'VOICE_IDENTITY_LOCKED',
          reason: idEval.reasonAr,
          headersMs: null,
          firstAudioMs: null,
          durationMs: 0,
          bytes: 0,
        });
        return false;
      }
      return true;
    });

    const eligibleProviders = identityAllowedProviders.filter((p) =>
      isProviderRetryAllowed(p, { forceRetry })
    );

    if (eligibleProviders.length === 0) {
      const skippedAttempts = [...collectSkippedAttempts(), ...identityBlockedAttempts];
      const agg = computeAggregateCooldown();
      const blockedOnly =
        identityAllowedProviders.length === 0 && identityBlockedAttempts.length > 0;
      res.status(blockedOnly ? 409 : 429).json({
        error: blockedOnly
          ? 'تم إيقاف التحويل التلقائي للحفاظ على هوية صوت هيماز الموحدة — النص متاح بدون تغيير الصوت إلى متحدث مختلف.'
          : buildDualFailureSummary(skippedAttempts),
        code: blockedOnly ? 'VOICE_IDENTITY_LOCKED' : 'TTS_COOLDOWN',
        ...agg,
        attempts: skippedAttempts,
        fallbackChain: fallbackChainSnapshot(),
      });
      return;
    }

    const ensureSseHeaders = () => {
      if (res.headersSent || res.writableEnded) return;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
    };
    if (eligibleProviders.includes('gemini')) {
      ensureSseHeaders();
    }

    const attempts: TtsAttemptReport[] = collectSkippedAttempts();
    let clientClosed = false;
    let activeAbort: AbortController | null = null;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        activeAbort?.abort('CLIENT_ABORT');
      }
    });

    let succeeded = false;
    let fallbackFrom: string | null = attempts.length > 0 ? attempts[0].model : null;
    let switchedReason: string | null =
      attempts.length > 0 ? `${attempts[0].httpStatus} ${attempts[0].code}` : null;
    let lastStatus = 502;
    let lastCode = 'UPSTREAM_ERROR';
    let lastModel = eligibleProviders[0] === 'gemini' ? ttsModel : eligibleProviders[0];
    let lastHeadersMs: number | null = null;
    let lastTotalMs = 0;

    const clients = clientFactory();

    try {
      for (let pIdx = 0; pIdx < eligibleProviders.length && !succeeded && !clientClosed; pIdx++) {
        const providerId = eligibleProviders[pIdx];
        const isBackupProvider = providerId !== orderedProviders[0];

        if (providerId === 'gemini') {
          if (!clients) continue;
          const geminiCandidates = getCandidateTtsModels({ forceRetry });
          for (let i = 0; i < geminiCandidates.length && !succeeded && !clientClosed; i++) {
            const candidateModel = geminiCandidates[i];
            const isBackup = isBackupProvider || candidateModel !== ttsModel;
            const role: 'primary' | 'backup' = isBackup ? 'backup' : 'primary';
            const attemptStart = performance.now();
            let headersMs: number | null = null;
            let firstAudioMs: number | null = null;
            let didTimeout = false;
            const pcmChunks: Buffer[] = [];
            let totalBytes = 0;

            const upstreamAbort = new AbortController();
            activeAbort = upstreamAbort;
            const timeoutTimer = setTimeout(() => {
              didTimeout = true;
              upstreamAbort.abort('TTS_TIMEOUT');
            }, ttsTimeoutMs);

            try {
              const stream = await raceWithTimeout(
                clients.audioAi.interactions.create(
                  {
                    model: candidateModel,
                    input: [
                      {
                        type: 'text',
                        text,
                        annotations: [
                          {
                            type: 'speech_metadata',
                            style: getSpeechStyleForExpression(expression, language),
                          },
                        ],
                      },
                    ],
                    response_format: { type: 'audio' },
                    generation_config: {
                      speech_config: [{ language, voice }],
                    },
                    stream: true,
                    store: false,
                  },
                  {
                    retries: { strategy: 'none' },
                    timeout_ms: ttsTimeoutMs,
                    signal: upstreamAbort.signal,
                    fetch_options: { signal: upstreamAbort.signal },
                  }
                ),
                ttsTimeoutMs + 250,
                'TTS'
              );

              headersMs = Math.round(performance.now() - attemptStart);
              let metaSent = false;

              for await (const event of stream) {
                if (clientClosed) break;
                if (event.event_type === 'step.delta' && event.delta.type === 'audio' && event.delta.data) {
                  if (firstAudioMs === null) {
                    firstAudioMs = Math.round(performance.now() - attemptStart);
                  }
                  if (!metaSent) {
                    metaSent = true;
                    writeSseEvent(res, 'meta', {
                      mimeType: 'audio/l16',
                      sampleRate: 24000,
                      cached: false,
                      provider: 'gemini',
                      model: candidateModel,
                      isBackup,
                      fallbackFrom: isBackup ? (fallbackFrom ?? ttsModel) : null,
                      switchedReason: isBackup ? switchedReason : null,
                      headersMs,
                      fallbackChain: fallbackChainSnapshot(),
                    });
                  }
                  const buf = Buffer.from(event.delta.data, 'base64');
                  totalBytes += buf.length;
                  pcmChunks.push(buf);
                  writeSseEvent(res, 'audio', { data: event.delta.data, mimeType: 'audio/l16' });
                }
              }

              if (clientClosed) break;
              const totalMs = Math.round(performance.now() - attemptStart);

              if (pcmChunks.length > 0 && totalBytes > 0) {
                const full = Buffer.concat(pcmChunks);
                recordTtsModelSuccess(candidateModel, {
                  firstAudioMs: firstAudioMs ?? totalMs,
                  totalMs,
                  bytes: full.length,
                });
                attempts.push({
                  model: candidateModel,
                  role,
                  httpStatus: 200,
                  code: 'OK',
                  reason: 'تم توليد الصوت بنجاح',
                  headersMs,
                  firstAudioMs: firstAudioMs ?? totalMs,
                  durationMs: totalMs,
                  bytes: full.length,
                  switchedReason: isBackup ? switchedReason : null,
                });
                if (full.length <= 1_200_000) {
                  setCachedTts(cacheKey, {
                    audioBase64: full.toString('base64'),
                    mimeType: 'audio/l16',
                    sampleRate: 24000,
                    model: candidateModel,
                    createdAt: nowFn(),
                  });
                }
                console.info(
                  `[HIMAZZ TTS] provider=gemini model=${candidateModel} role=${role} backup=${isBackup} switchedReason="${switchedReason ?? 'none'}" voice=${voice} lang=${language} status=200 headersMs=${headersMs} ttfaMs=${firstAudioMs ?? totalMs} totalMs=${totalMs} bytes=${full.length}`
                );
                writeSseEvent(res, 'done', {
                  provider: 'gemini',
                  model: candidateModel,
                  isBackup,
                  fallbackFrom: isBackup ? (fallbackFrom ?? ttsModel) : null,
                  switchedReason: isBackup ? switchedReason : null,
                  headersMs,
                  firstAudioMs: firstAudioMs ?? totalMs,
                  totalMs,
                  bytes: full.length,
                  cached: false,
                  attempts,
                  fallbackChain: fallbackChainSnapshot(),
                });
                succeeded = true;
                break;
              }

              const emptyErr = {
                status: 502,
                code: 'EMPTY_AUDIO',
                message: 'لم يرجع خادم Gemini TTS أي بيانات صوتية (EMPTY_AUDIO).',
                isRateLimit: false,
                isDailyQuota: false,
                isTransient: true,
                retryAfterSec: null,
                detail: 'empty audio stream',
              };
              recordTtsModelFailure(candidateModel, emptyErr);
              attempts.push({
                model: candidateModel,
                role,
                httpStatus: 502,
                code: 'EMPTY_AUDIO',
                reason: emptyErr.message,
                headersMs,
                firstAudioMs: null,
                durationMs: totalMs,
                bytes: 0,
                switchedReason: isBackup ? switchedReason : null,
              });
              fallbackFrom = candidateModel;
              switchedReason = '502 EMPTY_AUDIO';
              lastStatus = 502;
              lastCode = 'EMPTY_AUDIO';
              lastModel = candidateModel;
              lastHeadersMs = headersMs;
              lastTotalMs = totalMs;
            } catch (err) {
              const totalMs = Math.round(performance.now() - attemptStart);
              const mapped = mapGeminiError(err, { isTts: true, didTimeout, clientAborted: clientClosed });
              if (mapped.code === 'CLIENT_ABORT') break;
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
                switchedReason: isBackup ? switchedReason : null,
              });
              console.error(
                `[HIMAZZ TTS] provider=gemini model=${candidateModel} role=${role} status=${mapped.status} code=${mapped.code} retryAfter=${mapped.retryAfterSec ?? 'none'} totalMs=${totalMs}`
              );
              fallbackFrom = candidateModel;
              switchedReason = `${mapped.status} ${mapped.code}`;
              lastStatus = mapped.status;
              lastCode = mapped.code;
              lastModel = candidateModel;
              lastHeadersMs = headersMs;
              lastTotalMs = totalMs;
              // Abort chain only if partial audio was already streamed to client
              if (pcmChunks.length > 0) {
                succeeded = true; // prevent mixing two audio streams
                writeSseEvent(res, 'error', {
                  error: mapped.message,
                  code: mapped.code,
                  status: mapped.status,
                  model: candidateModel,
                  attempts,
                  fallbackChain: fallbackChainSnapshot(),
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

        if (providerId === 'openai') {
          const extAbort = new AbortController();
          activeAbort = extAbort;
          const extRes = await synthesizeExternalOpenAiTts({
            text,
            voice,
            language,
            expression,
            signal: extAbort.signal,
          });
          activeAbort = null;

          if (clientClosed) break;
          if (extRes.ok) {
            recordTtsModelSuccess('openai-tts', {
              firstAudioMs: extRes.headersMs,
              totalMs: extRes.totalMs,
              bytes: extRes.pcmBuffer.length,
            });
            const extBase64 = extRes.pcmBuffer.toString('base64');
            if (extRes.pcmBuffer.length <= 1_200_000) {
              setCachedTts(cacheKey, {
                audioBase64: extBase64,
                mimeType: 'audio/l16',
                sampleRate: 24000,
                model: extRes.model,
                createdAt: nowFn(),
              });
            }
            attempts.push({
              model: extRes.model,
              role: isBackupProvider ? 'external' : 'primary',
              httpStatus: 200,
              code: 'OK',
              reason: 'تم توليد الصوت عبر OpenAI TTS بنجاح',
              headersMs: extRes.headersMs,
              firstAudioMs: extRes.headersMs,
              durationMs: extRes.totalMs,
              bytes: extRes.pcmBuffer.length,
              switchedReason: isBackupProvider ? switchedReason : null,
            });
            writeSseEvent(res, 'meta', {
              mimeType: 'audio/l16',
              sampleRate: 24000,
              cached: false,
              provider: 'openai',
              model: extRes.model,
              isBackup: isBackupProvider,
              fallbackFrom: isBackupProvider ? (fallbackFrom ?? orderedProviders[0]) : null,
              switchedReason: isBackupProvider ? switchedReason : null,
              headersMs: extRes.headersMs,
              fallbackChain: fallbackChainSnapshot(),
            });
            writeSseEvent(res, 'audio', { data: extBase64, mimeType: 'audio/l16' });
            writeSseEvent(res, 'done', {
              provider: 'openai',
              model: extRes.model,
              isBackup: isBackupProvider,
              fallbackFrom: isBackupProvider ? (fallbackFrom ?? orderedProviders[0]) : null,
              switchedReason: isBackupProvider ? switchedReason : null,
              headersMs: extRes.headersMs,
              firstAudioMs: extRes.headersMs,
              totalMs: extRes.totalMs,
              bytes: extRes.pcmBuffer.length,
              cached: false,
              attempts,
              fallbackChain: fallbackChainSnapshot(),
            });
            succeeded = true;
          } else if (extRes.mapped.code !== 'CLIENT_ABORT') {
            recordTtsModelFailure('openai-tts', extRes.mapped);
            attempts.push({
              model: OPENAI_TTS_MODEL,
              role: isBackupProvider ? 'external' : 'primary',
              httpStatus: extRes.mapped.status,
              code: extRes.mapped.code,
              reason: extRes.mapped.message,
              headersMs: extRes.headersMs,
              firstAudioMs: null,
              durationMs: extRes.totalMs,
              bytes: 0,
              switchedReason: isBackupProvider ? switchedReason : null,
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

        // External adapters: ElevenLabs (real-time streaming) / Azure AI Speech / Cloned Bridge
        const adapter = createExternalTtsAdapter(providerId, providerConfig, {
          fetchFn: options.providerFetch ?? externalTtsFetch,
          timeoutMs: ttsTimeoutMs,
        });
        const adapterReady =
          adapter &&
          (providerId === 'elevenlabs'
            ? Boolean(providerConfig.elevenlabsApiKey && isValidElevenLabsVoiceId(effectiveElevenLabsVoiceId))
            : adapter.isConfigured());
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
            ...(providerId === 'elevenlabs' && effectiveElevenLabsVoiceId
              ? { voiceId: effectiveElevenLabsVoiceId }
              : {}),
            signal: synthAbort.signal,
            timeoutMs: ttsTimeoutMs,
            onChunk:
              providerId === 'elevenlabs'
                ? (chunk, meta) => {
                    if (clientClosed) return;
                    streamedChunks++;
                    if (!streamedMetaSent) {
                      streamedMetaSent = true;
                      ensureSseHeaders();
                      writeSseEvent(res, 'meta', {
                        model: meta.model,
                        provider: providerId,
                        voice: meta.voice,
                        mimeType: meta.mimeType,
                        sampleRate: 44_100,
                        cached: false,
                        isBackup: isBackupProvider,
                        fallbackFrom: isBackupProvider ? (fallbackFrom ?? orderedProviders[0]) : null,
                        switchedReason: isBackupProvider ? switchedReason : null,
                        headersMs: meta.headersMs,
                        fallbackChain: fallbackChainSnapshot(),
                      });
                    }
                    writeSseEvent(res, 'audio', {
                      data: chunk.toString('base64'),
                      mimeType: meta.mimeType,
                    });
                  }
                : undefined,
          });
          activeAbort = null;
          if (clientClosed) break;
          const totalMs = synthesized.totalMs ?? Math.round(performance.now() - synthStartedAt);
          const headersMs = synthesized.headersMs ?? totalMs;
          const firstAudioMs = synthesized.firstAudioMs ?? totalMs;
          if (synthesized.bytes <= 1_200_000) {
            setCachedTts(cacheKey, {
              audioBase64: synthesized.audioBase64,
              mimeType: synthesized.mimeType,
              sampleRate: synthesized.sampleRate ?? (providerId === 'elevenlabs' ? 44_100 : 24_000),
              model: synthesized.model,
              createdAt: nowFn(),
            });
          }
          recordTtsModelSuccess(providerId, {
            firstAudioMs,
            totalMs,
            bytes: synthesized.bytes,
          });
          attempts.push({
            model: synthesized.model,
            role: isBackupProvider ? 'external' : 'primary',
            httpStatus: 200,
            code: 'OK',
            reason: `تم توليد الصوت عبر ${providerId} بنجاح`,
            headersMs,
            firstAudioMs,
            durationMs: totalMs,
            bytes: synthesized.bytes,
            switchedReason: isBackupProvider ? switchedReason : null,
          });
          if (!streamedMetaSent) {
            ensureSseHeaders();
            writeSseEvent(res, 'meta', {
              model: synthesized.model,
              provider: synthesized.provider,
              voice: synthesized.voice,
              mimeType: synthesized.mimeType,
              sampleRate: synthesized.sampleRate ?? (providerId === 'elevenlabs' ? 44_100 : 24_000),
              cached: false,
              isBackup: isBackupProvider,
              fallbackFrom: isBackupProvider ? (fallbackFrom ?? orderedProviders[0]) : null,
              switchedReason: isBackupProvider ? switchedReason : null,
              headersMs,
              fallbackChain: fallbackChainSnapshot(),
            });
            writeSseEvent(res, 'audio', {
              data: synthesized.audioBase64,
              mimeType: synthesized.mimeType,
            });
          }
          console.info(
            `[HIMAZZ TTS] provider=${synthesized.provider} model=${synthesized.model} role=${isBackupProvider ? 'backup' : 'primary'} voice=${synthesized.voice} lang=${language} status=200 headersMs=${headersMs} ttfaMs=${firstAudioMs} totalMs=${totalMs} bytes=${synthesized.bytes} chunks=${streamedChunks || 1}`
          );
          writeSseEvent(res, 'done', {
            cached: false,
            bytes: synthesized.bytes,
            provider: synthesized.provider,
            model: synthesized.model,
            voice: synthesized.voice,
            isBackup: isBackupProvider,
            fallbackFrom: isBackupProvider ? (fallbackFrom ?? orderedProviders[0]) : null,
            switchedReason: isBackupProvider ? switchedReason : null,
            headersMs,
            firstAudioMs,
            totalMs,
            attempts,
            fallbackChain: fallbackChainSnapshot(),
          });
          succeeded = true;
        } catch (err) {
          activeAbort = null;
          if (clientClosed) break;
          if (streamedChunks > 0) {
            // Partial audio already emitted to client; stop without mixing two providers
            const pErrPartial =
              err instanceof ProviderError
                ? err
                : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
                    status: 502,
                    provider: providerId,
                  });
            succeeded = true;
            writeSseEvent(res, 'error', {
              error: pErrPartial.message,
              code: pErrPartial.code,
              status: pErrPartial.status,
              model: adapter.model || providerId,
              attempts,
              fallbackChain: fallbackChainSnapshot(),
            });
            break;
          }
          const totalMs = Math.round(performance.now() - synthStartedAt);
          const pErr =
            err instanceof ProviderError
              ? err
              : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
                  status: 502,
                  provider: providerId,
                });
          const isQuota = pErr.status === 429;
          const isDailyQuota =
            isQuota &&
            (/quota|daily|credit|limit_exceeded|character/i.test(`${pErr.code} ${pErr.message}`) ||
              (pErr.retryAfterSec !== null && pErr.retryAfterSec > 300));
          const normalizedCode = isDailyQuota
            ? 'TTS_DAILY_QUOTA'
            : isQuota
              ? 'TTS_RATE_LIMITED'
              : pErr.code;
          recordTtsModelFailure(providerId, {
            status: pErr.status,
            code: normalizedCode,
            message: pErr.message,
            isRateLimit: isQuota,
            isTransient: pErr.retryable,
            isDailyQuota,
            retryAfterSec: pErr.retryAfterSec,
            detail: pErr.message,
          });
          attempts.push({
            model: adapter.model || providerId,
            role: isBackupProvider ? 'external' : 'primary',
            httpStatus: pErr.status,
            code: normalizedCode,
            reason: pErr.message,
            headersMs: null,
            firstAudioMs: null,
            durationMs: totalMs,
            bytes: 0,
            switchedReason: isBackupProvider ? switchedReason : null,
          });
          console.error(
            `[HIMAZZ TTS] provider=${providerId} status=${pErr.status} code=${normalizedCode} retryAfter=${pErr.retryAfterSec ?? 'none'} totalMs=${totalMs}`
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
          error: attempts.length > 0 ? buildDualFailureSummary(attempts) : 'كل محركات الصوت غير متاحة حالياً.',
          code: agg.dailyQuotaExhausted || agg.cooldownRemainingSec > 0 ? 'TTS_COOLDOWN' : lastCode,
          ...agg,
          status: lastStatus,
          model: lastModel,
          headersMs: lastHeadersMs,
          totalMs: lastTotalMs,
          attempts,
          fallbackChain: fallbackChainSnapshot(),
        };
        if (!res.headersSent) {
          res.status(lastStatus).json(errPayload);
        } else {
          writeSseEvent(res, 'error', errPayload);
        }
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  // Unary WAV TTS endpoint with matching per-model failover & zero blind retries
  app.post('/api/tts', ttsLimiter, async (req: Request, res: Response) => {
    const clients = clientFactory();
    if (!clients) {
      res.status(503).json({
        error: 'خدمة الصوت العصبي غير متاحة لأن مفتاح GEMINI_API_KEY مش متظبط.',
        code: 'MISSING_API_KEY',
      });
      return;
    }

    const body = req.body as {
      text?: unknown;
      language?: unknown;
      voice?: unknown;
      expression?: unknown;
      forceRetry?: unknown;
    };

    if (!body || typeof body.text !== 'string') {
      res.status(400).json({ error: 'النص المطلوب نطقه غير صالح.' });
      return;
    }

    const text = stripControlChars(body.text).trim();
    if (!text) {
      res.status(400).json({ error: 'النص فاضي.' });
      return;
    }
    if (text.length > MAX_TTS_LEN) {
      res.status(400).json({ error: `النص طويل على النطق الصوتي. الحد الأقصى ${MAX_TTS_LEN} حرف.` });
      return;
    }

    const language: Language =
      typeof body.language === 'string' && (ALLOWED_LANGUAGES as readonly string[]).includes(body.language)
        ? (body.language as Language)
        : 'ar-EG';
    const voice: Voice =
      typeof body.voice === 'string' && (ALLOWED_VOICES as readonly string[]).includes(body.voice)
        ? (body.voice as Voice)
        : 'Puck';
    const expression = normalizeExpression(body.expression);
    const forceRetry = body.forceRetry === true;
    const cacheOnly = (body as { cacheOnly?: unknown }).cacheOnly === true;
    const cacheKey = `wav:${language}:${voice}:${expression}:${text}`;
    // Always serve cached audio FIRST even if models are currently exhausted
    const cached = getCachedTts(cacheKey);
    if (cached) {
      res.json({
        audioBase64: cached.audioBase64,
        mimeType: cached.mimeType,
        model: cached.model ?? ttsModel,
        voice,
        cached: true,
        attempts: [],
      });
      return;
    }

    if (cacheOnly) {
      const cooldownState = getTtsCooldownState();
      const skippedAttempts = configuredTtsModels.map((m) => buildSkippedAttempt(m));
      res.status(429).json({
        error: buildDualFailureSummary(skippedAttempts),
        code: cooldownState.dailyQuotaExhausted ? 'TTS_CACHE_MISS_QUOTA' : 'TTS_COOLDOWN',
        cooldownReasonCode: cooldownState.code,
        dailyQuotaExhausted: cooldownState.dailyQuotaExhausted,
        retryAfterKnown: cooldownState.retryAfterKnown,
        retryAt: cooldownState.retryAt,
        cooldownRemainingSec: cooldownState.remainingSec,
        cooldownUntil: cooldownState.until,
        attempts: skippedAttempts,
      });
      return;
    }

    const candidates = getCandidateTtsModels({ forceRetry });
    if (candidates.length === 0) {
      const cooldownState = getTtsCooldownState();
      const skippedAttempts = configuredTtsModels.map((m) => buildSkippedAttempt(m));
      res.status(429).json({
        error: cooldownState.reason || buildDualFailureSummary(skippedAttempts),
        code: 'TTS_COOLDOWN',
        cooldownReasonCode: cooldownState.code,
        dailyQuotaExhausted: cooldownState.dailyQuotaExhausted,
        retryAfterKnown: cooldownState.retryAfterKnown,
        retryAt: cooldownState.retryAt,
        cooldownRemainingSec: cooldownState.remainingSec,
        cooldownUntil: cooldownState.until,
        attempts: skippedAttempts,
      });
      return;
    }

    const attempts: TtsAttemptReport[] = configuredTtsModels
      .filter((m) => !candidates.includes(m))
      .map((m) => buildSkippedAttempt(m));
    let fallbackFrom: string | null = attempts.length > 0 ? attempts[0].model : null;
    let switchedReason: string | null =
      attempts.length > 0 ? `${attempts[0].httpStatus} ${attempts[0].code} (cooldown)` : null;

    let lastMappedError: ReturnType<typeof mapGeminiError> | null = null;
    for (let i = 0; i < candidates.length; i++) {
      const candidateModel = candidates[i];
      const role: 'primary' | 'backup' = candidateModel === ttsModel ? 'primary' : 'backup';
      const isBackup = role === 'backup';
      const attemptStart = performance.now();
      let didTimeout = false;
      const upstreamAbort = new AbortController();
      const timeoutTimer = setTimeout(() => {
        didTimeout = true;
        upstreamAbort.abort('TTS_TIMEOUT');
      }, ttsTimeoutMs);

      try {
        const interaction = await raceWithTimeout(
          clients.audioAi.interactions.create(
            {
              model: candidateModel,
              input: [
                {
                  type: 'text',
                  text,
                  annotations: [
                    {
                      type: 'speech_metadata',
                      style: getSpeechStyleForExpression(expression, language),
                    },
                  ],
                },
              ],
              response_format: { type: 'audio' },
              generation_config: {
                speech_config: [{ language, voice }],
              },
              store: false,
            },
            {
              retries: { strategy: 'none' },
              timeout_ms: ttsTimeoutMs,
              signal: upstreamAbort.signal,
              fetch_options: { signal: upstreamAbort.signal },
            }
          ),
          ttsTimeoutMs + 250,
          'TTS'
        );

        const totalMs = Math.round(performance.now() - attemptStart);
        const audio = interaction.output_audio;
        if (!audio?.data) {
          const emptyErr = {
            status: 502,
            code: 'EMPTY_AUDIO',
            message: 'لم يرجع خادم Gemini TTS أي بيانات صوتية (EMPTY_AUDIO).',
            isRateLimit: false,
            isDailyQuota: false,
            isTransient: true,
            retryAfterSec: null,
            detail: 'empty unary audio',
          };
          lastMappedError = emptyErr;
          recordTtsModelFailure(candidateModel, emptyErr);
          attempts.push({
            model: candidateModel,
            role,
            httpStatus: 502,
            code: 'EMPTY_AUDIO',
            reason: emptyErr.message,
            headersMs: null,
            firstAudioMs: null,
            durationMs: totalMs,
            bytes: 0,
            switchedReason: isBackup ? switchedReason : null,
          });
          if (i + 1 < candidates.length) {
            fallbackFrom = candidateModel;
            switchedReason = '502 EMPTY_AUDIO';
            continue;
          }
          res.status(502).json({
            error: attempts.length > 1 ? buildDualFailureSummary(attempts) : emptyErr.message,
            code: emptyErr.code,
            model: candidateModel,
            attempts,
          });
          return;
        }

        const bytes = Buffer.from(audio.data, 'base64').length;
        recordTtsModelSuccess(candidateModel, { firstAudioMs: totalMs, totalMs, bytes });
        attempts.push({
          model: candidateModel,
          role,
          httpStatus: 200,
          code: 'OK',
          reason: 'تم توليد الصوت بنجاح',
          headersMs: null,
          firstAudioMs: totalMs,
          durationMs: totalMs,
          bytes,
          switchedReason: isBackup ? switchedReason : null,
        });
        console.info(
          `[HIMAZZ TTS] model=${candidateModel} role=${role} backup=${isBackup} switchedReason="${switchedReason ?? 'none'}" voice=${voice} lang=${language} mode=unary chars=${text.length} status=200 totalMs=${totalMs} bytes=${bytes} forceRetry=${forceRetry}`
        );

        setCachedTts(cacheKey, {
          audioBase64: audio.data,
          mimeType: audio.mime_type || 'audio/wav',
          model: candidateModel,
          createdAt: Date.now(),
        });

        res.json({
          audioBase64: audio.data,
          mimeType: audio.mime_type || 'audio/wav',
          model: candidateModel,
          isBackup,
          fallbackFrom: isBackup ? (fallbackFrom ?? ttsModel) : null,
          switchedReason: isBackup ? switchedReason : null,
          voice,
          totalMs,
          bytes,
          cached: false,
          attempts,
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
          switchedReason: isBackup ? switchedReason : null,
        });
        console.error(
          `[HIMAZZ TTS] model=${candidateModel} role=${role} backup=${isBackup} switchedReason="${switchedReason ?? 'none'}" voice=${voice} lang=${language} mode=unary chars=${text.length} status=${mapped.status} code=${mapped.code} retryAfter=${mapped.retryAfterSec ?? 'none'} totalMs=${totalMs} forceRetry=${forceRetry} detail="${mapped.detail}"`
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
      code: 'SERVICE_UNAVAILABLE',
      message: 'تعذر توليد الصوت من Gemini TTS حالياً.',
    };
    const latestCd = getTtsCooldownState();
    const lastModel = attempts[attempts.length - 1]?.model ?? ttsModel;
    const modelState = getTtsModelState(lastModel);
    const modelCdSec = getRemainingCooldownSec(modelState.cooldownUntil);
    res.status(mappedOut.status).json({
      error: attempts.length > 1 ? buildDualFailureSummary(attempts) : mappedOut.message,
      code: latestCd.active ? 'TTS_COOLDOWN' : mappedOut.code,
      cooldownReasonCode: modelState.cooldownCode ?? mappedOut.code,
      cooldownRemainingSec: modelCdSec,
      cooldownUntil: modelCdSec > 0 ? modelState.cooldownUntil : null,
      attempts,
    });
  });

  // Optional real STT endpoint — defaults to Gemini STT; supports Groq Whisper when STT_PROVIDER=groq
  app.post('/api/stt', sttLimiter, async (req: Request, res: Response) => {
    if (providerConfig.sttProvider === 'groq') {
      const body = req.body as { audioBase64?: unknown; mimeType?: unknown; language?: unknown };
      if (!body || typeof body.audioBase64 !== 'string' || !body.audioBase64.trim()) {
        res.status(400).json({ error: 'بيانات الصوت مطلوبة.' });
        return;
      }
      const cleanBase64 = body.audioBase64.trim();
      if (cleanBase64.length > MAX_AUDIO_BASE64_LEN || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
        res.status(400).json({ error: 'ملف الصوت غير صالح أو حجمه كبير جداً.' });
        return;
      }
      const rawMime = typeof body.mimeType === 'string' ? body.mimeType.split(';')[0].trim().toLowerCase() : 'audio/webm';
      const mimeType = (ALLOWED_AUDIO_MIMES as readonly string[]).includes(rawMime) ? rawMime : 'audio/webm';
      const language: Language =
        typeof body.language === 'string' && (ALLOWED_LANGUAGES as readonly string[]).includes(body.language)
          ? (body.language as Language)
          : 'ar-EG';

      const sttAdapter = createExternalSttAdapter('groq', providerConfig, {
        fetchFn: options.providerFetch,
      });
      if (!sttAdapter || !sttAdapter.isConfigured()) {
        res.status(503).json({
          error: 'خدمة Groq Whisper STT غير متاحة لأن مفتاح GROQ_API_KEY غير مضبوط.',
          code: 'MISSING_API_KEY',
        });
        return;
      }
      try {
        const result = await sttAdapter.transcribe({ audioBase64: cleanBase64, mimeType, language });
        res.json(result);
      } catch (err) {
        const pErr =
          err instanceof ProviderError
            ? err
            : new ProviderError(redactSecrets(err instanceof Error ? err.message : String(err)), {
                status: 502,
                provider: 'Groq Whisper',
              });
        console.error(`[HIMAZZ /api/stt] provider=groq status=${pErr.status} code=${pErr.code}`);
        res.status(pErr.status).json({ error: pErr.message, code: pErr.code });
      }
      return;
    }

    const clients = clientFactory();
    if (!clients) {
      res.status(503).json({
        error: 'خدمة تفريغ الصوت غير متاحة لأن مفتاح GEMINI_API_KEY مش متظبط.',
        code: 'MISSING_API_KEY',
      });
      return;
    }

    const body = req.body as {
      audioBase64?: unknown;
      mimeType?: unknown;
      language?: unknown;
    };

    if (!body || typeof body.audioBase64 !== 'string' || !body.audioBase64.trim()) {
      res.status(400).json({ error: 'بيانات الصوت مطلوبة.' });
      return;
    }

    const cleanBase64 = body.audioBase64.trim();
    if (cleanBase64.length > MAX_AUDIO_BASE64_LEN || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
      res.status(400).json({ error: 'ملف الصوت غير صالح أو حجمه كبير جداً.' });
      return;
    }

    const rawMime = typeof body.mimeType === 'string' ? body.mimeType.split(';')[0].trim().toLowerCase() : 'audio/webm';
    const mimeType = (ALLOWED_AUDIO_MIMES as readonly string[]).includes(rawMime) ? rawMime : 'audio/webm';
    const language: Language =
      typeof body.language === 'string' && (ALLOWED_LANGUAGES as readonly string[]).includes(body.language)
        ? (body.language as Language)
        : 'ar-EG';

    try {
      const interaction = await clients.audioAi.interactions.create({
        model: STT_MODEL,
        input: [
          {
            type: 'audio',
            data: cleanBase64,
            mime_type: mimeType,
          },
          {
            type: 'text',
            text:
              language === 'ar-EG'
                ? 'Transcribe this Egyptian Arabic speech accurately. Output only the spoken transcript.'
                : 'Transcribe this audio accurately. Output only the spoken transcript.',
          },
        ],
        store: false,
      });

      res.json({
        transcript: (interaction.output_text || '').trim(),
        model: STT_MODEL,
      });
    } catch (err) {
      const mapped = mapGeminiError(err);
      console.error(`[HIMAZZ /api/stt] status=${mapped.status} code=${mapped.code}`);
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'المسار غير موجود.' });
  });

  return app;
}

async function startServer() {
  const app = createApiApp();
  const isProd = process.env.NODE_ENV === 'production';
  const serveStatic = (process.env.SERVE_STATIC || '').trim().toLowerCase() !== 'false';

  if (!serveStatic) {
    console.log('HIMAZZ AI running in API-only mode (SERVE_STATIC=false).');
  } else if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir, { index: false }));
    app.get('*', (req: Request, res: Response) => {
      const requested = path.resolve(distDir, '.' + req.path);
      if (
        requested.startsWith(distDir + path.sep) &&
        fs.existsSync(requested) &&
        fs.statSync(requested).isFile()
      ) {
        res.sendFile(requested);
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`HIMAZZ AI server listening on http://localhost:${PORT}`);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  startServer().catch((err) => {
    console.error('Failed to start HIMAZZ AI server:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
