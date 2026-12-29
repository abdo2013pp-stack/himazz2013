export type VoiceIdentityMode =
  | 'exact-prebuilt-match'
  | 'reference-cloning'
  | 'fixed-different-speaker'
  | 'unsupported';

export type IdentityEligibilityTier =
  | 'exact-match'
  | 'reference-cloned'
  | 'explicit-override'
  | 'blocked';

export interface VoiceIdentityProfile {
  /** Stable speaker profile identifier shared across compatible TTS models. */
  id: string;
  labelAr: string;
  labelEn: string;
  language: 'ar-EG';
  accent: 'alexandrian-egyptian';
  gender: 'male';
  ageProfile: 'young-adult';
  style: string;
  pitchHint: 'neutral-warm';
  speakingRate: number;
  /** Authorized named voice for Gemini TTS (shared across flash-lite and flash). */
  geminiVoice: 'Puck';
  /** True only when an authorized reference audio sample or cloned voice ID is actually configured. */
  referenceAudioConfigured: boolean;
  referenceAudioId: string | null;
  referenceAudioNoteAr: string;
  referenceAudioNoteEn: string;
  /** Minimum verified speaker similarity (0..1) required before claiming cross-model parity. */
  minSimilarityThreshold: number;
  /** When true, automatic fallback refuses unrelated default voices. */
  strictIdentityDefault: boolean;
}

export interface VoiceIdentityEvaluation {
  eligible: boolean;
  tier: IdentityEligibilityTier;
  identityMode: VoiceIdentityMode;
  verifiedSimilarity: number | null;
  reasonAr: string;
  reasonEn: string;
}

export const DEFAULT_VOICE_IDENTITY_PROFILE: VoiceIdentityProfile = {
  id: 'himazz-eg-young-male-v1',
  labelAr: 'هيماز — شاب إسكندراني دافئ (هوية موحدة)',
  labelEn: 'HIMAZZ — Warm Young Alexandrian Male (Unified Identity)',
  language: 'ar-EG',
  accent: 'alexandrian-egyptian',
  gender: 'male',
  ageProfile: 'young-adult',
  style:
    'Young Egyptian male from Alexandria, warm calm conversational tone, natural colloquial phrasing, clear articulation, steady medium pace, never robotic.',
  pitchHint: 'neutral-warm',
  speakingRate: 1.0,
  geminiVoice: 'Puck',
  referenceAudioConfigured: false,
  referenceAudioId: null,
  referenceAudioNoteAr:
    'لا يوجد ملف صوت مرجعي مُرفق حالياً. يتم توحيد الهوية حالياً عبر نفس الصوت المصرّح به (Puck) بين موديلات Gemini المتوافقة فقط.',
  referenceAudioNoteEn:
    'No reference audio sample is attached yet. Identity is currently locked to the exact same authorized voice (Puck) across compatible Gemini TTS models only.',
  minSimilarityThreshold: 0.78,
  strictIdentityDefault: true,
};

export function buildVoiceIdentityProfile(opts: {
  referenceAudioId?: string;
  strictIdentity?: boolean;
  geminiVoice?: string;
} = {}): VoiceIdentityProfile {
  const refId = (opts.referenceAudioId || '').trim() || null;
  return {
    ...DEFAULT_VOICE_IDENTITY_PROFILE,
    geminiVoice: 'Puck',
    referenceAudioConfigured: Boolean(refId),
    referenceAudioId: refId,
    referenceAudioNoteAr: refId
      ? `تم ربط معرف الصوت المرجعي المصرّح به (${refId}) للاستنساخ الصفري في المزودات المتوافقة. يلزم قياس التشابه الصوتي الفعلي قبل اعتبار الجودتين متطابقتين.`
      : DEFAULT_VOICE_IDENTITY_PROFILE.referenceAudioNoteAr,
    referenceAudioNoteEn: refId
      ? `Authorized reference voice ID (${refId}) is configured for zero-shot cloning on compatible providers. Acoustic similarity must still be measured before claiming parity.`
      : DEFAULT_VOICE_IDENTITY_PROFILE.referenceAudioNoteEn,
    strictIdentityDefault: opts.strictIdentity ?? true,
  };
}

/**
 * Validates that an optional self-hosted cloned TTS endpoint URL uses http/https,
 * has no embedded credentials, and rejects dangerous non-HTTP schemes.
 */
export function isSafeEndpointUrl(rawUrl: string): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (!parsed.hostname) return false;
    return true;
  } catch {
    return false;
  }
}

export interface ProviderIdentityCheckInput {
  provider: 'gemini' | 'cloned' | 'elevenlabs' | 'azure' | 'openai';
  isSingleExplicitPrimary: boolean;
  strictVoiceIdentity: boolean;
  referenceAudioConfigured: boolean;
  elevenlabsVoiceIdConfigured: boolean;
  /** Optional measured similarity score (0..1) if acoustic comparison was actually run. */
  measuredSimilarity?: number | null;
  minSimilarityThreshold?: number;
}

/**
 * Determines whether a configured runtime TTS provider is allowed to speak
 * under HIMAZZ's single-speaker identity policy.
 *
 * Rules:
 * - Gemini (flash-lite ↔ flash using the exact same voice 'Puck'): always eligible ('exact-match').
 * - Cloned reference-audio endpoint (VoiceTut-TTS / SILMA-TTS / Habibi-TTS EGY / Qwen3-TTS / etc.):
 *   eligible when referenceAudioConfigured is true (and meets threshold if measured).
 * - ElevenLabs with an explicitly configured cloned/selected voice ID: eligible as 'reference-cloned'
 *   ONLY when the user explicitly supplied ELEVENLABS_VOICE_ID (never falls back to a random default).
 * - Azure Standard (ShakirNeural/SalmaNeural) and OpenAI (ash/onyx/etc.): fixed different speakers.
 *   Blocked from automatic fallback when strictVoiceIdentity is true; allowed only if
 *   strictVoiceIdentity is explicitly disabled or admin explicitly set it as the sole primary provider.
 */
export function evaluateProviderIdentity(
  input: ProviderIdentityCheckInput
): VoiceIdentityEvaluation {
  const threshold = input.minSimilarityThreshold ?? DEFAULT_VOICE_IDENTITY_PROFILE.minSimilarityThreshold;
  const sim = typeof input.measuredSimilarity === 'number' ? input.measuredSimilarity : null;

  if (input.provider === 'gemini') {
    return {
      eligible: true,
      tier: 'exact-match',
      identityMode: 'exact-prebuilt-match',
      verifiedSimilarity: sim,
      reasonAr: 'يستخدم نفس الصوت المصرّح به (Puck) وإعدادات النبرة الإسكندرانية بين موديلات Gemini.',
      reasonEn: 'Uses the exact same authorized voice (Puck) and Alexandrian style prompt across Gemini TTS models.',
    };
  }

  if (input.provider === 'cloned') {
    if (!input.referenceAudioConfigured) {
      return {
        eligible: false,
        tier: 'blocked',
        identityMode: 'reference-cloning',
        verifiedSimilarity: sim,
        reasonAr: 'خادم الاستنساخ الصوتي غير مربوط بصوت مرجعي (HIMAZZ_VOICE_REF_AUDIO_ID).',
        reasonEn: 'Cloned TTS endpoint has no configured reference voice ID (HIMAZZ_VOICE_REF_AUDIO_ID).',
      };
    }
    if (sim !== null && sim < threshold) {
      return {
        eligible: false,
        tier: 'blocked',
        identityMode: 'reference-cloning',
        verifiedSimilarity: sim,
        reasonAr: `نسبة تشابه الهوية الصوتية (${Math.round(sim * 100)}%) أقل من الحد المطلوب (${Math.round(threshold * 100)}%).`,
        reasonEn: `Measured speaker similarity (${Math.round(sim * 100)}%) is below threshold (${Math.round(threshold * 100)}%).`,
      };
    }
    return {
      eligible: true,
      tier: 'reference-cloned',
      identityMode: 'reference-cloning',
      verifiedSimilarity: sim,
      reasonAr:
        sim !== null
          ? `صوت مستنسخ من نفس المرجع بتشابه مقاس ${Math.round(sim * 100)}%.`
          : 'صوت مستنسخ من نفس المرجع المصرّح به (التشابه الصوتي الفعلي لم يُقس بعد).',
      reasonEn:
        sim !== null
          ? `Zero-shot cloned from the authorized reference (${Math.round(sim * 100)}% measured similarity).`
          : 'Zero-shot cloned from the authorized reference (acoustic similarity not yet measured).',
    };
  }

  if (input.provider === 'elevenlabs') {
    if (input.elevenlabsVoiceIdConfigured) {
      if (sim !== null && sim < threshold) {
        return {
          eligible: false,
          tier: 'blocked',
          identityMode: 'reference-cloning',
          verifiedSimilarity: sim,
          reasonAr: `صوت ElevenLabs المقاس (${Math.round(sim * 100)}%) أقل من حد توحيد الهوية.`,
          reasonEn: `Measured ElevenLabs voice similarity (${Math.round(sim * 100)}%) is below threshold.`,
        };
      }
      return {
        eligible: true,
        tier: 'reference-cloned',
        identityMode: 'reference-cloning',
        verifiedSimilarity: sim,
        reasonAr: 'يستخدم معرف صوت مخصص ومصرّح به (ELEVENLABS_VOICE_ID) — يتطلب التحقق السمعي ومراجعة خطة الاستخدام التجاري.',
        reasonEn: 'Uses an explicitly authorized custom ELEVENLABS_VOICE_ID — verify similarity by ear and plan commercial rights.',
      };
    }
    return {
      eligible: false,
      tier: 'blocked',
      identityMode: 'reference-cloning',
      verifiedSimilarity: sim,
      reasonAr: 'لم يُحدد معرف صوت مخصص لـ ElevenLabs.',
      reasonEn: 'No custom ELEVENLABS_VOICE_ID is configured.',
    };
  }

  // Azure Standard & OpenAI TTS have fixed unrelated default speakers
  if (!input.strictVoiceIdentity) {
    return {
      eligible: true,
      tier: 'explicit-override',
      identityMode: 'fixed-different-speaker',
      verifiedSimilarity: sim,
      reasonAr: 'وضع قفل الهوية الصارم مُعطّل يدوياً (TTS_STRICT_VOICE_IDENTITY=false) — مسموح بصوت مختلف مؤقتاً.',
      reasonEn: 'Strict identity lock is explicitly disabled (TTS_STRICT_VOICE_IDENTITY=false) — different speaker allowed temporarily.',
    };
  }

  if (input.isSingleExplicitPrimary) {
    return {
      eligible: true,
      tier: 'explicit-override',
      identityMode: 'fixed-different-speaker',
      verifiedSimilarity: sim,
      reasonAr: 'تم اختيار هذا المزود يدوياً كمزود أساسي وحيد (صوت مختلف عن الهوية الافتراضية).',
      reasonEn: 'Explicitly selected as the sole primary provider (different speaker from default identity).',
    };
  }

  return {
    eligible: false,
    tier: 'blocked',
    identityMode: 'fixed-different-speaker',
    verifiedSimilarity: sim,
    reasonAr: 'تم الحجب تلقائياً: هذا المزود يستخدم صوتاً افتراضياً مختلفاً ولا يدعم استنساخ هوية هيماز.',
    reasonEn: 'Blocked from automatic fallback: uses a fixed different speaker and does not preserve HIMAZZ voice identity.',
  };
}
