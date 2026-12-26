import { decodeSandboxDraft, sandboxDraftKey } from './sandbox-draft.ts';

const answerKey = /^kafka-answer:[a-z0-9-]{1,96}:(?:question|scenario)$/u;
const noteKey = /^kafka-note-draft:[a-z0-9-]{1,96}$/u;
const recipeKey = /^kafka-recipe-draft:(?:delivery|replay|recovery)$/u;
const journalKey = 'kafka-basic-lab-journal-v1';
const copyMarker = 'kafka-local-copy-v1';
// If browser storage is unavailable, keep edits across a profile switch in
// this tab. Only unsaved/failed writes live in memory, never login credentials.
const pending = new Map<string, string | null>();

function read(key: string) {
  if (pending.has(key)) return pending.get(key) ?? null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    pending.delete(key);
    return true;
  } catch {
    pending.set(key, value);
    return false;
  }
}
function keys() {
  const all = new Set(pending.keys());
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key !== null) all.add(key);
  }
  return all;
}
function textLimit(key: string): number {
  if (noteKey.test(key)) return 10000;
  if (recipeKey.test(key)) return 16000;
  return 0;
}
function parseText(key: string, value: string | null): string | null {
  const limit = textLimit(key);
  if (!limit || value === null || value.length > limit * 6 + 2) return null;
  try {
    const text = JSON.parse(value);
    return typeof text === 'string' && text.length <= limit ? text : null;
  } catch {
    return null;
  }
}

export function parseJournal(value: string | null) {
  if (!value || value.length > 1250000) return null;
  try {
    const data = JSON.parse(value);
    if (
      Array.isArray(data.completed) &&
      data.completed.length <= 5 &&
      data.completed.every(
        (step: unknown) =>
          typeof step === 'string' &&
          ['start', 'topic', 'produce', 'consume', 'inspect'].includes(step),
      ) &&
      typeof data.output === 'string' &&
      data.output.length <= 200000 &&
      typeof data.updatedAt === 'string' &&
      !Number.isNaN(Date.parse(data.updatedAt))
    )
      return {
        completed: data.completed as string[],
        output: data.output as string,
        updatedAt: data.updatedAt as string,
      };
  } catch {
    return null;
  }
  return null;
}
function copyable(key: string, value: string): boolean {
  if (answerKey.test(key)) return /^[0-3]$/u.test(value);
  if (key === sandboxDraftKey) return !!decodeSandboxDraft(value);
  if (key === journalKey) return !!parseJournal(value);
  return parseText(key, value) !== null;
}

function createStorage(id: string | null) {
  // Keep the exact historical keys for a standalone installation.
  const prefix = id === null ? '' : `kafka-academy-v1:${id}:`;
  const storage = {
    id,
    isCurrent: (): boolean => active === storage,
    getItem: (key: string) => read(prefix + key),
    setItem: (key: string, value: string) => write(prefix + key, value),
    readDraft: (key: string) => parseText(key, read(prefix + key)),
    writeDraft: (key: string, text: string) =>
      text.length <= textLimit(key) &&
      textLimit(key) > 0 &&
      write(prefix + key, JSON.stringify(text)),
    discardDraft(key: string, expected: string) {
      // A late acknowledgement from a previous visit must not erase a newer edit.
      if (parseText(key, read(prefix + key)) === expected) write(prefix + key, null);
    },
    clearLessonDrafts() {
      const clear = (key: string) => {
        if (!key.startsWith(prefix)) return;
        const bare = key.slice(prefix.length);
        if (
          noteKey.test(bare) ||
          answerKey.test(bare) ||
          (bare.startsWith('pending:') && answerKey.test(bare.slice(8)))
        )
          write(key, null);
      };
      try {
        keys().forEach(clear);
      } catch {
        [...pending.keys()].forEach(clear);
      }
    },
  };
  return storage;
}

let active = createStorage(null);
// Components capture this object when mounted. Old asynchronous callbacks keep
// their original prefix even when a different person has since signed in.
export function profileStorage() {
  return active;
}

export function deactivateProfile() {
  // Invalidate callbacks immediately, including while the account chooser is
  // visible and the next profile is still being verified.
  active = createStorage(null);
}

export function activateProfile(id: string | null, copyLocal = false): boolean {
  if (id !== null && !/^[a-f0-9]{32}$/u.test(id)) throw new Error('Неверный профиль Академии.');
  if (id !== active.id) active = createStorage(id);
  if (id === null || !copyLocal) return true;
  try {
    const prefix = `kafka-academy-v1:${id}:`;
    // Use durable reads here. A failed copy can be retried without treating
    // the fallback in-memory copy as a successful write.
    if (localStorage.getItem(prefix + copyMarker) === '1') return true;
    for (const key of keys()) {
      if (!answerKey.test(key) && !textLimit(key) && key !== sandboxDraftKey && key !== journalKey)
        continue;
      const value = read(key);
      if (value === null || !copyable(key, value) || read(prefix + key) !== null) continue;
      localStorage.setItem(prefix + key, value);
    }
    localStorage.setItem(prefix + copyMarker, '1');
    return true;
  } catch {
    return false;
  }
}
