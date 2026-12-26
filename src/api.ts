type Scope = {
  token: string | null;
  rejected: () => void;
  mutations: Promise<void>;
  writes: Set<Promise<unknown>>;
};

let active: Scope = {
  token: null,
  rejected: () => {},
  mutations: Promise.resolve(),
  writes: new Set(),
};

export function setApiSession(token: string | null, rejected: () => void) {
  active = { token, rejected, mutations: Promise.resolve(), writes: new Set() };
}

function trackWrite<T>(scope: Scope, request: Promise<T>) {
  scope.writes.add(request);
  const finish = () => scope.writes.delete(request);
  void request.then(finish, finish);
  return request;
}

export function pendingWrites() {
  return active.writes.size ? Promise.allSettled(active.writes) : null;
}

function ensureCurrent(scope: Scope) {
  if (scope !== active) throw new Error('Профиль изменился. Повторите действие в текущем профиле.');
}

async function scopedFetch(scope: Scope, input: string, init?: RequestInit) {
  ensureCurrent(scope);
  const url = new URL(input, location.origin);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/'))
    throw new Error('Недопустимый адрес сервера тренажёра.');
  const headers = new Headers(init?.headers);
  if (scope.token) headers.set('X-Academy-Session', scope.token);
  const response = await fetch(input, { ...init, headers, redirect: 'error', mode: 'same-origin' });
  ensureCurrent(scope);
  if (response.status === 401 && scope.token) {
    scope.rejected();
    throw new Error('Сеанс Академии изменился. Открываем текущий профиль.');
  }
  return response;
}

export function apiFetch(input: string, init?: RequestInit) {
  const request = scopedFetch(active, input, init);
  return init?.method === 'POST' ? trackWrite(active, request) : request;
}

// A background refresh is a snapshot, never a barrier to typing or saving.
// If a write started during the read, get a newer snapshot after that write.
export async function refreshProgress<T>() {
  const scope = active;
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = scope.mutations;
    if (scope.writes.size) return null;
    const response = await scopedFetch(scope, '/api/progress', {
      signal: AbortSignal.timeout(4500),
    });
    if (!response.ok) throw new Error('Не удалось обновить прогресс.');
    const data = (await response.json()) as T;
    ensureCurrent(scope);
    if (before === scope.mutations) return data;
  }
  return null;
}

export function api<T>(path: string, body?: unknown): Promise<T> {
  // Bind the request before it is queued. An old form must never use a new account.
  const scope = active;
  // Serialize local learning writes so a reset cannot overtake an earlier answer.
  if (body !== undefined) {
    const request = scope.mutations.then(() => requestApi<T>(scope, path, body));
    scope.mutations = request.then(
      () => undefined,
      () => undefined,
    );
    return trackWrite(scope, request);
  }
  return scope.mutations.then(() => requestApi<T>(scope, path));
}
async function requestApi<T>(scope: Scope, path: string, body?: unknown): Promise<T> {
  const response = await scopedFetch(scope, `/api/${path}`, {
    ...(body !== undefined
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const data = await response.json();
  ensureCurrent(scope);
  if (!response.ok)
    throw new Error(data.error ?? 'Не удалось выполнить запрос. Попробуйте ещё раз.');
  return data as T;
}
export function go(route: string) {
  window.location.hash = route;
}
