import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { createApiApp } from '../server.ts';
import { loadProviderConfig } from '../server/providers/config.ts';
import { parseRetryAfterSec } from '../server/providers/types.ts';
import {
  detectTextReaction,
  matchDirectCharacterCommand,
  resolveCharacterState,
} from '../src/lib/character.ts';
import { HimazzTtsEngine } from '../src/lib/tts.ts';

async function startTestServer(app: ReturnType<typeof createApiApp>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function parseSse(body: string): Array<{ event: string; data: Record<string, unknown> }> {
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const block of body.split(/\n\n+/)) {
    const lines = block.trim().split('\n');
    let event = 'message';
    let dataLine = '';
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
    }
    if (dataLine) {
      events.push({ event, data: JSON.parse(dataLine) as Record<string, unknown> });
    }
  }
  return events;
}

describe('Natural Voice Failover: Configurable Ordered TTS Chain', () => {
  it('parses TTS_FALLBACK_ORDER cleanly and deduplicates invalid or repeated entries', () => {
    const cfg = loadProviderConfig({
      TTS_FALLBACK_ORDER: 'azure, invalid, elevenlabs, azure, gemini',
      AZURE_SPEECH_KEY: 'az_test_key',
      AZURE_SPEECH_REGION: 'eastus',
    });
    assert.deepEqual(cfg.ttsFallbackOrder, ['azure', 'elevenlabs', 'gemini']);
    assert.equal(cfg.ttsFallbackOrderExplicit, true);
    assert.equal(cfg.ttsProvider, 'azure');
    assert.equal(cfg.ttsBackupProvider, 'elevenlabs');
  });

  it('parses Retry-After headers in seconds and HTTP-date format', () => {
    assert.equal(parseRetryAfterSec('45'), 45);
    assert.equal(parseRetryAfterSec('0'), null);
    assert.equal(parseRetryAfterSec('invalid'), null);
    const futureDate = new Date(1_700_000_060_000).toUTCString();
    assert.equal(parseRetryAfterSec(futureDate, 1_700_000_000_000), 60);
  });

  it('falls back from primary DAILY_QUOTA to next configured provider and never retries exhausted primary', async () => {
    const calls: string[] = [];
    const fakeWav = Buffer.alloc(64, 1);
    const app = createApiApp({
      env: {
        TTS_FALLBACK_ORDER: 'elevenlabs,azure,openai',
        TTS_STRICT_VOICE_IDENTITY: 'false',
        ELEVENLABS_API_KEY: 'el_test_secret_12345',
        ELEVENLABS_VOICE_ID: 'voice1234',
        AZURE_SPEECH_KEY: 'az_test_secret_12345',
        AZURE_SPEECH_REGION: 'eastus',
        // openai intentionally NOT configured -> must never be called
      },
      clientFactory: () => null,
      providerFetch: async (url) => {
        const u = String(url);
        if (u.includes('elevenlabs.io')) {
          calls.push('elevenlabs');
          return new Response('Daily character quota exceeded', { status: 429 });
        }
        if (u.includes('tts.speech.microsoft.com')) {
          calls.push('azure');
          return new Response(fakeWav, { status: 200, headers: { 'Content-Type': 'audio/wav' } });
        }
        calls.push(`unexpected:${u}`);
        return new Response('unexpected', { status: 500 });
      },
    });

    const srv = await startTestServer(app);
    try {
      // Request 1: ElevenLabs hits daily quota -> falls back to Azure
      const r1 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'أهلاً بيك', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(r1.status, 200);
      const ev1 = parseSse(await r1.text());
      const done1 = ev1.find((e) => e.event === 'done');
      assert.ok(done1);
      assert.equal(done1.data.provider, 'azure');
      assert.equal(done1.data.isBackup, true);
      assert.deepEqual(calls, ['elevenlabs', 'azure']);

      // Request 2 (different text so cache misses): ElevenLabs MUST be skipped immediately!
      const r2 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'رسالة جديدة تماماً', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(r2.status, 200);
      const ev2 = parseSse(await r2.text());
      const done2 = ev2.find((e) => e.event === 'done');
      assert.ok(done2);
      assert.equal(done2.data.provider, 'azure');
      assert.deepEqual(calls, ['elevenlabs', 'azure', 'azure']);

      // Health endpoint reports fallbackChain accurately
      const h = await (await fetch(`${srv.baseUrl}/api/health`)).json() as {
        fallbackStatus?: { ttsFallbackChain?: Array<{ provider: string; status: string; configured: boolean }> };
      };
      const chain = h.fallbackStatus?.ttsFallbackChain ?? [];
      assert.equal(chain.length, 3);
      assert.equal(chain[0].provider, 'elevenlabs');
      assert.equal(chain[0].status, 'exhausted');
      assert.equal(chain[1].provider, 'azure');
      assert.equal(chain[1].status, 'ready');
      assert.equal(chain[2].provider, 'openai');
      assert.equal(chain[2].configured, false);
    } finally {
      await srv.close();
    }
  });

  it('respects Retry-After cooldown on RATE_LIMITED and automatically recovers once cooldown expires', async () => {
    let fakeNow = 1_700_000_000_000;
    const calls: string[] = [];
    let elShouldRateLimit = true;
    const fakeMp3 = Buffer.alloc(64, 2);
    const fakeWav = Buffer.alloc(64, 3);

    const app = createApiApp({
      now: () => fakeNow,
      env: {
        TTS_FALLBACK_ORDER: 'elevenlabs,azure',
        TTS_STRICT_VOICE_IDENTITY: 'false',
        ELEVENLABS_API_KEY: 'el_test_secret_12345',
        ELEVENLABS_VOICE_ID: 'voice1234',
        AZURE_SPEECH_KEY: 'az_test_secret_12345',
        AZURE_SPEECH_REGION: 'eastus',
      },
      clientFactory: () => null,
      providerFetch: async (url) => {
        const u = String(url);
        if (u.includes('elevenlabs.io')) {
          calls.push('elevenlabs');
          if (elShouldRateLimit) {
            return new Response('Too many requests', {
              status: 429,
              headers: { 'Retry-After': '30' },
            });
          }
          return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
        }
        calls.push('azure');
        return new Response(fakeWav, { status: 200, headers: { 'Content-Type': 'audio/wav' } });
      },
    });

    const srv = await startTestServer(app);
    try {
      // 1) Primary returns 429 Retry-After: 30 -> cools down & falls back to azure
      const r1 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'أول جملة', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(r1.status, 200);
      assert.equal(parseSse(await r1.text()).find((e) => e.event === 'done')?.data.provider, 'azure');
      assert.deepEqual(calls, ['elevenlabs', 'azure']);

      // 2) Inside cooldown window (+10s) -> skips elevenlabs completely
      fakeNow += 10_000;
      const r2 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'تاني جملة', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(r2.status, 200);
      assert.equal(parseSse(await r2.text()).find((e) => e.event === 'done')?.data.provider, 'azure');
      assert.deepEqual(calls, ['elevenlabs', 'azure', 'azure']);

      // 3) After cooldown expires (+31s) -> automatically retries & recovers to elevenlabs!
      fakeNow += 25_000;
      elShouldRateLimit = false;
      const r3 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'تالت جملة', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(r3.status, 200);
      assert.equal(parseSse(await r3.text()).find((e) => e.event === 'done')?.data.provider, 'elevenlabs');
      assert.deepEqual(calls, ['elevenlabs', 'azure', 'azure', 'elevenlabs']);
    } finally {
      await srv.close();
    }
  });

  it('returns clean 429 TTS_COOLDOWN when all configured providers are unavailable', async () => {
    const app = createApiApp({
      env: {
        TTS_FALLBACK_ORDER: 'elevenlabs,azure',
        TTS_STRICT_VOICE_IDENTITY: 'false',
        ELEVENLABS_API_KEY: 'el_test_secret_12345',
        ELEVENLABS_VOICE_ID: 'voice1234',
        AZURE_SPEECH_KEY: 'az_test_secret_12345',
        AZURE_SPEECH_REGION: 'eastus',
      },
      clientFactory: () => null,
      providerFetch: async () => new Response('Daily quota reached', { status: 429 }),
    });

    const srv = await startTestServer(app);
    try {
      // First call exhausts both external providers cleanly with HTTP 429 JSON
      const r1 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'تجربة الكل واقع', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(r1.status, 429);
      const err1 = (await r1.json()) as { dailyQuotaExhausted: boolean };
      assert.equal(err1.dailyQuotaExhausted, true);

      // Subsequent call short-circuits with HTTP 429 immediately without upstream calls
      const r2 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'تجربة ثانية', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(r2.status, 429);
      const j2 = (await r2.json()) as { code: string; dailyQuotaExhausted: boolean; fallbackChain: unknown[] };
      assert.equal(j2.code, 'TTS_COOLDOWN');
      assert.equal(j2.dailyQuotaExhausted, true);
      assert.equal(j2.fallbackChain.length, 2);
    } finally {
      await srv.close();
    }
  });
});

describe('Natural Voice Failover: Playback Fallback & Interruption', () => {
  it('resets speaking state and audio level immediately when stop() interrupts playback', () => {
    const engine = new HimazzTtsEngine();
    const levels: number[] = [];
    // Simulate active playback state
    (engine as unknown as { speaking: boolean; currentOnLevel: (l: number) => void }).speaking = true;
    (engine as unknown as { speaking: boolean; currentOnLevel: (l: number) => void }).currentOnLevel = (
      l
    ) => levels.push(l);

    engine.stop();
    assert.equal(engine.isSpeaking(), false);
    assert.equal(engine.isActivelyPlayingAudio(), false);
    assert.equal(levels[levels.length - 1], 0);
  });

  it('falls back to matching-language browser voice when decodeAudioData fails on corrupt cloud audio', async () => {
    const engine = new HimazzTtsEngine();
    const origFetch = globalThis.fetch;
    const origWindow = (globalThis as { window?: unknown }).window;

    let spokenVoiceLang = '';
    const fakeSpeechSynthesis = {
      paused: false,
      getVoices: () => [
        { voiceURI: 'en-us', name: 'English US', lang: 'en-US', localService: true },
        { voiceURI: 'ar-eg', name: 'Egyptian Arabic', lang: 'ar-EG', localService: true },
      ],
      resume: () => undefined,
      cancel: () => undefined,
      speak: (u: { lang: string; onstart?: () => void; onend?: () => void }) => {
        spokenVoiceLang = u.lang;
        u.onstart?.();
        u.onend?.();
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    class FakeAudioContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      createGain() {
        return { connect: () => undefined, gain: { value: 1 } };
      }
      createAnalyser() {
        return { fftSize: 256, frequencyBinCount: 128, connect: () => undefined };
      }
      async resume() {
        this.state = 'running';
      }
      async decodeAudioData() {
        throw new Error('CORRUPT_MP3');
      }
    }

    (globalThis as { window?: unknown }).window = {
      AudioContext: FakeAudioContext,
      speechSynthesis: fakeSpeechSynthesis,
      SpeechSynthesisUtterance: class {
        lang = '';
        voice: unknown = null;
        rate = 1;
        pitch = 1;
        onstart?: () => void;
        onend?: () => void;
        onerror?: () => void;
        onboundary?: () => void;
        constructor(public text: string) {}
      },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      requestAnimationFrame: () => 1,
    };
    (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = (
      (globalThis as { window?: { SpeechSynthesisUtterance?: unknown } }).window?.SpeechSynthesisUtterance
    );

    const corruptMp3Base64 = Buffer.from('not-a-real-mp3').toString('base64');
    globalThis.fetch = (async () =>
      new Response(
        `event: meta\ndata: {"provider":"elevenlabs","model":"eleven_multilingual_v2","mimeType":"audio/mpeg"}\n\n` +
          `event: audio\ndata: {"data":"${corruptMp3Base64}","mimeType":"audio/mpeg"}\n\n` +
          `event: done\ndata: {"provider":"elevenlabs","model":"eleven_multilingual_v2","bytes":14}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )) as typeof fetch;

    try {
      const notices: string[] = [];
      let ended = false;
      engine.enqueueSentence({
        text: 'أهلاً يا صديقي',
        language: 'ar-EG',
        voice: 'Puck',
        voiceMode: 'cloud-optional',
        useLocalOnnxArabic: false,
        expression: 'happy',
        onFallbackNotice: (n) => notices.push(n),
        onEnd: () => {
          ended = true;
        },
      });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(spokenVoiceLang, 'ar-EG');
      assert.equal(ended, true);
      assert.ok(notices.length >= 1);
      assert.equal(engine.isSpeaking(), false);
    } finally {
      globalThis.fetch = origFetch;
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = origWindow;
      }
      delete (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
    }
  });
});

describe('Living Interactive Face: Arabic Commands, Reactions & State Transitions', () => {
  it('recognizes all required direct Arabic commands', () => {
    assert.equal(matchDirectCharacterCommand('اضحك')?.state, 'LAUGHING');
    assert.equal(matchDirectCharacterCommand('انبسط')?.state, 'HAPPY');
    assert.equal(matchDirectCharacterCommand('اتخض')?.state, 'SURPRISED');
    assert.equal(matchDirectCharacterCommand('استغرب')?.state, 'CONFUSED');
    assert.equal(matchDirectCharacterCommand('فكر')?.state, 'THINKING');
    assert.equal(matchDirectCharacterCommand('اسمعني')?.state, 'LISTENING');
  });

  it('triggers appropriate reactions from natural Arabic and English conversation text', () => {
    assert.equal(detectTextReaction('يا سلام تحفة أوي')?.state, 'HAPPY');
    assert.equal(detectTextReaction('اتخضيت بجد إيه ده')?.state, 'SURPRISED');
    assert.equal(detectTextReaction('أنا استغربت من كلامك')?.state, 'CONFUSED');
    assert.equal(detectTextReaction('قولي نكتة 😂')?.state, 'LAUGHING');
    assert.equal(detectTextReaction('I am so thrilled and excited!')?.state, 'HAPPY');
  });

  it('resolves THINKING reaction and returns cleanly from SPEAKING to LISTENING or IDLE', () => {
    assert.equal(
      resolveCharacterState({
        isListening: false,
        isSpeaking: false,
        isThinking: false,
        isError: false,
        reactionState: 'THINKING',
        isWakingUp: false,
        inactivityState: 'IDLE',
      }),
      'THINKING'
    );
    assert.equal(
      resolveCharacterState({
        isListening: false,
        isSpeaking: true,
        isThinking: false,
        isError: false,
        reactionState: null,
        isWakingUp: false,
        inactivityState: 'IDLE',
      }),
      'SPEAKING'
    );
    assert.equal(
      resolveCharacterState({
        isListening: false,
        isSpeaking: false,
        isThinking: false,
        isError: false,
        reactionState: null,
        isWakingUp: false,
        inactivityState: 'IDLE',
      }),
      'IDLE'
    );
    // Reaction can display visibly when UI suppresses passive listening during active reaction
    assert.equal(
      resolveCharacterState({
        isListening: false,
        isSpeaking: false,
        isThinking: false,
        isError: false,
        reactionState: 'LAUGHING',
        isWakingUp: false,
        inactivityState: 'IDLE',
      }),
      'LAUGHING'
    );
  });
});
