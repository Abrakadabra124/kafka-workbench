import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react';
import { api, pendingWrites, refreshProgress } from './api';
import { profileStorage } from './profile-storage';
import {
  editorKey,
  fillDraft,
  matchesPath,
  readDraft,
  revision,
  routeFor,
  type Page,
  type Snapshot,
} from './resume-data';
import type { Lesson, Module, Progress } from './types';
import type { WorkspaceData } from './workspace-types';

type Options = {
  course: 'kafka';
  accountId: string;
  read: () => Snapshot | null;
  canRestore: (state?: Snapshot) => boolean;
  restore: (state: Snapshot, force?: boolean) => Promise<boolean>;
};
declare global {
  interface Window {
    AcademyResume?: {
      connect: (options: Options) => () => void;
      changed?: () => void;
    };
  }
}

type Session = {
  page?: Page;
  editor?: { id: string; base: string };
  example?: { id: string; frame: number };
  progress: Progress;
  changed?: () => void;
};

export const ResumeContext = createContext<Session | null>(null);

export function useResumePage(
  id: string,
  title: string,
  stage: number,
  practiceOpen: boolean,
  frame: number,
) {
  const session = useContext(ResumeContext);
  useLayoutEffect(() => {
    if (!session) return;
    const page = { id, title, stage, frame, practiceOpen };
    session.page = page;
    session.example = undefined;
    session.changed?.();
    return () => {
      if (session.page === page) session.page = undefined;
    };
  }, [session, id, title, stage, practiceOpen, frame]);
}

export function useResumeEditor(id: string, saved: string | undefined, draft: string | null) {
  const session = useContext(ResumeContext);
  // A draft keeps its original base even if a background refresh changes
  // the saved text while the learner is still typing.
  const [entry, setEntry] = useState({ id, text: saved });
  const base = draft !== null && entry.id === id && entry.text !== undefined ? entry.text : saved;
  useEffect(() => {
    setEntry({ id, text: base });
  }, [id, base]);
  useEffect(() => {
    if (!session || base === undefined || !editorKey(id)) return;
    let active = true;
    void revision(base)
      .then((value) => {
        if (!active) return;
        session.editor = { id, base: value };
        session.changed?.();
      })
      .catch(() => {
        /* An unavailable digest must not disable the editor. */
      });
    return () => {
      active = false;
      if (session.editor?.id === id) session.editor = undefined;
    };
  }, [session, id, base]);
  useEffect(() => {
    session?.changed?.();
  }, [session, draft]);
}

const atHome = () =>
  (location.pathname === '/' || location.pathname === '/index.html') &&
  !location.search &&
  (!location.hash || location.hash === '#overview');

export function useAcademyResume(
  accountId: string | undefined,
  modules: Module[],
  progress: Progress,
  setProgress: (data: Progress) => void,
  setRoute: (route: string) => void,
) {
  const [session] = useState<Session>(() => ({ progress }));
  const [version, setVersion] = useState(0);
  useLayoutEffect(() => {
    session.progress = progress;
  }, [session, progress]);

  useEffect(() => {
    const client = window.AcademyResume;
    const storage = profileStorage();
    if (!client || !accountId || storage.id !== accountId) return;
    const lessons = new Map(
      modules.flatMap((m) => m.lessons.map((l) => ['lesson/' + l.id, l] as const)),
    );
    let active = true;
    const current = () => active && storage.isCurrent();
    let request = 0;
    let rendered: ((cancel?: boolean) => void) | undefined;
    // An explicit link to a different activity wins. A reload of the same
    // activity can still recover an unfinished editor in an empty browser.
    const canRestore = (state?: Snapshot) =>
      current() &&
      !pendingWrites() &&
      (atHome() || state?.path === location.pathname + location.search + location.hash);
    function read(): Snapshot | null {
      const page = session.page;
      if (!current() || !page || !['/', '/index.html'].includes(location.pathname)) return null;
      const path = '/' + location.hash;
      if (!matchesPath(path, page.id)) return null;
      const lesson = lessons.get(page.id);
      const base = session.editor?.id === page.id ? session.editor.base : undefined;
      return {
        path,
        title: lesson?.title ?? page.title,
        draft: readDraft(storage, page, base, lesson, session.progress),
      };
    }
    async function restore(state: Snapshot, force = false) {
      // The client passes force only on explicit continuation. Never redirect
      // a deep link during the ordinary automatic check.
      if (
        !current() ||
        pendingWrites() ||
        (!force && !canRestore(state)) ||
        !state ||
        typeof state.path !== 'string'
      )
        return false;
      const draft = state.draft;
      if (draft?.v !== 1 || typeof draft.id !== 'string' || !matchesPath(state.path, draft.id))
        return false;
      const route = routeFor(draft.id);
      const lesson: Lesson | undefined = lessons.get(draft.id);
      if (!route || (draft.id.startsWith('lesson/') && !lesson)) return false;
      const attempt = ++request;
      const start = location.href;
      const valid = () =>
        current() && request === attempt && start === location.href && !pendingWrites();
      // Use the existing authenticated Kafka endpoints. The snapshot cannot
      // grant access to an activity, set its stage or change its completion.
      const { progress: saved } = await api<{ progress: { stage: number; unlocked: number } }>(
        'learning/' + encodeURIComponent(draft.id),
      );
      if (!valid()) return false;
      let latest = session.progress;
      let base: string | undefined;
      if (lesson) {
        const fresh = await refreshProgress<Progress>();
        if (!fresh || !valid()) return false;
        latest = fresh;
        if (draft.editor) base = await revision(fresh.notes[lesson.id] ?? '');
      } else if (saved.unlocked === 3 && draft.editor && editorKey(draft.id)) {
        const data = await api<WorkspaceData>('workspace');
        if (!valid()) return false;
        base = await revision(data.states[draft.id.slice(10)].draft);
      }
      if (!valid()) return false;
      // Explicitly choosing the other version backs up the current activity in
      // the shared client. Other local drafts are never candidates for replacement.
      const previous = force && session.page?.id === draft.id ? read()?.draft : undefined;
      fillDraft(storage, draft, saved.unlocked, base, lesson, latest, previous);
      if (
        saved.stage === 2 &&
        draft.stage === 2 &&
        typeof draft.frame === 'number' &&
        Number.isInteger(draft.frame)
      )
        session.example = { id: draft.id, frame: draft.frame };
      // The client records read() immediately after restore resolves. Wait
      // for the authenticated page and its editor to mount, otherwise an
      // unchanged second device would write a spurious new revision.
      const oldPage = session.page;
      const key = editorKey(draft.id);
      const waitEditor = key && storage.readDraft(key) !== null;
      rendered?.(true);
      return new Promise<boolean>((resolve) => {
        const timer = window.setTimeout(() => rendered?.(true), 8000);
        rendered = (cancel = false) => {
          if (
            !cancel &&
            (session.page === oldPage ||
              session.page?.id !== draft.id ||
              (waitEditor && session.editor?.id !== draft.id))
          )
            return;
          window.clearTimeout(timer);
          rendered = undefined;
          const localText = key && storage.readDraft(key);
          const conflict =
            !force &&
            base &&
            base === draft.editor?.base &&
            localText !== null &&
            localText !== draft.editor.text;
          resolve(!cancel && current() && !conflict);
        };
        if (lesson) setProgress(latest);
        window.history.replaceState(null, '', '/#' + route);
        setRoute(route);
        setVersion((current) => current + 1);
      });
    }

    const edited = () => {
      request++;
    };
    window.addEventListener('input', edited, true);
    const disconnect = client.connect({ course: 'kafka', accountId, read, restore, canRestore });
    session.changed = () => {
      rendered?.();
      if (current()) client.changed?.();
    };
    if (session.page) session.changed();
    return () => {
      active = false;
      rendered?.(true);
      window.removeEventListener('input', edited, true);
      session.changed = undefined;
      session.example = undefined;
      disconnect();
    };
  }, [session, accountId, modules, setProgress, setRoute]);

  return { session: accountId && window.AcademyResume ? session : null, version };
}
