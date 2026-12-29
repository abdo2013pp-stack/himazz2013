export interface VoiceBenchmarkPrompt {
  id: string;
  category:
    | 'greeting'
    | 'alexandrian-colloquial'
    | 'numbers-dates'
    | 'code-switching'
    | 'question-surprise'
    | 'empathy';
  labelAr: string;
  labelEn: string;
  text: string;
  language: 'ar-EG';
  expression: 'happy' | 'curious' | 'neutral' | 'excited' | 'concerned';
}

/**
 * Fixed Egyptian Arabic voice consistency test set.
 * Used identically across candidate TTS models to evaluate speaker similarity,
 * Egyptian pronunciation, naturalness, latency, and streaming stability.
 */
export const VOICE_CONSISTENCY_TEST_SET: readonly VoiceBenchmarkPrompt[] = [
  {
    id: 'bench-greeting',
    category: 'greeting',
    labelAr: 'تحية إسكندرانية',
    labelEn: 'Alexandrian greeting',
    text: 'إزيك يا صاحبي، عامل إيه النهارده؟ طمني عليك.',
    language: 'ar-EG',
    expression: 'happy',
  },
  {
    id: 'bench-colloquial',
    category: 'alexandrian-colloquial',
    labelAr: 'عامية مصرية طبيعية',
    labelEn: 'Natural Egyptian colloquial',
    text: 'يا عم ما تقلقش، الموضوع أبسط مما تتخيل وهنخلصه سوا واحدة واحدة.',
    language: 'ar-EG',
    expression: 'neutral',
  },
  {
    id: 'bench-numbers',
    category: 'numbers-dates',
    labelAr: 'أرقام ومواعيد',
    labelEn: 'Numbers and times',
    text: 'الميعاد بتاعنا الساعة سبعة ونص بالليل، يعني باقي ساعتين وتلاتين دقيقة.',
    language: 'ar-EG',
    expression: 'neutral',
  },
  {
    id: 'bench-codeswitch',
    category: 'code-switching',
    labelAr: 'خلط عربي وإنجليزي',
    labelEn: 'AR/EN code-switching',
    text: 'لو عايز تجرب الـ streaming audio، خلي بالك إن الـ latency مهم جداً في المحادثة.',
    language: 'ar-EG',
    expression: 'curious',
  },
  {
    id: 'bench-surprise',
    category: 'question-surprise',
    labelAr: 'سؤال ودهشة',
    labelEn: 'Question & surprise',
    text: 'بجد عملت كل ده لوحدك؟ طب قولّي إزاي لحقت تخلصه بالسرعة دي!',
    language: 'ar-EG',
    expression: 'excited',
  },
  {
    id: 'bench-empathy',
    category: 'empathy',
    labelAr: 'تعاطف ودعم',
    labelEn: 'Warm empathy',
    text: 'فاهمك وحاسس إن اليوم كان تقيل عليك، خد نفسك وارتاح شوية وأنا معاك.',
    language: 'ar-EG',
    expression: 'concerned',
  },
];

export interface VoiceBenchmarkEntryResult {
  modelId: string;
  provider: string;
  status: 'ok' | 'cooldown' | 'exhausted' | 'not_configured' | 'blocked_identity' | 'error';
  latencyMs: number | null;
  bytes: number | null;
  mimeType: string | null;
  /** Acoustic speaker similarity (0..1). Always null until a real embedding comparison runs. */
  speakerSimilarity: number | null;
  identityMode: 'exact-prebuilt-match' | 'reference-cloning' | 'fixed-different-speaker' | 'unsupported';
  code: string | null;
  note: string;
}

export interface VoiceBenchmarkResponse {
  promptId: string;
  promptText: string;
  testedAt: string;
  voiceIdentityId: string;
  results: VoiceBenchmarkEntryResult[];
  honestNote: string;
}

/** Computes mean latency from valid measured runs only (never fabricates missing values). */
export function computeMeanMeasuredLatency(
  samples: ReadonlyArray<number | null | undefined>
): number | null {
  const valid = samples.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (valid.length === 0) return null;
  return Math.round(valid.reduce((sum, v) => sum + v, 0) / valid.length);
}
