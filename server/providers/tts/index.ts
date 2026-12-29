import type { ProviderRuntimeConfig } from '../config.ts';
import type { TtsProviderAdapter, TtsProviderId } from '../types.ts';
import { createAzureTtsAdapter } from './azure.ts';
import { createClonedEndpointTtsAdapter } from './clonedEndpoint.ts';
import { createElevenLabsTtsAdapter } from './elevenlabs.ts';
import { buildVoiceIdentityProfile } from './voiceIdentity.ts';

export interface TtsAdapterFactoryOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Resolves independent TTS provider adapters (Azure AI Speech, ElevenLabs,
 * and optional self-hosted zero-shot cloned endpoint).
 * Existing Gemini TTS and optional OpenAI TTS fallback remain intact in server.ts.
 */
export function createExternalTtsAdapter(
  providerId: TtsProviderId,
  config: ProviderRuntimeConfig,
  opts: TtsAdapterFactoryOptions = {}
): TtsProviderAdapter | null {
  if (providerId === 'cloned') {
    const voiceIdentity = buildVoiceIdentityProfile({
      referenceAudioId: config.voiceRefAudioId,
      strictIdentity: config.strictVoiceIdentity,
    });
    return createClonedEndpointTtsAdapter({
      endpointUrl: config.clonedTtsUrl,
      apiKey: config.clonedTtsApiKey,
      modelName: config.clonedTtsModel,
      referenceAudioId: config.voiceRefAudioId,
      voiceIdentity,
      fetchFn: opts.fetchFn,
      defaultTimeoutMs: opts.timeoutMs,
    });
  }
  if (providerId === 'azure') {
    return createAzureTtsAdapter({
      apiKey: config.azureSpeechKey,
      region: config.azureSpeechRegion,
      voiceArMale: config.azureVoiceArMale,
      voiceArFemale: config.azureVoiceArFemale,
      voiceEn: config.azureVoiceEn,
      fetchFn: opts.fetchFn,
      defaultTimeoutMs: opts.timeoutMs,
    });
  }
  if (providerId === 'elevenlabs') {
    return createElevenLabsTtsAdapter({
      apiKey: config.elevenlabsApiKey,
      voiceId: config.elevenlabsVoiceId,
      modelId: config.elevenlabsModelId,
      fetchFn: opts.fetchFn,
      defaultTimeoutMs: opts.timeoutMs,
    });
  }
  return null;
}

export { AZURE_EGYPTIAN_VOICES, buildAzureSsml, createAzureTtsAdapter, escapeXml, resolveAzureVoice } from './azure.ts';
export { createClonedEndpointTtsAdapter } from './clonedEndpoint.ts';
export {
  createElevenLabsTtsAdapter,
  ELEVENLABS_VOICE_ID_RE,
  isValidElevenLabsVoiceId,
} from './elevenlabs.ts';
export { buildRegistrySummary, TTS_MODEL_REGISTRY, USER_HARDWARE_TARGET } from './registry.ts';
export {
  buildVoiceIdentityProfile,
  DEFAULT_VOICE_IDENTITY_PROFILE,
  evaluateProviderIdentity,
  isSafeEndpointUrl,
} from './voiceIdentity.ts';
