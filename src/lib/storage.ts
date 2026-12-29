import { type Expression, normalizeExpression } from './face';

export type SupportedLanguage = 'ar-EG' | 'en-US';
export type VoiceName = 'Puck' | 'Zephyr' | 'Charon' | 'Kore' | 'Fenrir';
export type VoiceMode = 'local-first' | 'cloud-optional' | 'local-only';
export type VoiceGenderPref = 'female' | 'male' | 'auto';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  expression?: Expression;
  timestamp: number;
  turnId?: string;
  status?: 'streaming' | 'complete' | 'stopped' | 'error';
  ttsEngine?: 'local-onnx-kareem' | 'gemini-stream' | 'gemini-neural' | 'gemini-cache' | 'browser-fallback';
}

export interface StoredConversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}

export interface UserSettings {
  language: SupportedLanguage;
  voice: VoiceName;
  voiceMode: VoiceMode;
  offlineMode: boolean;
  useLocalOnnxArabic: boolean;
  voiceGenderPref: VoiceGenderPref;
  browserVoiceURI: string;
  autoSpeak: boolean;
  continuousListening: boolean;
  bargeInEnabled: boolean;
  vadSensitivity: number; // 0.1 to 1.0
  preferBrowserTts: boolean;
  /** Optional ElevenLabs Voice ID override (never an API key — keys stay strictly server-side). */
  elevenlabsVoiceId?: string;
  settingsVersion?: number;
}

export const SETTINGS_VERSION = 2;

export const DEFAULT_SETTINGS: UserSettings = {
  language: 'ar-EG',
  voice: 'Puck',
  voiceMode: 'local-first',
  offlineMode: false,
  useLocalOnnxArabic: false,
  voiceGenderPref: 'male',
  browserVoiceURI: 'auto',
  autoSpeak: true,
  continuousListening: true,
  bargeInEnabled: false,
  vadSensitivity: 0.45,
  preferBrowserTts: true,
  elevenlabsVoiceId: '',
  settingsVersion: SETTINGS_VERSION,
};

const MESSAGES_KEY = 'himazz_messages_v1';
const CONVERSATIONS_KEY = 'himazz_conversations_v1';
const ACTIVE_CONVERSATION_KEY = 'himazz_active_conversation_v1';
const SETTINGS_KEY = 'himazz_settings_v1';
const MAX_STORED_MESSAGES = 80;
const MAX_CONVERSATIONS = 20;

function sanitizeStoredMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (m): m is ChatMessage =>
        Boolean(m) &&
        typeof m.id === 'string' &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.text === 'string' &&
        typeof m.timestamp === 'number'
    )
    .slice(-MAX_STORED_MESSAGES)
    .map((m) => ({
      ...m,
      expression: m.expression ? normalizeExpression(m.expression) : undefined,
      turnId: typeof m.turnId === 'string' ? m.turnId : undefined,
      status:
        m.status === 'streaming' ||
        m.status === 'complete' ||
        m.status === 'stopped' ||
        m.status === 'error'
          ? m.status
          : undefined,
    }));
}

export function deriveConversationTitle(messages: ReadonlyArray<ChatMessage>, isArabic = true): string {
  const firstUser = messages.find((m) => m.role === 'user' && m.text.trim());
  const source = firstUser?.text.trim() || messages[0]?.text.trim() || '';
  if (!source) return isArabic ? 'محادثة جديدة' : 'New Chat';
  return source.length > 36 ? `${source.slice(0, 36)}…` : source;
}

export function createConversation(title = 'محادثة جديدة', now = Date.now()): StoredConversation {
  return {
    id: `conv-${now}-${Math.random().toString(36).slice(2, 7)}`,
    title,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

export function loadConversations(isArabic = true): {
  conversations: StoredConversation[];
  activeId: string;
} {
  try {
    const raw = window.localStorage.getItem(CONVERSATIONS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const clean: StoredConversation[] = parsed
          .filter(
            (c): c is StoredConversation =>
              Boolean(c) &&
              typeof c.id === 'string' &&
              typeof c.title === 'string' &&
              typeof c.createdAt === 'number' &&
              typeof c.updatedAt === 'number'
          )
          .slice(0, MAX_CONVERSATIONS)
          .map((c) => ({
            id: c.id,
            title: c.title,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt,
            messages: sanitizeStoredMessages(c.messages),
          }));
        if (clean.length > 0) {
          const savedActive = window.localStorage.getItem(ACTIVE_CONVERSATION_KEY);
          const activeId =
            savedActive && clean.some((c) => c.id === savedActive) ? savedActive : clean[0].id;
          return { conversations: clean, activeId };
        }
      }
    }
  } catch {
    // Fall through to legacy migration
  }

  // Seamless migration from single-thread himazz_messages_v1
  const legacy = loadMessages();
  const initial = createConversation(deriveConversationTitle(legacy, isArabic));
  initial.messages = legacy;
  if (legacy.length > 0) {
    initial.createdAt = legacy[0].timestamp;
    initial.updatedAt = legacy[legacy.length - 1].timestamp;
  }
  return { conversations: [initial], activeId: initial.id };
}

export function saveConversations(
  conversations: ReadonlyArray<StoredConversation>,
  activeId: string
): void {
  try {
    const trimmed = conversations.slice(0, MAX_CONVERSATIONS).map((c) => ({
      ...c,
      messages: c.messages.slice(-MAX_STORED_MESSAGES),
    }));
    window.localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(trimmed));
    window.localStorage.setItem(ACTIVE_CONVERSATION_KEY, activeId);
    const active = trimmed.find((c) => c.id === activeId);
    if (active) {
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(active.messages));
    }
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export function deleteConversationById(
  conversations: ReadonlyArray<StoredConversation>,
  deleteId: string,
  isArabic = true
): { conversations: StoredConversation[]; activeId: string } {
  const remaining = conversations.filter((c) => c.id !== deleteId);
  if (remaining.length === 0) {
    const fresh = createConversation(isArabic ? 'محادثة جديدة' : 'New Chat');
    return { conversations: [fresh], activeId: fresh.id };
  }
  return { conversations: remaining, activeId: remaining[0].id };
}

export function loadMessages(): ChatMessage[] {
  try {
    const raw = window.localStorage.getItem(MESSAGES_KEY);
    if (!raw) return [];
    return sanitizeStoredMessages(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveMessages(messages: ChatMessage[]): void {
  try {
    window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(messages.slice(-MAX_STORED_MESSAGES)));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export function clearStoredMessages(): void {
  try {
    window.localStorage.removeItem(MESSAGES_KEY);
  } catch {
    // Ignore
  }
}

export function loadSettings(): UserSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<UserSettings>;
    const validVoices: VoiceName[] = ['Puck', 'Zephyr', 'Charon', 'Kore', 'Fenrir'];
    const validModes: VoiceMode[] = ['local-first', 'cloud-optional', 'local-only'];
    const validGenders: VoiceGenderPref[] = ['female', 'male', 'auto'];
    const voiceMode: VoiceMode =
      parsed.voiceMode && validModes.includes(parsed.voiceMode)
        ? parsed.voiceMode
        : DEFAULT_SETTINGS.voiceMode;
    const preferBrowserTts =
      typeof parsed.preferBrowserTts === 'boolean'
        ? parsed.preferBrowserTts
        : voiceMode !== 'cloud-optional';
    const isLegacySchema =
      typeof parsed.settingsVersion !== 'number' || parsed.settingsVersion < SETTINGS_VERSION;
    const useLocalOnnxArabic = isLegacySchema
      ? false
      : typeof parsed.useLocalOnnxArabic === 'boolean'
        ? parsed.useLocalOnnxArabic
        : DEFAULT_SETTINGS.useLocalOnnxArabic;
    return {
      language: parsed.language === 'en-US' ? 'en-US' : 'ar-EG',
      voice: parsed.voice && validVoices.includes(parsed.voice) ? parsed.voice : DEFAULT_SETTINGS.voice,
      voiceMode,
      offlineMode: typeof parsed.offlineMode === 'boolean' ? parsed.offlineMode : false,
      useLocalOnnxArabic,
      voiceGenderPref:
        parsed.voiceGenderPref && validGenders.includes(parsed.voiceGenderPref)
          ? parsed.voiceGenderPref
          : DEFAULT_SETTINGS.voiceGenderPref,
      browserVoiceURI:
        typeof parsed.browserVoiceURI === 'string' && parsed.browserVoiceURI.trim()
          ? parsed.browserVoiceURI.trim()
          : 'auto',
      autoSpeak: typeof parsed.autoSpeak === 'boolean' ? parsed.autoSpeak : true,
      continuousListening: typeof parsed.continuousListening === 'boolean' ? parsed.continuousListening : true,
      bargeInEnabled: typeof parsed.bargeInEnabled === 'boolean' ? parsed.bargeInEnabled : false,
      vadSensitivity:
        typeof parsed.vadSensitivity === 'number' && parsed.vadSensitivity >= 0.1 && parsed.vadSensitivity <= 1
          ? parsed.vadSensitivity
          : 0.45,
      preferBrowserTts,
      elevenlabsVoiceId:
        typeof parsed.elevenlabsVoiceId === 'string' &&
        /^[A-Za-z0-9_-]{4,64}$/.test(parsed.elevenlabsVoiceId.trim())
          ? parsed.elevenlabsVoiceId.trim()
          : '',
      settingsVersion: SETTINGS_VERSION,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: UserSettings): void {
  try {
    window.localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ ...settings, settingsVersion: SETTINGS_VERSION })
    );
  } catch {
    // Ignore
  }
}
