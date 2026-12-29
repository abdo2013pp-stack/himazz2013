import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { createApiApp } from '../server.ts';
import { loadProviderConfig } from '../server/providers/config.ts';
import {
  buildRegistrySummary,
  buildVoiceIdentityProfile,
  createClonedEndpointTtsAdapter,
  evaluateProviderIdentity,
  isSafeEndpointUrl,
  TTS_MODEL_REGISTRY,
} from '../server/providers/tts/index.ts';
import { computeMeanMeasuredLatency, VOICE_CONSISTENCY_TEST_SET } from '../src/lib/voiceBenchmark.ts';

async function startTestServer(app: ReturnType<typeof createApiApp>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral port');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Unified Voice Identity & Model Registry', () => {
  it('defaults strictVoiceIdentity to true in config and voice identity profile', () => {
    const cfg = loadProviderConfig({});
    assert.equal(cfg.strictVoiceIdentity, true);
    const profile = buildVoiceIdentityProfile();
    assert.equal(profile.id, 'himazz-eg-young-male-v1');
    assert.equal(profile.geminiVoice, 'Puck');
    assert.equal(profile.strictIdentityDefault, true);
    assert.equal(profile.referenceAudioConfigured, false);
  });

  it('excludes CPML / CC-BY-NC-4.0 / non-commercial checkpoints honestly in the registry', () => {
    const mustExclude = [
      'nile-xtts',
      'egtts-v01',
      'lahgtna-omnivoice-egyptian',
      'coqui-xtts-v2',
      'f5-tts-official',
      'habibi-tts-sau-uae',
      'meta-mms-ara',
      'fish-speech',
      'indextts-2.5',
      'cosyvoice',
    ];
    for (const id of mustExclude) {
      const entry = TTS_MODEL_REGISTRY.find((e) => e.id === id);
      assert.ok(entry, `Expected registry entry ${id}`);
      assert.equal(entry.commercialAllowed, false, `${id} must be marked commercialAllowed=false`);
      assert.equal(entry.integrationStatus, 'excluded-license', `${id} must be excluded-license`);
    }

    const summary = buildRegistrySummary({ configuredRuntimeProviders: new Set(['gemini']) });
    assert.equal(summary.discoveredCount, TTS_MODEL_REGISTRY.length);
    assert.equal(summary.evaluatedCount, TTS_MODEL_REGISTRY.length);
    assert.equal(summary.liveTestedCount, 2); // Only the 2 live Gemini TTS models
    assert.equal(summary.configuredNowCount, 2);
    assert.ok(summary.excludedLicenseCount >= 10);
    // Hardware target explicitly references user's PC
    assert.match(summary.hardwareTarget, /i5-4570/);
    assert.match(summary.hardwareTarget, /8 GB RAM/);
  });

  it('never fabricates latency or similarity measurements on untested registry entries', () => {
    for (const entry of TTS_MODEL_REGISTRY) {
      if (!entry.tested) {
        assert.equal(entry.averageLatencyMs, null, `${entry.id} untested must have null latency`);
        assert.equal(entry.measuredSimilarity, null, `${entry.id} untested must have null similarity`);
      }
    }
    assert.equal(computeMeanMeasuredLatency([null, undefined]), null);
    assert.equal(computeMeanMeasuredLatency([400, 600, null]), 500);
    assert.equal(VOICE_CONSISTENCY_TEST_SET.length, 6);
  });

  it('enforces strict identity gating: allows exact-match & reference-cloned, blocks unrelated speakers', () => {
    const geminiOk = evaluateProviderIdentity({
      provider: 'gemini',
      isSingleExplicitPrimary: false,
      strictVoiceIdentity: true,
      referenceAudioConfigured: false,
      elevenlabsVoiceIdConfigured: false,
    });
    assert.equal(geminiOk.eligible, true);
    assert.equal(geminiOk.tier, 'exact-match');

    const clonedNoRef = evaluateProviderIdentity({
      provider: 'cloned',
      isSingleExplicitPrimary: false,
      strictVoiceIdentity: true,
      referenceAudioConfigured: false,
      elevenlabsVoiceIdConfigured: false,
    });
    assert.equal(clonedNoRef.eligible, false);
    assert.equal(clonedNoRef.tier, 'blocked');

    const clonedOk = evaluateProviderIdentity({
      provider: 'cloned',
      isSingleExplicitPrimary: false,
      strictVoiceIdentity: true,
      referenceAudioConfigured: true,
      elevenlabsVoiceIdConfigured: false,
    });
    assert.equal(clonedOk.eligible, true);
    assert.equal(clonedOk.tier, 'reference-cloned');

    const clonedLowSim = evaluateProviderIdentity({
      provider: 'cloned',
      isSingleExplicitPrimary: false,
      strictVoiceIdentity: true,
      referenceAudioConfigured: true,
      elevenlabsVoiceIdConfigured: false,
      measuredSimilarity: 0.52,
    });
    assert.equal(clonedLowSim.eligible, false);
    assert.equal(clonedLowSim.tier, 'blocked');

    const azureFallbackBlocked = evaluateProviderIdentity({
      provider: 'azure',
      isSingleExplicitPrimary: false,
      strictVoiceIdentity: true,
      referenceAudioConfigured: false,
      elevenlabsVoiceIdConfigured: false,
    });
    assert.equal(azureFallbackBlocked.eligible, false);
    assert.equal(azureFallbackBlocked.tier, 'blocked');

    const openaiFallbackBlocked = evaluateProviderIdentity({
      provider: 'openai',
      isSingleExplicitPrimary: false,
      strictVoiceIdentity: true,
      referenceAudioConfigured: false,
      elevenlabsVoiceIdConfigured: false,
    });
    assert.equal(openaiFallbackBlocked.eligible, false);
    assert.equal(openaiFallbackBlocked.tier, 'blocked');
  });

  it('validates cloned endpoint URLs safely and sends reference identity without leaking API key', async () => {
    assert.equal(isSafeEndpointUrl('https://voice.example.com/tts'), true);
    assert.equal(isSafeEndpointUrl('http://127.0.0.1:8088/v1/tts'), true);
    assert.equal(isSafeEndpointUrl('file:///etc/passwd'), false);
    assert.equal(isSafeEndpointUrl('javascript:alert(1)'), false);
    assert.equal(isSafeEndpointUrl('https://user:pass@example.com/tts'), false);

    let capturedAuth = '';
    let capturedBody: Record<string, unknown> = {};
    const adapter = createClonedEndpointTtsAdapter({
      endpointUrl: 'https://cloned.example.com/synthesize',
      apiKey: 'sk-cloned-secret-99999',
      modelName: 'voicetut-tts-gguf',
      referenceAudioId: 'himazz_ref_v1',
      fetchFn: async (_url, init) => {
        const hdrs = init?.headers as Record<string, string>;
        capturedAuth = hdrs.Authorization || '';
        capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        return new Response(Buffer.alloc(32, 7), {
          status: 200,
          headers: { 'Content-Type': 'audio/wav' },
        });
      },
    });
    assert.equal(adapter.isConfigured(), true);
    const out = await adapter.synthesize({
      text: 'إزيك يا صاحبي',
      language: 'ar-EG',
    });
    assert.equal(out.provider, 'cloned');
    assert.equal(out.model, 'voicetut-tts-gguf');
    assert.equal(out.voice, 'himazz_ref_v1');
    assert.equal(capturedAuth, 'Bearer sk-cloned-secret-99999');
    assert.equal(capturedBody.reference_audio_id, 'himazz_ref_v1');
    assert.equal(capturedBody.voice_identity_id, 'himazz-eg-young-male-v1');
  });

  it('blocks automatic fallback to unrelated default speakers in /api/tts/stream under default strict identity', async () => {
    let azureCalled = false;
    let openaiCalled = false;
    const app = createApiApp({
      env: {
        // TTS_STRICT_VOICE_IDENTITY intentionally omitted -> defaults to true
        TTS_FALLBACK_ORDER: 'azure,openai',
        AZURE_SPEECH_KEY: 'az_test_secret_12345',
        AZURE_SPEECH_REGION: 'eastus',
        OPENAI_API_KEY: 'sk-openai-test-12345',
      },
      clientFactory: () => null,
      providerFetch: async (url) => {
        const u = String(url);
        if (u.includes('microsoft.com')) azureCalled = true;
        if (u.includes('openai.com')) openaiCalled = true;
        return new Response(Buffer.alloc(32, 1), { status: 200 });
      },
    });

    const srv = await startTestServer(app);
    try {
      const res = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'تجربة قفل الهوية', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(res.status, 409);
      const data = (await res.json()) as { code: string; attempts: Array<{ code: string }> };
      assert.equal(data.code, 'VOICE_IDENTITY_LOCKED');
      assert.equal(azureCalled, false);
      assert.equal(openaiCalled, false);
      assert.ok(data.attempts.every((a) => a.code === 'VOICE_IDENTITY_LOCKED'));
    } finally {
      await srv.close();
    }
  });

  it('exposes GET /api/tts/registry and POST /api/tts/benchmark with honest status and zero leaked secrets', async () => {
    const app = createApiApp({
      env: {
        TTS_FALLBACK_ORDER: 'cloned,azure',
        HIMAZZ_CLONED_TTS_URL: 'https://cloned.example.com/tts',
        HIMAZZ_CLONED_TTS_API_KEY: 'sk-super-secret-value-12345',
        HIMAZZ_CLONED_TTS_MODEL: 'voicetut-tts-gguf',
        HIMAZZ_VOICE_REF_AUDIO_ID: 'himazz_ref_v1',
        AZURE_SPEECH_KEY: 'az_secret_should_never_leak',
        AZURE_SPEECH_REGION: 'eastus',
      },
      clientFactory: () => null,
      providerFetch: async () =>
        new Response(Buffer.alloc(48, 5), {
          status: 200,
          headers: { 'Content-Type': 'audio/wav' },
        }),
    });

    const srv = await startTestServer(app);
    try {
      const regRes = await fetch(`${srv.baseUrl}/api/tts/registry`);
      assert.equal(regRes.status, 200);
      const regText = await regRes.text();
      assert.equal(regText.includes('sk-super-secret-value-12345'), false);
      assert.equal(regText.includes('az_secret_should_never_leak'), false);
      const reg = JSON.parse(regText) as {
        voiceIdentity: { id: string; strictVoiceIdentity: boolean; referenceAudioConfigured: boolean };
        summary: { evaluatedCount: number; configuredNowCount: number };
        entries: Array<{ id: string; configured: boolean }>;
      };
      assert.equal(reg.voiceIdentity.id, 'himazz-eg-young-male-v1');
      assert.equal(reg.voiceIdentity.strictVoiceIdentity, true);
      assert.equal(reg.voiceIdentity.referenceAudioConfigured, true);
      assert.equal(reg.summary.evaluatedCount, TTS_MODEL_REGISTRY.length);
      assert.ok(reg.entries.find((e) => e.id === 'voicetut-tts-gguf')?.configured);

      const benchRes = await fetch(`${srv.baseUrl}/api/tts/benchmark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ promptId: 'bench-greeting' }),
      });
      assert.equal(benchRes.status, 200);
      const bench = (await benchRes.json()) as {
        results: Array<{ provider: string; status: string; latencyMs: number | null; speakerSimilarity: number | null }>;
      };
      const cloned = bench.results.find((r) => r.provider === 'cloned');
      const azure = bench.results.find((r) => r.provider === 'azure');
      assert.equal(cloned?.status, 'ok');
      assert.equal(typeof cloned?.latencyMs, 'number');
      assert.equal(cloned?.speakerSimilarity, null); // Never fabricated
      assert.equal(azure?.status, 'blocked_identity');
    } finally {
      await srv.close();
    }
  });
});
