import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  fetchTtsRegistry,
  runTtsBenchmark,
  type TtsRegistryEntryInfo,
  type TtsRegistryResponse,
} from '../lib/ai';
import type { VoiceBenchmarkResponse } from '../lib/voiceBenchmark';

type RegistryFilter = 'all' | 'compatible' | 'local' | 'excluded';

interface VoiceRegistryPanelProps {
  isArabic: boolean;
  open: boolean;
}

export const VoiceRegistryPanel: React.FC<VoiceRegistryPanelProps> = React.memo(
  ({ isArabic, open }) => {
    const [registry, setRegistry] = useState<TtsRegistryResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [filter, setFilter] = useState<RegistryFilter>('all');
    const [expanded, setExpanded] = useState(false);
    const [benchRunning, setBenchRunning] = useState(false);
    const [benchResult, setBenchResult] = useState<VoiceBenchmarkResponse | null>(null);
    const [benchError, setBenchError] = useState<string | null>(null);

    const loadRegistry = useCallback(async () => {
      setLoading(true);
      setError(null);
      try {
        const data = await fetchTtsRegistry();
        setRegistry(data);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : isArabic
              ? 'تعذر تحميل سجل محركات الصوت.'
              : 'Failed to load TTS registry.'
        );
      } finally {
        setLoading(false);
      }
    }, [isArabic]);

    useEffect(() => {
      if (open && !registry && !loading) {
        void loadRegistry();
      }
    }, [open, registry, loading, loadRegistry]);

    const handleRunBenchmark = useCallback(async () => {
      setBenchRunning(true);
      setBenchError(null);
      try {
        const result = await runTtsBenchmark('bench-greeting');
        setBenchResult(result);
        void loadRegistry();
      } catch (err) {
        setBenchError(
          err instanceof Error
            ? err.message
            : isArabic
              ? 'تعذر تشغيل اختبار التناسق الصوتي.'
              : 'Benchmark failed.'
        );
      } finally {
        setBenchRunning(false);
      }
    }, [isArabic, loadRegistry]);

    const filteredEntries = useMemo<TtsRegistryEntryInfo[]>(() => {
      if (!registry) return [];
      switch (filter) {
        case 'compatible':
          return registry.entries.filter(
            (e) =>
              e.commercialAllowed &&
              (e.identityMode === 'exact-prebuilt-match' || e.identityMode === 'reference-cloning') &&
              (e.arabicSupport === 'native' || e.arabicSupport === 'multilingual')
          );
        case 'local':
          return registry.entries.filter(
            (e) => e.hardwareTier === 'cpu-light-ok' || e.hardwareTier === 'cpu-marginal'
          );
        case 'excluded':
          return registry.entries.filter((e) => e.integrationStatus === 'excluded-license');
        default:
          return registry.entries;
      }
    }, [registry, filter]);

    const statusBadgeClass = (entry: TtsRegistryEntryInfo): string => {
      if (entry.integrationStatus === 'excluded-license') return 'text-rose-300';
      if (entry.configured && entry.liveStatus === 'ready') return 'text-emerald-300';
      if (entry.configured && entry.liveStatus === 'exhausted') return 'text-amber-300';
      if (entry.configured && entry.liveStatus === 'cooldown') return 'text-amber-300';
      if (entry.configured && entry.liveStatus === 'unverified') return 'text-cyan-300';
      if (entry.integrationStatus === 'self-host-bridge-ready') return 'text-sky-300';
      if (entry.integrationStatus === 'adapter-ready-unconfigured') return 'text-slate-300';
      return 'text-slate-400';
    };

    const statusLabel = (entry: TtsRegistryEntryInfo): string => {
      if (entry.integrationStatus === 'excluded-license') {
        return isArabic ? 'مستبعد (ترخيص)' : 'Excluded (license)';
      }
      if (entry.configured) {
        if (entry.liveStatus === 'ready') return isArabic ? 'نشط وجاهز' : 'Ready';
        if (entry.liveStatus === 'exhausted') return isArabic ? 'نفدت الحصة' : 'Daily quota';
        if (entry.liveStatus === 'cooldown') return isArabic ? 'انتظار مؤقت' : 'Cooldown';
        if (entry.liveStatus === 'unverified') return isArabic ? 'مُعدّ (غير مُختبر)' : 'Configured';
        return entry.liveStatus;
      }
      if (entry.integrationStatus === 'self-host-bridge-ready') {
        return isArabic ? 'جسر ذاتي جاهز' : 'Self-host ready';
      }
      if (entry.integrationStatus === 'adapter-ready-unconfigured') {
        return isArabic ? 'محوّل غير مُفعّل' : 'Unconfigured';
      }
      return isArabic ? 'تقييم فقط' : 'Evaluated only';
    };

    const hardwareLabel = (tier: TtsRegistryEntryInfo['hardwareTier']): string => {
      switch (tier) {
        case 'cloud-only':
          return isArabic ? 'سحابي' : 'Cloud';
        case 'cpu-light-ok':
          return isArabic ? 'CPU خفيف' : 'Light CPU';
        case 'cpu-marginal':
          return isArabic ? 'CPU متوسط/بطيء' : 'Marginal CPU';
        case 'gpu-required':
          return isArabic ? 'يتطلب GPU' : 'GPU required';
      }
    };

    const identityLabel = (mode: TtsRegistryEntryInfo['identityMode']): string => {
      switch (mode) {
        case 'exact-prebuilt-match':
          return isArabic ? 'نفس الصوت (Puck)' : 'Same voice (Puck)';
        case 'reference-cloning':
          return isArabic ? 'استنساخ مرجعي' : 'Ref cloning';
        case 'fixed-different-speaker':
          return isArabic ? 'متحدث مختلف' : 'Different speaker';
        case 'unsupported':
          return isArabic ? 'غير مدعوم' : 'Unsupported';
      }
    };

    return (
      <div className="mt-3 pt-3 border-t border-white/10 space-y-2.5 text-[11px]">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="font-semibold text-slate-200">
              {isArabic ? 'هوية الصوت الموحدة وسجل الموديلات' : 'Unified Voice Identity & Model Registry'}
            </p>
            <p className="text-[10px] text-slate-400">
              {registry
                ? `${registry.voiceIdentity.id} · ${registry.voiceIdentity.geminiVoice} · ${
                    registry.voiceIdentity.strictVoiceIdentity
                      ? isArabic
                        ? 'قفل الهوية مفعّل'
                        : 'Identity lock ON'
                      : isArabic
                        ? 'قفل الهوية معطّل'
                        : 'Identity lock OFF'
                  }`
                : isArabic
                  ? 'تحميل حالة الهوية...'
                  : 'Loading voice identity...'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="shrink-0 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[10px] font-medium text-slate-200 hover:bg-white/10 transition-colors"
          >
            {expanded
              ? isArabic
                ? 'إخفاء السجل'
                : 'Hide Registry'
              : isArabic
                ? 'عرض السجل'
                : 'View Registry'}
          </button>
        </div>

        {loading && !registry && (
          <p className="text-[10px] text-slate-400">
            {isArabic ? 'جاري قراءة سجل المحركات...' : 'Loading registry...'}
          </p>
        )}
        {error && <p className="text-[10px] text-rose-300">{error}</p>}

        {registry && (
          <>
            <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-white/10 bg-black/25 p-2 text-[10px]">
              <div>
                <span className="text-slate-400">{isArabic ? 'الموديل النشط: ' : 'Active model: '}</span>
                <span className="font-mono-code text-cyan-300 break-all">{registry.activeVoiceModel}</span>
              </div>
              <div>
                <span className="text-slate-400">{isArabic ? 'تم فحصه: ' : 'Evaluated: '}</span>
                <span className="text-slate-100 font-semibold">{registry.summary.evaluatedCount}</span>
              </div>
              <div>
                <span className="text-slate-400">{isArabic ? 'متوافق هوية/تجاري: ' : 'Compatible: '}</span>
                <span className="text-emerald-300 font-semibold">
                  {registry.summary.identityCompatibleCandidateCount}
                </span>
              </div>
              <div>
                <span className="text-slate-400">{isArabic ? 'مُختبر حياً: ' : 'Live tested: '}</span>
                <span className="text-sky-300 font-semibold">{registry.summary.liveTestedCount}</span>
              </div>
              <div>
                <span className="text-slate-400">{isArabic ? 'مناسب CPU (i5/8GB): ' : 'Local CPU: '}</span>
                <span className="text-slate-200 font-semibold">
                  {registry.summary.localHardwareLightCount + registry.summary.localHardwareMarginalCount}
                </span>
              </div>
              <div>
                <span className="text-slate-400">{isArabic ? 'مستبعد (ترخيص): ' : 'Excluded: '}</span>
                <span className="text-rose-300 font-semibold">{registry.summary.excludedLicenseCount}</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={handleRunBenchmark}
                disabled={benchRunning}
                className="rounded-lg border border-cyan-400/30 bg-cyan-500/10 px-2.5 py-1 text-[10px] font-medium text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50 transition-colors"
              >
                {benchRunning
                  ? isArabic
                    ? 'جاري القياس...'
                    : 'Running...'
                  : isArabic
                    ? 'اختبار تناسق الصوت'
                    : 'Run Voice Check'}
              </button>
              <button
                type="button"
                onClick={() => void loadRegistry()}
                disabled={loading}
                className="rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[10px] font-medium text-slate-300 hover:bg-white/10 disabled:opacity-50 transition-colors"
              >
                {isArabic ? 'تحديث' : 'Refresh'}
              </button>
            </div>

            {benchError && <p className="text-[10px] text-rose-300">{benchError}</p>}

            {benchResult && (
              <div className="space-y-1 rounded-xl border border-cyan-400/20 bg-cyan-950/20 p-2 text-[10px]">
                <p className="font-semibold text-cyan-200">
                  {isArabic ? 'نتيجة الفحص الفعلي (بدون أرقام وهمية):' : 'Measured check results:'}
                </p>
                {benchResult.results.map((r) => (
                  <div
                    key={`${r.provider}-${r.modelId}`}
                    className="flex items-start justify-between gap-2 border-t border-white/5 pt-1"
                  >
                    <div className="min-w-0">
                      <span className="font-mono-code text-slate-200">{r.modelId}</span>
                      <p className="text-[9px] text-slate-400 leading-snug">{r.note}</p>
                    </div>
                    <span
                      className={`shrink-0 font-mono-code ${
                        r.status === 'ok'
                          ? 'text-emerald-300'
                          : r.status === 'blocked_identity'
                            ? 'text-rose-300'
                            : 'text-amber-300'
                      }`}
                    >
                      {r.status === 'ok' && r.latencyMs !== null ? `${r.latencyMs}ms` : r.status}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {expanded && (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-1">
                  {(
                    [
                      ['all', isArabic ? 'الكل' : 'All'],
                      ['compatible', isArabic ? 'متوافق' : 'Compatible'],
                      ['local', isArabic ? 'محلي i5/8GB' : 'Local CPU'],
                      ['excluded', isArabic ? 'مستبعد' : 'Excluded'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setFilter(key)}
                      className={`rounded-md px-2 py-0.5 text-[10px] border transition-colors ${
                        filter === key
                          ? 'border-cyan-400/50 bg-cyan-500/20 text-cyan-100'
                          : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="max-h-60 overflow-y-auto space-y-1.5 pe-1">
                  {filteredEntries.map((entry) => (
                    <div
                      key={entry.id}
                      className="rounded-lg border border-white/10 bg-black/25 p-2 space-y-0.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="font-medium text-slate-100 text-[10px] leading-snug">
                          {entry.displayName}
                        </span>
                        <span className={`shrink-0 text-[9px] font-medium ${statusBadgeClass(entry)}`}>
                          {statusLabel(entry)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[9px] text-slate-400">
                        <span>{identityLabel(entry.identityMode)}</span>
                        <span>·</span>
                        <span>{hardwareLabel(entry.hardwareTier)}</span>
                        <span>·</span>
                        <span>{entry.egyptianDialectSupport}</span>
                        {entry.lastFirstAudioMs !== null && (
                          <>
                            <span>·</span>
                            <span className="font-mono-code text-emerald-300">
                              {entry.lastFirstAudioMs}ms
                            </span>
                          </>
                        )}
                      </div>
                      <p className="text-[9px] text-slate-400 leading-snug">
                        {isArabic ? entry.notesAr : entry.notesEn}
                      </p>
                      <p className="text-[9px] text-slate-500 font-mono-code truncate">
                        {entry.license}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    );
  }
);
