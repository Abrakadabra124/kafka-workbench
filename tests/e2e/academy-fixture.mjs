import { test as base, expect } from '@playwright/test';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createApp } from '../../server/app.mjs';
import { createWorkspaceRunner } from '../../server/workspace.mjs';
import { modules } from '../../content/curriculum.mjs';

export const hubOrigin = 'http://127.0.0.1:8740';
const lessonIds = new Set(modules.flatMap(({ lessons }) => lessons.map(({ id }) => id)));
const unavailable = async () => ({ code: 1, stdout: '', stderr: 'Тест без Docker' });

// Synthetic Academy. The real Kafka backend verifies its signature and the
// HttpOnly cookie. No request, including malformed requests, reaches port 8740.
async function mockHub(page, origin, key, resumes) {
  const context = page.context();
  const secrets = new Set([key.toString('hex')]);
  const reports = [];
  const violations = [];
  const observed = [];
  const completed = new Map();
  let account = null;
  let cookie = '';
  let token = '';
  const hub = {
    reports,
    resume: () => resumes.get(account?.id),
    requests: [],
    sessionOffline: false,
    progressOffline: false,
    progressConflict: false,
    async identify(next) {
      account = next;
      if (!account) {
        cookie = '';
        await context.clearCookies({ name: 'ea_link' });
        return;
      }
      cookie = randomBytes(32).toString('hex');
      secrets.add(cookie);
      await context.addCookies([
        { name: 'ea_link', value: cookie, url: origin, httpOnly: true, sameSite: 'Strict' },
      ]);
    },
    async expectStaleSessionRejected() {
      expect(Boolean(token)).toBe(true);
      const response = await page.request.get(origin + '/api/progress', {
        headers: { 'X-Academy-Session': token },
      });
      expect(response.status()).toBe(401);
    },
    async verifyPrivacy() {
      expect(violations).toEqual([]);
      const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
      // Only assert a boolean. Test failure output must not print credentials.
      const values = [storage, page.url(), ...observed];
      expect([...secrets].some((secret) => values.some((value) => value.includes(secret)))).toBe(
        false,
      );
    },
  };
  page.on('request', (request) => {
    observed.push(request.url());
    const header = request.headers()['x-academy-session'];
    if (header) {
      if (new URL(request.url()).origin !== origin) violations.push('foreign session header');
      token = header;
      secrets.add(header);
    }
  });
  page.on('console', (message) => observed.push(message.text()));
  page.on('pageerror', () => violations.push('unhandled browser error'));
  await context.route(hubOrigin + '/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const respond = (status, json) => route.fulfill({ status, headers, json });
    if (
      request.method() !== 'POST' ||
      url.search ||
      !['/api/hub/session', '/api/hub/progress', '/api/hub/resume'].includes(url.pathname)
    ) {
      violations.push('unexpected hub request');
      return respond(400, {});
    }
    const requestHeaders = await request.allHeaders();
    if (!requestHeaders['content-type']?.startsWith('application/json'))
      violations.push('content type');
    if (account && !requestHeaders.cookie?.split(/;\s*/u).includes('ea_link=' + cookie)) {
      violations.push('missing Academy cookie');
      return respond(401, {});
    }
    const body = request.postDataJSON();
    if (body.course !== 'kafka') violations.push('wrong course');
    if (url.pathname === '/api/hub/resume') {
      if (!account || body.accountId !== account.id) return respond(409, {});
      const row = resumes.get(account.id) ?? { state: null, rev: 0, updatedAt: 0 };
      if (!body.state) return respond(200, row);
      if (body.rev !== row.rev) return respond(409, {});
      const json = JSON.stringify(body.state);
      if ([...secrets].some((secret) => json.includes(secret)))
        violations.push('credential in resume');
      const next = { state: body.state, rev: row.rev + 1, updatedAt: Date.now() };
      resumes.set(account.id, next);
      return respond(200, next);
    }
    hub.requests.push(url.pathname.split('/').at(-1));
    if (url.pathname === '/api/hub/session') {
      if (Object.keys(body).length !== 1) violations.push('extra session data');
      if (hub.sessionOffline) return route.abort('connectionrefused');
      if (!account) return respond(200, { account: null });
      const now = Math.floor(Date.now() / 1000);
      const payload = Buffer.from(
        JSON.stringify({
          v: 1,
          aud: 'kafka',
          sub: account.id,
          name: account.name,
          iat: now,
          exp: now + 120,
          sid: createHash('sha256').update(cookie).digest('hex'),
        }),
      ).toString('base64url');
      const ticket = payload + '.' + createHmac('sha256', key).update(payload).digest('base64url');
      secrets.add(ticket);
      return respond(200, { account, ticket });
    }
    if (!account || body.accountId !== account.id) {
      violations.push('progress crossed accounts');
      return respond(409, {});
    }
    if (
      Object.keys(body).sort().join(',') !== 'accountId,completed,course' ||
      !Array.isArray(body.completed) ||
      body.completed.some((id) => !lessonIds.has(id)) ||
      new Set(body.completed).size !== body.completed.length
    ) {
      violations.push('invalid completion data');
      return respond(400, {});
    }
    reports.push({ ...body, accepted: !hub.progressOffline && !hub.progressConflict });
    if (hub.progressConflict) {
      // A broken retry loop must stop in the fake, not saturate a CI runner.
      if (reports.length > 4) {
        violations.push('unbounded conflict retries');
        return respond(503, {});
      }
      return respond(409, { error: 'Требуется новая проверка аккаунта.' });
    }
    if (hub.progressOffline) return respond(503, { error: 'Связь с Академией прервана.' });
    const merged = [...new Set([...(completed.get(account.id) ?? []), ...body.completed])];
    completed.set(account.id, merged);
    return respond(200, {
      completed: merged,
      total: lessonIds.size,
      updatedAt: new Date().toISOString(),
    });
  });
  return hub;
}

export const test = base.extend({
  academy: async ({ page }, use) => {
    const root = mkdtempSync(join(tmpdir(), 'kafka-academy-e2e-'));
    const key = randomBytes(32);
    const academyKeyFile = join(root, 'kafka.key');
    writeFileSync(academyKeyFile, key.toString('hex') + '\n', { mode: 0o600 });
    const app = createApp({
      dataDir: join(root, 'data'),
      academyKeyFile,
      distDir: resolve(process.env.KAFKA_E2E_DIST ?? 'dist'),
      workspaceRunnerFactory: ({ store }) =>
        createWorkspaceRunner({ store, hardwareLock: false, runCommand: unavailable }),
      labRunner: {
        actions: [],
        status: async () => ({ available: false, running: false, status: 'Тест без Docker' }),
        execute: unavailable,
      },
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const origin = 'http://127.0.0.1:' + server.address().port;
      const resumes = new Map();
      const attach = (target) => mockHub(target, origin, key, resumes);
      const hub = await attach(page);
      await use({ origin, hub, attach });
    } finally {
      if (!page.isClosed()) await page.close();
      await new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      });
      app.locals.close();
      if (
        dirname(resolve(root)) === resolve(tmpdir()) &&
        basename(root).startsWith('kafka-academy-e2e-')
      ) {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  },
});
