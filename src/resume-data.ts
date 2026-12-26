import { decodeSandboxDraft, sandboxDraftKey, type SandboxDraft } from './sandbox-draft.ts';
import type { Lesson, Progress } from './types';
import type { profileStorage } from './profile-storage';

type Storage = ReturnType<typeof profileStorage>;
export type Page = {
  id: string;
  title: string;
  stage: number;
  frame: number;
  practiceOpen: boolean;
};
const kinds = ['question', 'scenario'] as const;
type Selection = { index: number; attempts: number };
export type ResumeDraft = {
  v: 1;
  id: string;
  stage: number;
  frame?: number;
  editor?: { text: string; base: string };
  question?: Selection;
  scenario?: Selection;
  sandbox?: SandboxDraft;
};
export type Snapshot = { path: string; title: string; draft: ResumeDraft };

export function routeFor(id: string) {
  if (id === 'sandbox') return id;
  if (id === 'basic-lab') return 'lab/basic';
  if (!/^(lesson|workspace|incident)\/[a-z0-9-]{1,96}$/.test(id)) return null;
  return id.replace(/^workspace\//, 'lab/').replace(/^incident\//, 'incidents/');
}

// Only the in-app hash is portable. Never relay search parameters, URLs,
// unknown routes or a path belonging to a different learning activity.
export function matchesPath(path: string, id: string) {
  const route = routeFor(id);
  return (
    !!route &&
    (path === '/#' + route ||
      (path === '/#lab' && id === 'workspace/delivery') ||
      (path === '/#incidents' && id === 'incident/lag-growth'))
  );
}

export function editorKey(id: string) {
  if (id.startsWith('lesson/')) return 'kafka-note-draft:' + id.slice(7);
  if (/^workspace\/(delivery|replay|recovery)$/.test(id))
    return 'kafka-recipe-draft:' + id.slice(10);
  return null;
}

// Compare against the exact saved version without including the saved text.
export async function revision(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, '0')).join('');
}

// Educational fields are free text. Keep likely pasted credentials local.
const sensitive =
  /(?:\b(?:password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key|authorization|ea_link|ea_session|ticket|cookie|x-academy-session|sasl\.jaas\.config)|пароль|токен|секрет|ключ доступа)["']?\s*[:=]|\bBearer\s+\S+|-----BEGIN [^-\n]*PRIVATE KEY-----|\beyJ[\w-]+\.[\w-]+|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}|\b[a-f0-9]{64}\b|:\/\/[^/\s]+:[^/\s]+@/iu;
export function portable(text: unknown, limit: number): text is string {
  return (
    typeof text === 'string' &&
    text.length <= limit &&
    !sensitive.test(text.replace(/\\+["']/g, '"'))
  );
}

// Strip unrecognised fields from browser data before it can leave this device.
// Only the simulator's journal is eligible, never real broker output.
const sandboxFields = [
  'state',
  'partitions',
  'groups',
  'billing',
  'analytics',
  'position',
  'committed',
  'lastRead',
  'partition',
  'offset',
  'key',
  'value',
  'group',
  'consumers',
  'message',
  'journal',
  'seen',
  'restarted',
  'redelivered',
];
export function cleanSandbox(raw: string | null) {
  const model = decodeSandboxDraft(raw);
  if (!model || model.seen.some((x) => !/^(billing|analytics):[0-2]:\d{1,2}$/.test(x))) return;
  const safeRecord = ({ key, value }: { key: string; value: string }) =>
    portable(key + '=' + value, 565);
  if (!safeRecord(model) || !model.state.partitions.flat().every(safeRecord)) return;
  const text = JSON.stringify(model, sandboxFields);
  if (!portable(text, 100000)) return;
  return decodeSandboxDraft(text) ?? undefined;
}

export function readDraft(
  storage: Storage,
  page: Page,
  editorBase: string | undefined,
  lesson: Lesson | undefined,
  progress: Progress,
): ResumeDraft {
  const { id, stage, frame } = page;
  const draft: ResumeDraft = { v: 1, id, stage };
  if (stage === 2) draft.frame = frame;
  const key = editorKey(id);
  if (key && editorBase && (lesson || page.practiceOpen)) {
    const text = storage.readDraft(key);
    if (portable(text, lesson ? 10000 : 16000)) draft.editor = { text, base: editorBase };
  }
  if (page.practiceOpen && lesson) {
    for (const kind of kinds) {
      const name = 'kafka-answer:' + lesson.id + ':' + kind;
      const value = storage.getItem(name);
      const attempts = progress.answers[lesson.id]?.[kind]?.attempts ?? 0;
      if (attempts && storage.getItem('pending:' + name) !== String(attempts)) continue;
      if (value !== null && /^[0-9]$/.test(value) && Number(value) < lesson[kind].options.length)
        draft[kind] = { index: Number(value), attempts };
    }
  }
  if (page.practiceOpen && id === 'sandbox') {
    const model = cleanSandbox(storage.getItem(sandboxDraftKey));
    if (model) draft.sandbox = model;
  }
  return draft;
}

// Only fill empty controls unless the user explicitly chose a different version.
// Restoring must not submit an answer, create credit, execute an operation
// or move the server's learning path.
export function fillDraft(
  storage: Storage,
  draft: ResumeDraft,
  unlocked: number,
  editorBase: string | undefined,
  lesson: Lesson | undefined,
  progress: Progress,
  previous?: ResumeDraft,
) {
  const key = editorKey(draft.id);
  if (
    key &&
    editorBase &&
    (lesson || unlocked === 3) &&
    editorBase === draft.editor?.base &&
    portable(draft.editor.text, lesson ? 10000 : 16000) &&
    (storage.readDraft(key) === null || previous?.editor?.text === storage.readDraft(key))
  )
    storage.writeDraft(key, draft.editor.text);

  if (unlocked !== 3) return;
  if (lesson)
    for (const kind of kinds) {
      const selected = draft[kind];
      const name = 'kafka-answer:' + lesson.id + ':' + kind;
      const attempts = progress.answers[lesson.id]?.[kind]?.attempts ?? 0;
      if (
        selected &&
        selected.attempts === attempts &&
        Number.isInteger(selected.index) &&
        selected.index >= 0 &&
        selected.index < lesson[kind].options.length &&
        (storage.getItem(name) === null ||
          previous?.[kind]?.index === Number(storage.getItem(name)))
      ) {
        storage.setItem(name, String(selected.index));
        if (attempts) storage.setItem('pending:' + name, String(attempts));
      }
    }
  if (
    draft.id === 'sandbox' &&
    draft.sandbox &&
    (!storage.getItem(sandboxDraftKey) || previous?.sandbox)
  ) {
    const model = cleanSandbox(JSON.stringify(draft.sandbox));
    if (model) storage.setItem(sandboxDraftKey, JSON.stringify(model));
  }
}
