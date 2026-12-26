import { apiFetch, pendingWrites, refreshProgress, setApiSession } from './api';
import type { Progress } from './types';
import { activateProfile, deactivateProfile } from './profile-storage';

const origin =
  location.protocol === 'https:' ? `https://${location.hostname}:8740` : 'http://127.0.0.1:8740';
export const accountUrl = origin + '/#account';
const localPreference = 'kafka:local-instead-of-academy';
type Account = { id: string; name: string };
type Choice = 'copy' | 'separate';
type HubSession = { account: null } | { account: Account; ticket: string };
type Login = { account: Account; needsChoice: boolean; token?: string; copied?: boolean };
export type AcademyView = {
  page: 'opening' | 'choice' | 'ready' | 'blocked';
  account: Account | null;
  localOverride: boolean;
  sync: 'pending' | 'sending' | 'done';
  warning: string;
  busy: boolean;
  copyFailed: boolean;
  revision: number;
};

class RequestError extends Error {
  constructor(readonly status: number) {
    super('Запрос не подтверждён');
  }
}

// Do not put identities in URLs or follow redirects carrying a ticket or course results.
async function post<T>(path: string, body: object): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4500),
  });
  if (!response.ok) throw new RequestError(response.status);
  return response.json();
}

function rememberLocal(id: string | null) {
  try {
    if (id) sessionStorage.setItem(localPreference, id);
    else sessionStorage.removeItem(localPreference);
  } catch {
    /* The choice still applies for the lifetime of this page. */
  }
}
function previousPreference() {
  try {
    return sessionStorage.getItem(localPreference);
  } catch {
    return null;
  }
}

// A committed database copy may outlive its HTTP response. Store only a reminder,
// never permission to import drafts automatically on a later visit.
const draftReminders = new Set<string>();
function remindDrafts(id: string, needed: boolean) {
  if (needed) draftReminders.add(id);
  else draftReminders.delete(id);
  try {
    const key = 'kafka:pending-drafts:' + id;
    if (needed) sessionStorage.setItem(key, '1');
    else sessionStorage.removeItem(key);
  } catch {
    /* The in-memory reminder still works in this page. */
  }
}
function needsDrafts(id: string) {
  if (draftReminders.has(id)) return true;
  try {
    return sessionStorage.getItem('kafka:pending-drafts:' + id) === '1';
  } catch {
    return false;
  }
}

export class AcademyBridge {
  private view: AcademyView = {
    page: 'opening',
    account: null,
    localOverride: false,
    sync: 'pending',
    busy: false,
    warning: '',
    copyFailed: false,
    revision: 0,
  };
  private ignored = previousPreference();
  private token: string | null = null;
  private checking = false;
  private waitingRevision?: number;
  private requested = false;
  private queuedChoice?: { id: string; choice: Choice };
  private retryDraftsFor?: string;
  private timer?: number;
  private failures = 0;
  private completed: string[] | null = null;
  private sent: string | null = null;
  private sending = false;
  private blockedAfterRejection = false;
  private receive?: (saved: Progress) => string[];

  constructor(private readonly render: (view: AcademyView, close?: boolean) => void) {}

  observe(revision: number, receive: (saved: Progress) => string[]) {
    if (revision === this.view.revision) this.receive = receive;
    return () => {
      if (this.receive === receive) this.receive = undefined;
    };
  }

  private update(change: Partial<AcademyView>, close = false) {
    this.view = { ...this.view, ...change };
    this.render(this.view, close);
  }

  start() {
    this.render(this.view);
    window.addEventListener('focus', this.retry);
    window.addEventListener('online', this.retry);
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) this.retry();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.retry();
    });
    this.retry();
  }

  private close() {
    // Finish old React cleanups in their own namespace before changing the session.
    this.update(
      {
        page: 'opening',
        account: null,
        revision: this.view.revision + 1,
        localOverride: false,
        copyFailed: false,
        warning: '',
        sync: 'pending',
      },
      true,
    );
    this.completed = null;
    this.receive = undefined;
    this.sent = null;
    this.token = null;
    deactivateProfile();
    setApiSession(null, this.rejectSession);
  }

  private enter(account: Account | null, token: string | null, copy = false, warning = '') {
    if (
      !copy &&
      this.view.page === 'ready' &&
      this.view.account?.id === account?.id &&
      this.token === token
    ) {
      this.update({ account, warning, localOverride: !account && Boolean(this.ignored) });
      return;
    }
    this.close();
    const copied = activateProfile(account?.id ?? null, copy);
    if (account && copy && copied) remindDrafts(account.id, false);
    this.token = token;
    setApiSession(token, this.rejectSession);
    this.update({
      page: 'ready',
      account,
      localOverride: !account && Boolean(this.ignored),
      warning,
      copyFailed: account !== null && needsDrafts(account.id),
    });
  }

  private rejectSession = () => {
    this.blockedAfterRejection = true;
    this.close();
    this.update({
      page: 'blocked',
      warning: 'Сеанс изменился. Повторите вход через Академию или откройте локальный профиль.',
    });
    this.retry();
  };

  stayLocal = () => {
    this.ignored = this.view.account?.id ?? null;
    rememberLocal(this.ignored);
    this.blockedAfterRejection = false;
    this.enter(null, null);
  };

  useAcademy = () => {
    this.ignored = null;
    rememberLocal(null);
    this.retry();
  };

  choose = (choice: Choice) => {
    if (this.view.busy || this.view.page !== 'choice' || !this.view.account) return;
    this.queuedChoice = { id: this.view.account.id, choice };
    this.update({ busy: true, warning: '' });
    this.retry();
  };

  retryCopy = () => {
    const account = this.view.account;
    if (account && this.view.copyFailed && !this.view.busy) {
      this.retryDraftsFor = account.id;
      this.update({ busy: true });
      this.retry();
    }
  };

  retry = () => {
    if (this.checking) {
      this.requested = true;
      return;
    }
    void this.check();
  };

  private deferUntilSaved() {
    const pending = pendingWrites();
    if (!pending) return false;
    const revision = this.view.revision;
    if (revision !== this.waitingRevision) {
      this.waitingRevision = revision;
      void pending.then(() => {
        if (this.waitingRevision === revision) this.waitingRevision = undefined;
        if (this.view.revision === revision && !document.hidden) this.retry();
      });
    }
    return true;
  }

  private async check() {
    this.checking = true;
    window.clearTimeout(this.timer);
    const selection = this.queuedChoice;
    this.queuedChoice = undefined;
    const retryDraftsFor = this.retryDraftsFor;
    this.retryDraftsFor = undefined;
    let session: HubSession;
    try {
      try {
        session = await post<HubSession>(origin + '/api/hub/session', { course: 'kafka' });
        if (
          session.account !== null &&
          (!/^[a-f0-9]{32}$/.test(session.account.id) ||
            typeof session.account.name !== 'string' ||
            !('ticket' in session) ||
            typeof session.ticket !== 'string' ||
            !session.ticket)
        )
          throw new Error('Некорректный ответ Академии');
      } catch {
        this.failures++;
        if (this.view.page === 'opening' && !this.blockedAfterRejection) this.enter(null, null);
        else if (this.view.page === 'ready' && this.view.account) {
          this.update({ sync: 'pending' });
          // A changed HttpOnly cookie must also lock the old view while the hub is offline.
          try {
            await apiFetch('/api/progress', { signal: AbortSignal.timeout(4000) });
          } catch {
            /* 401 is handled by the session guard. */
          }
        } else if (this.view.page === 'choice') {
          this.update({
            warning: 'Академия недоступна. Выбор не подтверждён. Попробуйте ещё раз.',
          });
        }
        return;
      }
      this.failures = 0;
      const account = session.account;
      if (!account || account.id !== this.ignored) {
        this.ignored = null;
        rememberLocal(null);
      }
      if (!account || this.ignored === account.id) {
        this.blockedAfterRejection = false;
        this.enter(null, null);
        return;
      }
      if (this.view.account && this.view.account.id !== account.id) this.close();
      try {
        // Always recheck identity on a first-visit decision. Never apply A's
        // permission to copy local data to a different user B.
        const choice = selection?.id === account.id ? selection.choice : undefined;
        if (choice) remindDrafts(account.id, choice === 'copy');
        const login = await post<Login>('/api/academy/login', {
          ticket: session.ticket,
          ...(choice ? { choice } : {}),
        });
        if (login.account?.id !== account.id || typeof login.account.name !== 'string')
          throw new Error('Профиль не подтверждён');
        if (this.ignored === account.id) return;
        // Do not invalidate queued standalone saves before offering a copy.
        // Recheck identity after they settle, without blocking future focus events.
        if (!this.view.account && this.deferUntilSaved()) return;
        this.blockedAfterRejection = false;
        if (login.needsChoice) {
          if (this.view.page !== 'choice') this.close();
          this.update({ page: 'choice', account: login.account, warning: '' });
          return;
        }
        if (typeof login.token !== 'string' || !login.token)
          throw new Error('Сеанс не подтверждён');
        const previous = this.view.revision;
        const copy =
          (login.copied === true && choice === 'copy') ||
          (retryDraftsFor === account.id && needsDrafts(account.id));
        this.enter(login.account, login.token, copy);
        if (previous === this.view.revision && this.receive) {
          // The same user may have earned credit or saved notes in another browser.
          // Revalidate via the authenticated native store without replacing the editor.
          if (this.deferUntilSaved()) return;
          const current = await refreshProgress<Progress>();
          if (!current) this.deferUntilSaved();
          if (!current || previous !== this.view.revision || !this.receive) return;
          this.completed = [...new Set(this.receive(current))].sort();
          await this.sync();
        }
      } catch (error) {
        this.failures++;
        if (!this.view.account && this.deferUntilSaved()) return;
        if (
          this.view.page === 'ready' &&
          this.view.account &&
          !(error instanceof RequestError && [401, 403].includes(error.status))
        ) {
          this.update({ sync: 'pending' });
          try {
            await apiFetch('/api/progress', { signal: AbortSignal.timeout(4000) });
          } catch {
            /* See session guard. */
          }
          return;
        }
        if (this.view.page !== 'choice') this.close();
        this.update({
          page: 'blocked',
          account,
          warning:
            error instanceof RequestError && error.status === 503
              ? 'Вход через Академию не настроен. Проверьте ключ курса Kafka или продолжите локально.'
              : 'Не удалось подтвердить профиль. Проверьте вход в Академию и повторите попытку.',
        });
      }
    } finally {
      this.checking = false;
      if (selection || retryDraftsFor) this.update({ busy: false });
      if (this.requested) {
        this.requested = false;
        this.retry();
      } else {
        this.timer = window.setTimeout(
          () => {
            if (!document.hidden) this.retry();
          },
          Math.min(300000, 45000 * 2 ** Math.min(this.failures, 3)),
        );
      }
    }
  }

  progress = (revision: number, completed: string[]) => {
    if (!this.view.account || this.view.page !== 'ready' || revision !== this.view.revision) return;
    const next = [...new Set(completed)].sort();
    if (JSON.stringify(this.completed) === JSON.stringify(next)) return;
    this.completed = next;
    void this.sync();
  };

  private async sync() {
    const { account, revision } = this.view;
    if (this.sending || !account || !this.completed || this.view.page !== 'ready') return;
    const completed = this.completed;
    const key = JSON.stringify(completed);
    if (this.sent === key && this.view.sync === 'done') return;
    this.sending = true;
    this.update({ sync: 'sending' });
    try {
      const result = await post<{ completed: string[] }>(origin + '/api/hub/progress', {
        course: 'kafka',
        accountId: account.id,
        completed,
      });
      if (revision !== this.view.revision) return;
      if (
        !Array.isArray(result.completed) ||
        !completed.every((id) => result.completed.includes(id))
      )
        throw new Error('Академия не подтвердила зачёты');
      this.sent = key;
      this.update({ sync: 'done' });
    } catch (error) {
      if (revision !== this.view.revision) return;
      this.update({ sync: 'pending' });
      if (error instanceof RequestError && [401, 409].includes(error.status)) {
        // Revalidate once. A persistently conflicting hub must not cause a request loop.
        if (!this.checking) this.retry();
      }
    } finally {
      this.sending = false;
      if (
        this.completed &&
        (revision !== this.view.revision || key !== JSON.stringify(this.completed))
      )
        void this.sync();
    }
  }
}
