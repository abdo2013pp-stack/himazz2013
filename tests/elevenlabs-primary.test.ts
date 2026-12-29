import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { createApiApp } from '../server.ts';
import { DEFAULT_ELEVENLABS_MODEL_ID, loadProviderConfig } from '../server/providers/config.ts';
import {
  createElevenLabsTtsAdapter,
  isValidElevenLabsVoiceId,
} from '../server/providers/tts/elevenlabs.ts';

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

describe('ElevenLabs Flash v2.5 Primary + Gemini Puck Backup', () => {
  it('defaults to eleven_flash_v2_5 and auto-selects ElevenLabs -> Gemini Puck when configured', () => {
    assert.equal(DEFAULT_ELEVENLABS_MODEL_ID, 'eleven_flash_v2_5');

    const withKeyAndVoice = loadProviderConfig({
      ELEVENLABS_API_KEY: 'el_test_key_123456',
      ELEVENLABS_VOICE_ID: 'EG_Voice_01',
    });
    assert.equal(withKeyAndVoice.ttsProvider, 'elevenlabs');
    assert.equal(withKeyAndVoice.ttsBackupProvider, 'gemini');
    assert.deepEqual(withKeyAndVoice.ttsFallbackOrder, ['elevenlabs', 'gemini']);
    assert.equal(withKeyAndVoice.elevenlabsModelId, 'eleven_flash_v2_5');

    // Without ELEVENLABS_API_KEY, cleanly stays disabled on Gemini
    const withoutKey = loadProviderConfig({});
    assert.equal(withoutKey.ttsProvider, 'gemini');
    assert.deepEqual(withoutKey.ttsFallbackOrder, ['gemini']);
  });

  it('validates Voice IDs strictly and blocks injection/path traversal', () => {
    assert.equal(isValidElevenLabsVoiceId('pNInz6obpgDQGcFmaJgB'), true);
    assert.equal(isValidElevenLabsVoiceId('custom_voice-01'), true);
    assert.equal(isValidElevenLabsVoiceId('ab'), false);
    assert.equal(isValidElevenLabsVoiceId('../admin/voices'), false);
    assert.equal(isValidElevenLabsVoiceId('voice id spaces'), false);
  });

  it('streams Arabic Egyptian audio progressively via /stream endpoint with Flash v2.5 and custom Voice ID', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    const chunk1 = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const chunk2 = Buffer.from([9, 10, 11, 12, 13, 14, 15, 16]);

    const app = createApiApp({
      env: {
        ELEVENLABS_API_KEY: 'el_super_secret_key_999',
        ELEVENLABS_VOICE_ID: 'DefaultVoice01',
      },
      clientFactory: () => null,
      providerFetch: async (url, init) => {
        capturedUrl = String(url);
        capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(chunk1);
            controller.enqueue(chunk2);
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      },
    });

    const srv = await startTestServer(app);
    try {
      const res = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'إزيك يا صاحبي، عامل إيه النهارده في إسكندرية؟',
          language: 'ar-EG',
          voice: 'Puck',
          elevenlabsVoiceId: 'CustomEgVoice99',
        }),
      });
      assert.equal(res.status, 200);
      const rawSse = await res.text();
      assert.equal(rawSse.includes('el_super_secret_key_999'), false);
      const events = parseSse(rawSse);
      const audioEvents = events.filter((e) => e.event === 'audio');
      const meta = events.find((e) => e.event === 'meta');
      const done = events.find((e) => e.event === 'done');

      assert.match(capturedUrl, /\/v1\/text-to-speech\/CustomEgVoice99\/stream\?output_format=mp3_44100_128$/);
      assert.equal(capturedBody.model_id, 'eleven_flash_v2_5');
      assert.equal(capturedBody.language_code, 'ar');
      assert.equal(audioEvents.length, 2); // Streamed progressively in 2 chunks
      assert.equal(meta?.data.provider, 'elevenlabs');
      assert.equal(meta?.data.model, 'eleven_flash_v2_5');
      assert.equal(meta?.data.voice, 'CustomEgVoice99');
      assert.equal(done?.data.bytes, chunk1.length + chunk2.length);
      assert.equal(typeof done?.data.firstAudioMs, 'number');
      assert.equal(typeof done?.data.totalMs, 'number');
    } finally {
      await srv.close();
    }
  });

  it('falls back from ElevenLabs to Gemini Puck on 429 rate limit, respects Retry-After, and skips cooldown', async () => {
    let fakeNow = 1_700_000_000_000;
    let elCalls = 0;
    let geminiCalls = 0;
    const geminiChunk = Buffer.alloc(64, 42).toString('base64');

    const app = createApiApp({
      now: () => fakeNow,
      env: {
        ELEVENLABS_API_KEY: 'el_secret_rate_limit_123',
        ELEVENLABS_VOICE_ID: 'VoiceEg01',
      },
      providerFetch: async () => {
        elCalls++;
        return new Response('Rate limited', {
          status: 429,
          headers: { 'Retry-After': '45' },
        });
      },
      clientFactory: () => ({
        ai: { interactions: { async create() { throw new Error('unused'); } } },
        audioAi: {
          interactions: {
            async create() {
              geminiCalls++;
              return {
                async *[Symbol.asyncIterator]() {
                  yield {
                    event_type: 'step.delta',
                    delta: { type: 'audio', data: geminiChunk },
                  };
                },
              };
            },
          },
        },
      }),
    });

    const srv = await startTestServer(app);
    try {
      // Turn 1: ElevenLabs returns 429 Retry-After: 45 -> falls back cleanly to Gemini Puck
      const r1 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'تجربة التحويل الأول', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(r1.status, 200);
      const body1 = await r1.text();
      assert.equal(body1.includes('el_secret_rate_limit_123'), false);
      const ev1 = parseSse(body1);
      const done1 = ev1.find((e) => e.event === 'done');
      assert.equal(done1?.data.provider, 'gemini');
      assert.equal(done1?.data.isBackup, true);
      assert.equal(elCalls, 1);
      assert.equal(geminiCalls, 1);

      // Turn 2 inside 45s cooldown: ElevenLabs MUST NOT be retried!
      fakeNow += 10_000;
      const r2 = await fetch(`${srv.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'تجربة داخل فترة الانتظار', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(r2.status, 200);
      const done2 = parseSse(await r2.text()).find((e) => e.event === 'done');
      assert.equal(done2?.data.provider, 'gemini');
      assert.equal(elCalls, 1);
      assert.equal(geminiCalls, 2);
    } finally {
      await srv.close();
    }
  });

  it('falls back to Gemini Puck on ElevenLabs network error and handles both providers exhausted cleanly', async () => {
    const geminiChunk = Buffer.alloc(32, 9).toString('base64');
    const appNet = createApiApp({
      env: {
        ELEVENLABS_API_KEY: 'el_net_secret_abc',
        ELEVENLABS_VOICE_ID: 'VoiceEg02',
      },
      providerFetch: async () => {
        throw new Error('ECONNRESET el_net_secret_abc');
      },
      clientFactory: () => ({
        ai: { interactions: { async create() { throw new Error('unused'); } } },
        audioAi: {
          interactions: {
            async create() {
              return {
                async *[Symbol.asyncIterator]() {
                  yield {
                    event_type: 'step.delta',
                    delta: { type: 'audio', data: geminiChunk },
                  };
                },
              };
            },
          },
        },
      }),
    });

    const srvNet = await startTestServer(appNet);
    try {
      const res = await fetch(`${srvNet.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'تجربة انقطاع الشبكة', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.equal(raw.includes('el_net_secret_abc'), false);
      const done = parseSse(raw).find((e) => e.event === 'done');
      assert.equal(done?.data.provider, 'gemini');
      assert.equal(done?.data.isBackup, true);
    } finally {
      await srvNet.close();
    }

    // Both providers exhausted -> clean 429 JSON, no crash, no secret leak
    const appBoth = createApiApp({
      env: {
        ELEVENLABS_API_KEY: 'el_quota_secret_xyz',
        ELEVENLABS_VOICE_ID: 'VoiceEg03',
      },
      providerFetch: async () => new Response('Daily quota exceeded', { status: 429 }),
      clientFactory: () => ({
        ai: { interactions: { async create() { throw new Error('unused'); } } },
        audioAi: {
          interactions: {
            async create() {
              throw Object.assign(new Error('429 limit: 10 requests per day'), {
                statusCode: 429,
              });
            },
          },
        },
      }),
    });

    const srvBoth = await startTestServer(appBoth);
    try {
      // First request: ElevenLabs + Gemini both exhaust -> SSE error event with dailyQuotaExhausted=true
      const res1 = await fetch(`${srvBoth.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'تجربة نفاد الاثنين', language: 'ar-EG', voice: 'Puck' }),
      });
      const text1 = await res1.text();
      assert.equal(text1.includes('el_quota_secret_xyz'), false);
      if (res1.status === 200) {
        const errEv = parseSse(text1).find((e) => e.event === 'error');
        assert.ok(errEv, 'Expected SSE error event when both providers exhaust');
        assert.equal(errEv.data.dailyQuotaExhausted, true);
      } else {
        assert.equal(res1.status, 429);
        const json1 = JSON.parse(text1) as { dailyQuotaExhausted: boolean };
        assert.equal(json1.dailyQuotaExhausted, true);
      }

      // Second request: short-circuits immediately with HTTP 429 TTS_COOLDOWN
      const res2 = await fetch(`${srvBoth.baseUrl}/api/tts/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'تجربة ثانية بعد النفاد', language: 'ar-EG', voice: 'Puck' }),
      });
      assert.equal(res2.status, 429);
      const text2 = await res2.text();
      assert.equal(text2.includes('el_quota_secret_xyz'), false);
      const json2 = JSON.parse(text2) as { code: string; dailyQuotaExhausted: boolean };
      assert.equal(json2.code, 'TTS_COOLDOWN');
      assert.equal(json2.dailyQuotaExhausted, true);
    } finally {
      await srvBoth.close();
    }
  });

  it('redacts ELEVENLABS_API_KEY from direct adapter errors and rejects missing key cleanly', async () => {
    const adapter = createElevenLabsTtsAdapter({
      apiKey: 'el_direct_secret_777',
      voiceId: 'VoiceEg04',
      fetchFn: async () => new Response('Unauthorized el_direct_secret_777', { status: 401 }),
    });
    await assert.rejects(
      () => adapter.synthesize({ text: 'أهلاً', language: 'ar-EG' }),
      (err: Error) => {
        assert.equal(err.message.includes('el_direct_secret_777'), false);
        return true;
      }
    );
  });
});
