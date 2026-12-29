import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { createApiApp } from '../server.ts';
import {
  applyScopedStreamDelta,
  ConversationTurnController,
  isTurnStateBusy,
  upsertTurnMessage,
} from '../src/lib/conversationTurn.ts';
import { detectTextReaction, matchDirectCharacterCommand } from '../src/lib/character.ts';
import {
  createConversation,
  deleteConversationById,
  deriveConversationTitle,
  loadConversations,
  saveConversations,
  type ChatMessage,
} from '../src/lib/storage.ts';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    },
  };
}

describe('Strict Conversation Turn Locking & State Machine', () => {
  it('follows IDLE -> LISTENING -> THINKING -> SPEAKING -> IDLE transitions strictly', () => {
    const ctrl = new ConversationTurnController();
    assert.equal(ctrl.getState(), 'IDLE');
    assert.equal(ctrl.isBusy(), false);
    assert.equal(ctrl.canSubmit('hello'), true);
    assert.equal(ctrl.canListen(), true);

    assert.equal(ctrl.setListening(true), 'LISTENING');
    assert.equal(ctrl.getState(), 'LISTENING');
    assert.equal(ctrl.isBusy(), false);

    const start = ctrl.startChatTurn('أهلاً يا هيماز', { nowMs: 1000 });
    assert.equal(start.ok, true);
    if (!start.ok) return;
    assert.equal(ctrl.getState(), 'THINKING');
    assert.equal(ctrl.isBusy(), true);
    assert.equal(isTurnStateBusy(ctrl.getState()), true);
    assert.equal(ctrl.canListen(), false);
    assert.equal(ctrl.canSubmit('سؤال تاني'), false);

    // setListening cannot overwrite active THINKING state
    assert.equal(ctrl.setListening(true), 'THINKING');
    assert.equal(ctrl.setListening(false), 'THINKING');

    // Wrong turnId cannot transition state
    assert.equal(ctrl.enterSpeaking('turn-wrong'), false);
    assert.equal(ctrl.getState(), 'THINKING');

    assert.equal(ctrl.enterSpeaking(start.turn.turnId), true);
    assert.equal(ctrl.getState(), 'SPEAKING');
    assert.equal(ctrl.isBusy(), true);

    // Wrong turnId cannot finish active turn
    assert.equal(ctrl.finishTurn('turn-wrong', 'IDLE'), false);
    assert.equal(ctrl.getState(), 'SPEAKING');

    assert.equal(ctrl.finishTurn(start.turn.turnId, 'IDLE'), true);
    assert.equal(ctrl.getState(), 'IDLE');
    assert.equal(ctrl.isBusy(), false);
    assert.equal(ctrl.canSubmit('سؤال جديد', 2500), true);
    assert.equal(ctrl.canListen(), true);
  });

  it('prevents simultaneous and rapid duplicate submissions while busy', () => {
    const ctrl = new ConversationTurnController();
    const first = ctrl.startChatTurn('ازيك يا صاحبي', { nowMs: 1000 });
    assert.equal(first.ok, true);
    const second = ctrl.startChatTurn('سؤال تاني بسرعة', { nowMs: 1010 });
    assert.deepEqual(second, { ok: false, reason: 'busy' });
    const retryWhileBusy = ctrl.startChatTurn('ازيك يا صاحبي', { isRetry: true, nowMs: 1020 });
    assert.deepEqual(retryWhileBusy, { ok: false, reason: 'busy' });

    if (!first.ok) return;
    ctrl.finishTurn(first.turn.turnId, 'IDLE');

    // Immediate identical duplicate within 900ms is blocked
    const dup = ctrl.startChatTurn('ازيك يا صاحبي', { nowMs: 1400 });
    assert.deepEqual(dup, { ok: false, reason: 'busy' });

    // Different prompt immediately after completion succeeds with unique IDs
    const next = ctrl.startChatTurn('إيه الأخبار؟', { nowMs: 1450 });
    assert.equal(next.ok, true);
    if (!next.ok) return;
    assert.notEqual(next.turn.turnId, first.turn.turnId);
    assert.notEqual(next.turn.userMessageId, first.turn.userMessageId);
    assert.notEqual(next.turn.assistantMessageId, first.turn.assistantMessageId);
  });

  it('cancels active THINKING/SPEAKING cleanly via Stop and restores immediate retry', () => {
    const ctrl = new ConversationTurnController();
    const first = ctrl.startChatTurn('احكيلي قصة طويلة', { nowMs: 5000 });
    assert.equal(first.ok, true);
    if (!first.ok) return;

    const cancelled = ctrl.cancelActiveTurn('IDLE');
    assert.equal(cancelled?.turnId, first.turn.turnId);
    assert.equal(ctrl.getState(), 'IDLE');
    assert.equal(ctrl.isBusy(), false);
    assert.equal(ctrl.getActiveTurn(), null);

    // Same prompt can be retried immediately after Stop or error
    const retry = ctrl.startChatTurn('احكيلي قصة طويلة', { nowMs: 5050 });
    assert.equal(retry.ok, true);
    if (!retry.ok) return;

    ctrl.enterSpeaking(retry.turn.turnId);
    assert.equal(ctrl.getState(), 'SPEAKING');
    ctrl.cancelActiveTurn('LISTENING');
    assert.equal(ctrl.getState(), 'LISTENING');
    assert.equal(ctrl.isBusy(), false);
  });

  it('isolates consecutive messages and prevents mixed streaming responses', () => {
    const initial: ChatMessage[] = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'أول سؤال', timestamp: 1 },
      { id: 'a-1', turnId: 't-1', role: 'assistant', text: 'أول رد', timestamp: 2 },
    ];

    // Attempt to overwrite a-1 using a DIFFERENT turnId must be rejected
    const blockedOverwrite = upsertTurnMessage(initial, {
      id: 'a-1',
      turnId: 't-2',
      role: 'assistant',
      text: 'رد مخلوط!',
      timestamp: 3,
    });
    assert.equal(blockedOverwrite.length, 2);
    assert.equal(blockedOverwrite[1].text, 'أول رد');

    // Attempt to overwrite user message with assistant role must be rejected
    const blockedRoleSwap = upsertTurnMessage(initial, {
      id: 'u-1',
      turnId: 't-1',
      role: 'assistant',
      text: 'خطأ',
      timestamp: 4,
    });
    assert.equal(blockedRoleSwap[0].role, 'user');
    assert.equal(blockedRoleSwap[0].text, 'أول سؤال');

    // Matching id + turnId updates cleanly without duplicating
    const updated = upsertTurnMessage(initial, {
      id: 'a-1',
      turnId: 't-1',
      role: 'assistant',
      text: 'أول رد كامل',
      timestamp: 5,
      status: 'complete',
    });
    assert.equal(updated.length, 2);
    assert.equal(updated[1].text, 'أول رد كامل');

    // Appending turn 2 creates a strictly separate bubble
    const twoTurns = upsertTurnMessage(updated, {
      id: 'a-2',
      turnId: 't-2',
      role: 'assistant',
      text: 'تاني رد',
      timestamp: 6,
      status: 'complete',
    });
    assert.equal(twoTurns.length, 3);
    assert.equal(twoTurns[1].text, 'أول رد كامل');
    assert.equal(twoTurns[2].text, 'تاني رد');

    // Streaming delta scoping rejects stale or cross-turn chunks
    const snap1 = applyScopedStreamDelta(null, 't-1', {
      turnId: 't-1',
      messageId: 'a-1',
      text: 'أهلاً',
      expression: 'happy',
    });
    assert.equal(snap1?.text, 'أهلاً');

    const staleDelta = applyScopedStreamDelta(snap1, 't-1', {
      turnId: 't-old',
      messageId: 'a-old',
      text: 'تداخل قديم',
      expression: 'normal',
    });
    assert.equal(staleDelta?.text, 'أهلاً');

    const wrongBubbleDelta = applyScopedStreamDelta(snap1, 't-1', {
      turnId: 't-1',
      messageId: 'a-2',
      text: 'فقاعة غلط',
      expression: 'normal',
    });
    assert.equal(wrongBubbleDelta?.text, 'أهلاً');
  });
});

describe('Local Multi-Conversation Persistence', () => {
  it('migrates legacy himazz_messages_v1 and keeps conversations cleanly separated', () => {
    const origWindow = (globalThis as { window?: unknown }).window;
    const mockStorage = createMemoryStorage();
    (globalThis as { window?: unknown }).window = { localStorage: mockStorage };

    try {
      const legacyMsgs: ChatMessage[] = [
        { id: 'u-leg', role: 'user', text: 'إزيك النهاردة؟', timestamp: 100 },
        { id: 'a-leg', role: 'assistant', text: 'الحمد لله تمام!', timestamp: 101, expression: 'happy' },
      ];
      mockStorage.setItem('himazz_messages_v1', JSON.stringify(legacyMsgs));

      const migrated = loadConversations(true);
      assert.equal(migrated.conversations.length, 1);
      assert.equal(migrated.conversations[0].messages.length, 2);
      assert.equal(migrated.conversations[0].title, 'إزيك النهاردة؟');

      const second = createConversation('محادثة تانية', 200);
      second.messages = [
        { id: 'u-2', turnId: 't-2', role: 'user', text: 'قولي نكتة', timestamp: 201 },
      ];
      second.title = deriveConversationTitle(second.messages, true);
      saveConversations([migrated.conversations[0], second], second.id);

      const reloaded = loadConversations(true);
      assert.equal(reloaded.conversations.length, 2);
      assert.equal(reloaded.activeId, second.id);
      assert.equal(reloaded.conversations[0].messages.length, 2);
      assert.equal(reloaded.conversations[1].messages.length, 1);

      const afterDelete = deleteConversationById(reloaded.conversations, second.id, true);
      assert.equal(afterDelete.conversations.length, 1);
      assert.equal(afterDelete.activeId, migrated.conversations[0].id);

      const afterDeleteLast = deleteConversationById(afterDelete.conversations, migrated.conversations[0].id, true);
      assert.equal(afterDeleteLast.conversations.length, 1);
      assert.equal(afterDeleteLast.conversations[0].messages.length, 0);
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = origWindow;
      }
    }
  });
});

describe('Active Personality & Facial Expression Sync', () => {
  it('synchronizes direct Arabic commands and emotional cues cleanly', () => {
    assert.equal(matchDirectCharacterCommand('اضحك')?.state, 'LAUGHING');
    assert.equal(matchDirectCharacterCommand('اتخض')?.state, 'SURPRISED');
    assert.equal(matchDirectCharacterCommand('فكر')?.state, 'THINKING');
    assert.equal(detectTextReaction('ههههه حلوة أوي النكتة دي')?.state, 'LAUGHING');
    assert.equal(detectTextReaction('مش فاهم قصدك إيه')?.state, 'CONFUSED');
  });

  it('sends enriched Egyptian/Alexandrian personality instructions to the AI provider', async () => {
    let capturedInstruction = '';
    const app = createApiApp({
      clientFactory: () => ({
        ai: {
          interactions: {
            async create(params: Record<string, unknown>) {
              capturedInstruction = String(params.system_instruction ?? '');
              return {
                async *[Symbol.asyncIterator]() {
                  yield {
                    event_type: 'step.delta',
                    delta: { type: 'text', text: '[happy] أهلاً بيك يا سيدي! جاهز نكمل كلامنا.' },
                  };
                },
              };
            },
          },
        },
        audioAi: {
          interactions: {
            async create() {
              throw new Error('unused');
            },
          },
        },
      }),
    });

    let srv!: Server;
    await new Promise<void>((resolve) => {
      srv = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = srv.address() as AddressInfo;

    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'إزيك يا هيماز؟', language: 'ar-EG', history: [] }),
      });
      assert.equal(res.status, 200);
      await res.text();
      assert.ok(capturedInstruction.includes('إسكندراني'), 'includes Alexandrian Egyptian style');
      assert.ok(capturedInstruction.includes('سؤال متابعة'), 'encourages natural follow-up questions');
      assert.ok(capturedInstruction.includes('بسياق الكلام'), 'enforces context awareness');
      assert.ok(capturedInstruction.includes('مش متأكد'), 'enforces honesty when unsure');
    } finally {
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
