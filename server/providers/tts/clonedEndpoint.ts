import {
  mapHttpProviderStatus,
  parseRetryAfterSec,
  ProviderError,
  redactSecrets,
  type TtsProviderAdapter,
  type TtsSynthesizeRequest,
  type TtsSynthesizeResult,
} from '../types.ts';
import {
  DEFAULT_VOICE_IDENTITY_PROFILE,
  isSafeEndpointUrl,
  type VoiceIdentityProfile,
} from './voiceIdentity.ts';

export interface ClonedEndpointTtsOptions {
  endpointUrl: string;
  apiKey?: string;
  modelName?: string;
  referenceAudioId?: string;
  voiceIdentity?: VoiceIdentityProfile;
  fetchFn?: typeof fetch;
  defaultTimeoutMs?: number;
}

/**
 * Optional server-side HTTP bridge adapter for self-hosted / GPU-hosted
 * zero-shot voice-cloning engines (VoiceTut-TTS, SILMA-TTS, Habibi-TTS EGY,
 * NAMAA-Egyptian-TTS, Qwen3-TTS, etc.).
 *
 * Security:
 * - Validates endpoint scheme (http/https only, no embedded credentials).
 * - Sends API key strictly via Authorization Bearer header from server env.
 * - Never exposes secrets or raw upstream errors to clients.
 * - Requires an explicit referenceAudioId so it never falls back to a random speaker.
 */
export function createClonedEndpointTtsAdapter(
  options: ClonedEndpointTtsOptions
): TtsProviderAdapter {
  const fetchFn = options.fetchFn ?? fetch;
  const endpointUrl = (options.endpointUrl || '').trim();
  const apiKey = (options.apiKey || '').trim();
  const modelName = (options.modelName || 'custom-cloned-tts').trim();
  const referenceAudioId = (options.referenceAudioId || '').trim();
  const identity = options.voiceIdentity ?? DEFAULT_VOICE_IDENTITY_PROFILE;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 25_000;

  return {
    id: 'cloned',
    model: modelName,
    isConfigured: () => Boolean(isSafeEndpointUrl(endpointUrl) && referenceAudioId),

    async synthesize(req: TtsSynthesizeRequest): Promise<TtsSynthesizeResult> {
      if (!isSafeEndpointUrl(endpointUrl)) {
        throw new ProviderError(
          'رابط خادم الاستنساخ الصوتي غير مضبوط أو غير صالح (HIMAZZ_CLONED_TTS_URL).',
          {
            status: 503,
            code: 'MISSING_CLONED_ENDPOINT',
            provider: 'Cloned TTS Bridge',
            retryable: false,
          }
        );
      }
      if (!referenceAudioId) {
        throw new ProviderError(
          'معرف الصوت المرجعي غير مضبوط (HIMAZZ_VOICE_REF_AUDIO_ID) لمنع التحول إلى صوت مختلف.',
          {
            status: 503,
            code: 'MISSING_REFERENCE_VOICE',
            provider: 'Cloned TTS Bridge',
            retryable: false,
          }
        );
      }

      const cleanText = req.text.trim();
      if (!cleanText) {
        throw new ProviderError('النص المطلوب نطقه فارغ.', {
          status: 400,
          code: 'EMPTY_TEXT',
          provider: 'Cloned TTS Bridge',
          retryable: false,
        });
      }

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

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'audio/wav, audio/mpeg, application/json',
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      try {
        const res = await fetchFn(endpointUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            text: cleanText,
            model: modelName,
            language: req.language,
            accent: identity.accent,
            style: identity.style,
            speaking_rate: identity.speakingRate,
            voice_identity_id: identity.id,
            reference_audio_id: referenceAudioId,
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const bodyText = await res.text().catch(() => '');
          throw mapHttpProviderStatus(
            'Cloned TTS Bridge',
            res.status,
            redactSecrets(bodyText, [apiKey]),
            parseRetryAfterSec(res.headers.get('retry-after'))
          );
        }

        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (contentType.includes('application/json')) {
          const json = (await res.json()) as {
            audioBase64?: string;
            audio_base64?: string;
            mimeType?: string;
            mime_type?: string;
            sampleRate?: number;
            sample_rate?: number;
          };
          const b64 = (json.audioBase64 || json.audio_base64 || '').trim();
          if (!b64) {
            throw new ProviderError('خادم الاستنساخ الصوتي أعاد استجابة فارغة.', {
              status: 502,
              code: 'EMPTY_AUDIO',
              provider: 'Cloned TTS Bridge',
              retryable: true,
            });
          }
          const mimeType = (json.mimeType || json.mime_type || 'audio/wav').trim();
          const buf = Buffer.from(b64, 'base64');
          return {
            audioBase64: b64,
            mimeType,
            sampleRate: json.sampleRate ?? json.sample_rate ?? 24_000,
            provider: 'cloned',
            model: modelName,
            voice: referenceAudioId,
            bytes: buf.byteLength,
          };
        }

        const audioBuf = Buffer.from(await res.arrayBuffer());
        if (audioBuf.byteLength === 0) {
          throw new ProviderError('خادم الاستنساخ الصوتي أعاد بيانات صوتية فارغة.', {
            status: 502,
            code: 'EMPTY_AUDIO',
            provider: 'Cloned TTS Bridge',
            retryable: true,
          });
        }
        const mimeType = contentType.includes('mpeg')
          ? 'audio/mpeg'
          : contentType.includes('ogg')
            ? 'audio/ogg'
            : 'audio/wav';

        return {
          audioBase64: audioBuf.toString('base64'),
          mimeType,
          sampleRate: 24_000,
          provider: 'cloned',
          model: modelName,
          voice: referenceAudioId,
          bytes: audioBuf.byteLength,
        };
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        if (timedOut) {
          throw new ProviderError('انتهت مهلة الرد من خادم الاستنساخ الصوتي.', {
            status: 504,
            code: 'PROVIDER_TIMEOUT',
            provider: 'Cloned TTS Bridge',
            retryable: true,
          });
        }
        if (err instanceof Error && err.name === 'AbortError') throw err;
        throw new ProviderError(
          `تعذر الاتصال بخادم الاستنساخ الصوتي: ${redactSecrets(
            err instanceof Error ? err.message : String(err),
            [apiKey]
          )}`,
          {
            status: 502,
            code: 'PROVIDER_NETWORK_ERROR',
            provider: 'Cloned TTS Bridge',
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
