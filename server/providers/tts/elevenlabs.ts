import { DEFAULT_ELEVENLABS_MODEL_ID } from '../config.ts';
import {
  mapHttpProviderStatus,
  parseRetryAfterSec,
  ProviderError,
  redactSecrets,
  type TtsProviderAdapter,
  type TtsSynthesizeRequest,
  type TtsSynthesizeResult,
} from '../types.ts';

export interface ElevenLabsTtsOptions {
  apiKey: string;
  voiceId: string;
  modelId?: string;
  fetchFn?: typeof fetch;
  defaultTimeoutMs?: number;
}

export const ELEVENLABS_VOICE_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

export function isValidElevenLabsVoiceId(id: string | undefined | null): boolean {
  const trimmed = (id || '').trim();
  return Boolean(trimmed && ELEVENLABS_VOICE_ID_RE.test(trimmed));
}

export function createElevenLabsTtsAdapter(options: ElevenLabsTtsOptions): TtsProviderAdapter {
  const fetchFn = options.fetchFn ?? fetch;
  const modelId = (options.modelId || DEFAULT_ELEVENLABS_MODEL_ID).trim();
  const defaultVoiceId = options.voiceId.trim();
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 15_000;

  return {
    id: 'elevenlabs',
    model: modelId,
    isConfigured: () => Boolean(options.apiKey.trim() && isValidElevenLabsVoiceId(defaultVoiceId)),

    async synthesize(req: TtsSynthesizeRequest): Promise<TtsSynthesizeResult> {
      const apiKey = options.apiKey.trim();
      const effectiveVoiceId = isValidElevenLabsVoiceId(req.voiceId)
        ? req.voiceId!.trim()
        : defaultVoiceId;

      if (!apiKey || !isValidElevenLabsVoiceId(effectiveVoiceId)) {
        throw new ProviderError('إعدادات ElevenLabs غير مكتملة (المفتاح أو معرف الصوت Voice ID).', {
          status: 503,
          code: 'MISSING_API_KEY',
          provider: 'ElevenLabs',
          retryable: false,
        });
      }

      const cleanText = req.text.trim();
      if (!cleanText) {
        throw new ProviderError('النص المطلوب نطقه فارغ.', {
          status: 400,
          code: 'EMPTY_TEXT',
          provider: 'ElevenLabs',
          retryable: false,
        });
      }

      // Low-latency real-time streaming endpoint for conversational speech
      const endpoint = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(
        effectiveVoiceId
      )}/stream?output_format=mp3_44100_128`;

      const controller = new AbortController();
      let timedOut = false;
      const onExternalAbort = () => controller.abort(req.signal?.reason);
      if (req.signal) {
        if (req.signal.aborted) controller.abort(req.signal.reason);
        else req.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, req.timeoutMs ?? defaultTimeoutMs);

      const startedAt = performance.now();
      const languageCode = req.language === 'ar-EG' ? 'ar' : 'en';

      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'xi-api-key': apiKey,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg',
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
              use_speaker_boost: true,
            },
          }),
          signal: controller.signal,
        });

        const headersMs = Math.round(performance.now() - startedAt);

        if (!res.ok) {
          const bodyText = await res.text().catch(() => '');
          throw mapHttpProviderStatus(
            'ElevenLabs',
            res.status,
            redactSecrets(bodyText, [apiKey]),
            parseRetryAfterSec(res.headers.get('retry-after'))
          );
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let firstAudioMs: number | null = null;

        if (res.body && typeof res.body.getReader === 'function') {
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
                mimeType: 'audio/mpeg',
                headersMs,
                firstAudioMs,
                model: modelId,
                voice: effectiveVoiceId,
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
              mimeType: 'audio/mpeg',
              headersMs,
              firstAudioMs,
              model: modelId,
              voice: effectiveVoiceId,
            });
          }
        }

        const totalMs = Math.round(performance.now() - startedAt);
        if (totalBytes === 0) {
          throw new ProviderError('ElevenLabs أعاد استجابة صوتية فارغة.', {
            status: 502,
            code: 'EMPTY_AUDIO',
            provider: 'ElevenLabs',
            retryable: true,
          });
        }

        const fullBuf = Buffer.concat(chunks);
        return {
          audioBase64: fullBuf.toString('base64'),
          mimeType: 'audio/mpeg',
          provider: 'elevenlabs',
          model: modelId,
          voice: effectiveVoiceId,
          bytes: fullBuf.byteLength,
          headersMs,
          firstAudioMs: firstAudioMs ?? totalMs,
          totalMs,
        };
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        if (timedOut) {
          throw new ProviderError('انتهت مهلة الرد من ElevenLabs.', {
            status: 504,
            code: 'PROVIDER_TIMEOUT',
            provider: 'ElevenLabs',
            retryable: true,
          });
        }
        if (err instanceof Error && err.name === 'AbortError') throw err;
        throw new ProviderError(
          `تعذر الاتصال بـ ElevenLabs: ${redactSecrets(
            err instanceof Error ? err.message : String(err),
            [apiKey]
          )}`,
          {
            status: 502,
            code: 'PROVIDER_NETWORK_ERROR',
            provider: 'ElevenLabs',
            retryable: true,
          }
        );
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}
