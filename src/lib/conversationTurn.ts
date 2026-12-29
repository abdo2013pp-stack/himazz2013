import type { Expression } from './face';
import type { ChatMessage } from './storage';

/**
 * Single strict conversation state machine for ChatGPT-style turn locking.
 * Allowed transitions:
 *   IDLE -> LISTENING -> THINKING -> SPEAKING -> IDLE
 *   (or LISTENING when mic session stays active and unmuted/unpaused after turn finishes)
 * Error / Stop / Cancellation always recover cleanly back to IDLE (or LISTENING).
 */
export type TurnState = 'IDLE' | 'LISTENING' | 'THINKING' | 'SPEAKING';

export interface ActiveTurn {
  turnId: string;
  userMessageId: string;
  assistantMessageId: string;
  prompt: string;
  startedAt: number;
  kind: 'chat' | 'speech';
}

export interface StreamingTurnSnapshot {
  turnId: string;
  messageId: string;
  text: string;
  expression: Expression;
}

export type StartTurnResult =
  | { ok: true; turn: ActiveTurn }
  | { ok: false; reason: 'busy' };

export function isTurnStateBusy(state: TurnState): boolean {
  return state === 'THINKING' || state === 'SPEAKING';
}

export class ConversationTurnController {
  private state: TurnState = 'IDLE';
  private activeTurn: ActiveTurn | null = null;
  private seq = 0;
  private idCounter = 0;
  private lastAcceptedSubmit: { text: string; at: number } = { text: '', at: 0 };

  public getState(): TurnState {
    return this.state;
  }

  public getActiveTurn(): ActiveTurn | null {
    return this.activeTurn ? { ...this.activeTurn } : null;
  }

  public isBusy(): boolean {
    return isTurnStateBusy(this.state);
  }

  public canSubmit(prompt?: string, nowMs = Date.now()): boolean {
    if (this.isBusy()) return false;
    if (typeof prompt === 'string') {
      const normalized = prompt.trim();
      if (
        normalized &&
        this.lastAcceptedSubmit.text === normalized &&
        nowMs - this.lastAcceptedSubmit.at < 900
      ) {
        return false;
      }
    }
    return true;
  }

  public canListen(): boolean {
    return !this.isBusy();
  }

  public isCurrentTurn(turnId: string | null | undefined): boolean {
    return Boolean(turnId && this.activeTurn && this.activeTurn.turnId === turnId);
  }

  public setListening(listening: boolean): TurnState {
    if (this.isBusy()) {
      return this.state;
    }
    this.state = listening ? 'LISTENING' : 'IDLE';
    return this.state;
  }

  private nextId(prefix: string): string {
    this.idCounter += 1;
    const rand = Math.random().toString(36).slice(2, 7);
    return `${prefix}-${Date.now()}-${this.idCounter}-${rand}`;
  }

  public startChatTurn(
    prompt: string,
    opts?: { isRetry?: boolean; existingUserMessageId?: string; nowMs?: number }
  ): StartTurnResult {
    const nowMs = opts?.nowMs ?? Date.now();
    if (!opts?.isRetry) {
      if (!this.canSubmit(prompt, nowMs)) {
        return { ok: false, reason: 'busy' };
      }
    } else if (this.isBusy()) {
      return { ok: false, reason: 'busy' };
    }

    this.seq += 1;
    const turnId = `turn-${this.seq}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const userMessageId = opts?.existingUserMessageId || this.nextId('u');
    const assistantMessageId = this.nextId('a');

    this.lastAcceptedSubmit = { text: prompt.trim(), at: nowMs };
    this.activeTurn = {
      turnId,
      userMessageId,
      assistantMessageId,
      prompt: prompt.trim(),
      startedAt: nowMs,
      kind: 'chat',
    };
    this.state = 'THINKING';
    return { ok: true, turn: { ...this.activeTurn } };
  }

  public startSpeechTurn(label = 'speech'): StartTurnResult {
    if (this.isBusy()) {
      return { ok: false, reason: 'busy' };
    }
    this.seq += 1;
    const turnId = `turn-${this.seq}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.activeTurn = {
      turnId,
      userMessageId: '',
      assistantMessageId: '',
      prompt: label,
      startedAt: Date.now(),
      kind: 'speech',
    };
    this.state = 'SPEAKING';
    return { ok: true, turn: { ...this.activeTurn } };
  }

  /**
   * Transitions THINKING -> SPEAKING only for the currently active turn ID.
   */
  public enterSpeaking(turnId: string): boolean {
    if (!this.isCurrentTurn(turnId)) return false;
    this.state = 'SPEAKING';
    return true;
  }

  /**
   * Completes the matching turn and restores IDLE (or LISTENING when mic remains active).
   */
  public finishTurn(turnId: string, nextState: 'IDLE' | 'LISTENING' = 'IDLE'): boolean {
    if (!this.isCurrentTurn(turnId)) return false;
    this.activeTurn = null;
    this.state = nextState;
    return true;
  }

  /**
   * Immediately cancels any active turn (Stop button / fatal error / clear chat).
   * Clears duplicate-submit guard so the user can retry immediately.
   */
  public cancelActiveTurn(nextState: 'IDLE' | 'LISTENING' = 'IDLE'): ActiveTurn | null {
    const cancelled = this.activeTurn;
    this.activeTurn = null;
    this.state = nextState;
    this.lastAcceptedSubmit = { text: '', at: 0 };
    return cancelled ? { ...cancelled } : null;
  }

  public allowImmediateRetry(): void {
    this.lastAcceptedSubmit = { text: '', at: 0 };
  }
}

/**
 * Strictly appends a new message or updates an existing message ONLY when both
 * message `id` AND `turnId` match, preventing cross-turn merging or token mixing.
 */
export function upsertTurnMessage(
  messages: ReadonlyArray<ChatMessage>,
  incoming: ChatMessage
): ChatMessage[] {
  const idx = messages.findIndex((m) => m.id === incoming.id);
  if (idx === -1) {
    return [...messages, incoming];
  }
  const existing = messages[idx];
  // Strict isolation: never overwrite a message belonging to a different turnId or role.
  if (
    existing.role !== incoming.role ||
    (existing.turnId && incoming.turnId && existing.turnId !== incoming.turnId)
  ) {
    return [...messages];
  }
  const updated = messages.slice();
  updated[idx] = {
    ...existing,
    ...incoming,
  };
  return updated;
}

/**
 * Computes whether a streaming delta is allowed to write to the target assistant bubble.
 */
export function applyScopedStreamDelta(
  current: StreamingTurnSnapshot | null,
  activeTurnId: string | null,
  incoming: { turnId: string; messageId: string; text: string; expression: Expression }
): StreamingTurnSnapshot | null {
  if (!activeTurnId || incoming.turnId !== activeTurnId) {
    return current;
  }
  if (current && (current.turnId !== incoming.turnId || current.messageId !== incoming.messageId)) {
    return current;
  }
  return {
    turnId: incoming.turnId,
    messageId: incoming.messageId,
    text: incoming.text,
    expression: incoming.expression,
  };
}
