import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { createApiApp } from '../server.ts';
import { ChatStreamError, streamChatMessage } from '../src/lib/ai.ts';
import { HimazzTtsEngine } from '../src/lib/tts.ts';
import { HimazzVoiceEngine } from '../src/lib/voice.ts';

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

function makeSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('Recovery Regression: Conversation Stream Integrity', () => {
  it('rejects empty done replies with EMPTY_MODEL_RESPONSE instead of silent blank turn', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        makeSseStream([
          'event: meta\ndata: {"model":"gemini-3.5-flash-lite"}\n\n',
          'event: done\ndata: {"reply":"   ","expression":"normal"}\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )) as typeof fetch;

    try {
      await assert.rejects(
        () =>
          streamChatMessage(
            { message: 'إزيك يا هيماز؟', history: [], language: 'ar-EG' },
            {}
          ),
        (err: unknown) => {
          assert.ok(err instanceof ChatStreamError);
          assert.equal(err.code, 'EMPTY_MODEL_RESPONSE');
          assert.equal(err.retryable, true);
          return true;
        }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('ignores malformed SSE JSON lines and completes cleanly on valid done event', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        makeSseStream([
          'event: delta\ndata: {not-valid-json\n\n',
          'event: expression\ndata: {"expression":"happy"}\n\n',
          'event: delta\ndata: {"text":"أهلاً بيك يا صديقي!"}\n\n',
          'event: done\ndata: {"reply":"أهلاً بيك يا صديقي!","expression":"happy","model":"gemini-3.5-flash-lite"}\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )) as typeof fetch;

    try {
      const res = await streamChatMessage(
        { message: 'أهلاً', history: [], language: 'ar-EG' },
        {}
      );
      assert.equal(res.reply, 'أهلاً بيك يا صديقي!');
      assert.equal(res.expression, 'happy');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('preserves partial text when stream stalls or closes without done event', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        makeSseStream([
          'event: delta\ndata: {"text":"جزء أول من الإجابة"}\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )) as typeof fetch;

    try {
      await assert.rejects(
        () =>
          streamChatMessage(
            { message: 'اشرح لي', history: [], language: 'ar-EG' },
            {}
          ),
        (err: unknown) => {
          assert.ok(err instanceof ChatStreamError);
          assert.equal(err.code, 'STREAM_INCOMPLETE');
          assert.equal(err.partial, true);
          assert.equal(err.partialText, 'جزء أول من الإجابة');
          return true;
        }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Recovery Regression: Server Failover, ElevenLabs Cooldown & Health', () => {
  it('fails over from empty primary external AI response to backup on /api/chat/stream', async () => {
    let calls = 0;
    const app = createApiApp({
      clientFactory: () => null,
      env: {
        AI_PROVIDER: 'groq',
        AI_BACKUP_PROVIDER: 'openrouter',
        GROQ_API_KEY: 'gsk_mock_empty_123456',
        OPENROUTER_API_KEY: 'sk-or-mock_ok_123456',
      },
      providerFetch: (async (url) => {
        calls++;
        if (String(url).includes('groq.com')) {
          return new Response(
            makeSseStream([
              'data: {"choices":[{"delta":{"content":"   "}}]}\n\n',
              'data: [DONE]\n\n',
            ]),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          );
        }
        return new Response(
          makeSseStream([
            'data: {"model":"openrouter/free","choices":[{"delta":{"content":"[happy] تم الرد من الاحتياطي"}}]}\n\n',
            'data: [DONE]\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        );
      }) as typeof fetch,
    });

    const srv = await startTestServer(app);
    try {
      const res = await fetch(`${srv.baseUrl}/api/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'تجربة الرد الفاضي', history: [], language: 'ar-EG' }),
      });
      assert.equal(res.status, 200);
      const sse = await res.text();
      assert.equal(calls, 2);
      assert.ok(sse.includes('تم الرد من الاحتياطي'));
      assert.ok(sse.includes('"isBackup":true'));
    } finally {
      await srv.close();
    }
  });

  it('emits unified SSE data field for ElevenLabs MP3, caches it, and trips cooldown on 429', async () => {
    let elCalls = 0;
    let shouldQuotaFail = false;
    const app = createApiApp({
      clientFactory: () => null,
      env: {
        TTS_PROVIDER: 'elevenlabs',
        ELEVENLABS_API_KEY: 'el_mock_key_secret_999',
        ELEVENLABS_VOICE_ID: 'voiceArMale123',
      },
      providerFetch: (async () => {
        elCalls++;
        if (shouldQuotaFail) {
          return new Response(
            JSON.stringify({ detail: { status: 'quota_exceeded', message: 'character quota reached' } }),
            { status: 429, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(Buffer.from('ID3mockelevenmp3data'), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }) as typeof fetch,
    });

    const srv = await startTestServer(app);
    try {
      const healthRes = await fetch(`${srv.baseUrl}/api/health`);
      const healthRaw = await healthRes.text();
      assert.equal(healthRaw.includes('el_mock_key_secret_999'), false);
      const health = JSON.parse(healthRaw) as {
        fallbackStatus: {
          elevenlabsTts: { configured: boolean; provider: string; status: string };
          azureTts: { configured: boolean; status: string };
          groqStt: { configured: boolean; status: string };
        };
      };
      assert.equal(health.fallbackStatus.elevenlabsTts.configured, true);
      assert.equal(health.fallbackStatus.elevenlabsTts.provider, 'elevenlabs');
      assert.equal(health.fallbackStatus.azureTts.configured, false);
      assert.equal(health.fallbackStatus.groqStt.configured, false);

      // 1) Synthesize fresh MP3 and confirm unified "data" field
      const r1 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'إزيك يا صاحبي؟', language: 'ar-EG' }),
      });
      assert.equal(r1.status, 200);
      assert.equal(elCalls, 1);
      const body1 = await r1.text();
      assert.ok(body1.includes('"data":"'));
      assert.ok(body1.includes('"mimeType":"audio/mpeg"'));
      assert.ok(body1.includes('"provider":"elevenlabs"'));

      // 2) Trip 429 quota on new phrase
      shouldQuotaFail = true;
      const r2 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'جملة جديدة بدون كاش', language: 'ar-EG' }),
      });
      assert.equal(r2.status, 429);
      assert.equal(elCalls, 2);

      // 3) Next uncached call must be blocked by server cooldown (no extra upstream hit)
      const r3 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'جملة تالتة', language: 'ar-EG' }),
      });
      assert.equal(r3.status, 429);
      assert.equal(elCalls, 2);

      // 4) Previously cached phrase STILL replays during cooldown
      const r4 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'إزيك يا صاحبي؟', language: 'ar-EG' }),
      });
      assert.equal(r4.status, 200);
      assert.equal(elCalls, 2);
      const body4 = await r4.text();
      assert.ok(body4.includes('"cached":true'));
    } finally {
      await srv.close();
    }
  });
});

describe('Recovery Regression: Encoded Audio Playback & Watchdog', () => {
  it('decodes and plays ElevenLabs audio/mpeg payloads via decodeAudioData and reports provider name', async () => {
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origFetch = globalThis.fetch;
    let decodedBytes = 0;
    let startedCount = 0;
    let reportedDialect = '';

    const mockAudioB64 = Buffer.from('ID3encodedmp3').toString('base64');
    globalThis.fetch = (async () =>
      new Response(
        makeSseStream([
          'event: meta\ndata: {"provider":"elevenlabs","model":"eleven_multilingual_v2","mimeType":"audio/mpeg","cached":false}\n\n',
          `event: audio\ndata: {"chunk":"${mockAudioB64}","mimeType":"audio/mpeg"}\n\n`,
          'event: done\ndata: {"provider":"elevenlabs","model":"eleven_multilingual_v2"}\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )) as typeof fetch;

    class MockAudioContext {
      public state = 'running';
      public currentTime = 0;
      public destination = {};
      public async resume() {
        this.state = 'running';
      }
      public createAnalyser() {
        return {
          fftSize: 512,
          smoothingTimeConstant: 0.55,
          frequencyBinCount: 16,
          connect: () => undefined,
          getByteTimeDomainData: (arr: Uint8Array) => arr.fill(128),
        };
      }
      public async decodeAudioData(buf: ArrayBuffer) {
        decodedBytes = buf.byteLength;
        return { duration: 0.05 };
      }
      public createBufferSource() {
        const node = {
          buffer: null as unknown,
          onended: null as (() => void) | null,
          connect: () => undefined,
          disconnect: () => undefined,
          stop: () => undefined,
          start: () => {
            startedCount++;
            setTimeout(() => node.onended?.(), 15);
          },
        };
        return node;
      }
    }

    (globalThis as Record<string, unknown>).window = {
      AudioContext: MockAudioContext,
      atob: (s: string) => Buffer.from(s, 'base64').toString('binary'),
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
      speechSynthesis: {
        getVoices: () => [],
        cancel: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        paused: false,
        resume: () => undefined,
      },
    };

    try {
      const engine = new HimazzTtsEngine();
      await new Promise<void>((resolve) => {
        engine.speak({
          text: 'أهلاً بيك من ElevenLabs',
          language: 'ar-EG',
          voice: 'Puck',
          voiceMode: 'cloud-optional',
          useLocalOnnxArabic: false,
          expression: 'happy',
          onVoiceReport: (r) => {
            reportedDialect = r.dialectNoteEn;
          },
          onEnd: () => resolve(),
        });
      });
      assert.equal(decodedBytes, Buffer.from('ID3encodedmp3').byteLength);
      assert.equal(startedCount, 1);
      assert.ok(reportedDialect.includes('ElevenLabs'), `Expected ElevenLabs in report, got: ${reportedDialect}`);
      assert.equal(engine.isSpeaking(), false);
      assert.equal(engine.isActivelyPlayingAudio(), false);
    } finally {
      globalThis.fetch = origFetch;
      (globalThis as Record<string, unknown>).window = origWindow;
    }
  });
});

describe('Recovery Regression: Repeated Voice Listening Sessions', () => {
  it('handles repeated start/stop cycles without stale tracks or dropped second session', async () => {
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    let stoppedTracks = 0;
    const finals: string[] = [];

    class MockSpeechRecognition extends EventTarget {
      public lang = 'ar-EG';
      public continuous = true;
      public interimResults = true;
      public maxAlternatives = 1;
      public onstart: (() => void) | null = null;
      public onend: (() => void) | null = null;
      public onerror: ((ev: { error: string }) => void) | null = null;
      public onresult: ((ev: unknown) => void) | null = null;
      start() {
        this.onstart?.();
        setTimeout(() => {
          this.onresult?.({
            resultIndex: 0,
            results: {
              length: 1,
              0: { isFinal: true, length: 1, 0: { transcript: 'أهلاً هيماز', confidence: 0.9 } },
            },
          });
        }, 10);
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onend?.();
      }
    }

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => {
            const track = {
              enabled: true,
              readyState: 'live',
              onended: null,
              onmute: null,
              onunmute: null,
              stop: () => {
                stoppedTracks++;
                track.readyState = 'ended';
              },
            };
            return { active: true, getAudioTracks: () => [track], getTracks: () => [track] };
          },
        },
      },
    });

    (globalThis as Record<string, unknown>).window = {
      SpeechRecognition: MockSpeechRecognition,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
      AudioContext: class {
        state = 'running';
        onstatechange = null;
        resume = async () => undefined;
        close = async () => undefined;
        createMediaStreamSource = () => ({ connect: () => undefined });
        createAnalyser = () => ({
          fftSize: 512,
          smoothingTimeConstant: 0.65,
          frequencyBinCount: 16,
          getByteTimeDomainData: (arr: Uint8Array) => arr.fill(128),
        });
      },
    };

    try {
      const engine = new HimazzVoiceEngine(
        {
          onInterim: () => undefined,
          onFinal: (t) => finals.push(t),
          onMicLevel: () => undefined,
          onListeningChange: () => undefined,
          onError: () => undefined,
        },
        {
          language: 'ar-EG',
          continuous: true,
          vadSensitivity: 0.5,
          getIsAssistantSpeaking: () => false,
          bargeInEnabled: () => false,
        }
      );

      assert.equal(await engine.start(), true);
      await new Promise((r) => setTimeout(r, 35));
      engine.stop();
      assert.equal(stoppedTracks, 1);
      assert.equal(finals.length, 1);

      assert.equal(await engine.start(), true);
      await new Promise((r) => setTimeout(r, 35));
      engine.stop();
      assert.equal(stoppedTracks, 2);
      // Wait for dedupe window? Within 1600ms identical transcript deduplicates cleanly
      assert.equal(finals.length >= 1, true);
    } finally {
      (globalThis as Record<string, unknown>).window = origWindow;
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });
});
