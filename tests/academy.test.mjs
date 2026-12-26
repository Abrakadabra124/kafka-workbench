import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/app.mjs';
import { createLabRunner } from '../server/lab.mjs';
import { createWorkspaceRunner, defaultRecipe } from '../server/workspace.mjs';
import { modules } from '../content/curriculum.mjs';
import { incidents } from '../content/incidents.mjs';

const lesson = modules[0].lessons[0];
const lessonId = lesson.id;
const actor = () => ({
  id: randomBytes(16).toString('hex'),
  link: randomBytes(32).toString('hex'),
});
const auth = ({ link }, token) => ({
  Cookie: 'ea_link=' + link,
  ...(token === undefined ? {} : { 'X-Academy-Session': token }),
});

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kafka-academy-'));
  const dataDir = join(dir, 'data');
  const key = randomBytes(32);
  const academyKeyFile = join(dir, 'kafka.key');
  writeFileSync(academyKeyFile, key.toString('hex') + '\n');
  const commands = [];
  const fakeDocker = async (args) => {
    commands.push(args);
    return { code: 1, stderr: 'Docker отключён в тесте.', stdout: '' };
  };
  let app, server, base;
  async function start() {
    app = createApp({
      dataDir,
      academyKeyFile,
      workspaceRunnerFactory: (options) =>
        createWorkspaceRunner({ ...options, hardwareLock: false, runCommand: fakeDocker }),
      labRunner: createLabRunner({ runCommand: fakeDocker }),
    });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = 'http://127.0.0.1:' + server.address().port;
  }
  async function close() {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    app.locals.close();
  }
  await start();
  t.after(async () => {
    await close();
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.ok(basename(dir).startsWith('kafka-academy-'));
    rmSync(dir, { recursive: true, force: true });
  });
  async function request(path, headers = {}, body) {
    const response = await fetch(base + '/api/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }
  function issue({ id, link }, override = {}, signingKey = key) {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      v: 1,
      aud: 'kafka',
      sub: id,
      name: 'Одинаковое имя',
      iat: now,
      exp: now + 120,
      sid: createHash('sha256').update(link, 'ascii').digest('hex'),
      ...override,
    };
    const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    return (
      payload + '.' + createHmac('sha256', signingKey).update(payload, 'ascii').digest('base64url')
    );
  }
  const login = (user, choice, ticket = issue(user)) =>
    request('academy/login', auth(user), { ticket, choice });
  async function access(user, choice) {
    const { body, status } = await login(user, choice);
    assert.equal(status, 200);
    assert.equal(body.needsChoice, false);
    assert.equal(body.account.id, user.id);
    assert.match(body.token, /^[a-f0-9]{64}$/u);
    return auth(user, body.token);
  }
  return {
    request,
    access,
    issue,
    login,
    commands,
    dataDir,
    academyKeyFile,
    restart: async () => {
      await close();
      await start();
    },
  };
}

test('signed Academy ticket is bound to Kafka, lifetime and exactly one link cookie', async (t) => {
  const { request, issue, login, dataDir, academyKeyFile } = await fixture(t);
  const user = actor();
  const ticket = issue(user);
  const now = Math.floor(Date.now() / 1000);
  const headers = auth(user);
  const health = await request('health');
  assert.match(
    health.headers.get('content-security-policy'),
    /connect-src 'self' http:\/\/127\.0\.0\.1:8740(?:;|$)/u,
  );
  for (const claims of [
    { v: 2 },
    { aud: 'vault' },
    { sub: '../local' },
    { sub: 'A'.repeat(32) },
    { sub: [user.id] },
    { sid: 'x'.repeat(64) },
    { name: '' },
    { name: 'я'.repeat(81) },
    { name: true },
    { iat: now - 121, exp: now - 1 },
    { iat: now + 30, exp: now + 150 },
    { iat: now, exp: now + 121 },
    { iat: now - 0.5, exp: now + 119.5 },
  ])
    assert.equal((await login(user, 'copy', issue(user, claims))).status, 401);
  for (const value of [
    'malformed',
    ticket + '.extra',
    ticket.slice(0, -1),
    issue(user, {}, randomBytes(32)),
  ]) {
    assert.equal((await login(user, 'copy', value)).status, 401);
  }
  for (const h of [{}, auth(actor()), { Cookie: headers.Cookie + '; ' + headers.Cookie }]) {
    assert.equal((await request('academy/login', h, { ticket, choice: 'copy' })).status, 401);
  }
  assert.equal((await request('academy/login', headers, { ticket, sub: user.id })).status, 400);
  assert.equal((await login(user, 'yes')).status, 400);
  assert.equal(existsSync(join(dataDir, 'academy')), false);
  writeFileSync(academyKeyFile, 'invalid');
  assert.equal((await login(user, 'copy')).status, 503);
  assert.equal((await request('progress')).status, 200);
});

test('explicit copy preserves full local data, best results and native account state after restart', async (t) => {
  const { request, issue, access, login, restart, dataDir } = await fixture(t);
  for (const kind of ['question', 'scenario']) {
    await request('answer', {}, { lessonId, kind, choice: lesson[kind].correctIndex });
  }
  await request(
    'answer',
    {},
    {
      lessonId,
      kind: 'question',
      choice: (lesson.question.correctIndex + 1) % lesson.question.options.length,
    },
  );
  await request('notes', {}, { lessonId, text: 'Локальная заметка' });
  await request('learning/lesson%2F' + lessonId, {}, { stage: 1 });
  await request(
    'incidents/' + incidents[0].id,
    {},
    { action: 'observe', choice: incidents[0].observations[0].id },
  );
  await request('workspace', {}, { task: 'delivery', action: 'save', draft: defaultRecipe() });
  const snapshot = async (h) => {
    const { body, status } = await request('export', h);
    assert.equal(status, 200);
    const { exportedAt: _time, ...data } = body;
    return data;
  };
  const original = await snapshot();
  assert.deepEqual(original.progress.completed, [lessonId]);
  assert.equal(original.progress.answers[lessonId].question.correct, false);
  assert.equal(original.mastery[lessonId].question, true);
  assert.equal(original.learningPaths['lesson/' + lessonId].stage, 1);
  assert.equal(original.incidents[incidents[0].id].observed.length, 1);
  assert.equal(original.workspaces.delivery.draft, defaultRecipe());
  const user = actor();
  const preview = await login(user);
  assert.deepEqual(preview.body, {
    account: { id: user.id, name: 'Одинаковое имя' },
    needsChoice: true,
  });
  assert.equal(existsSync(join(dataDir, 'academy', user.id)), false);
  const first = await Promise.all([login(user, 'copy'), login(user, 'copy')]);
  assert.equal(first.filter((r) => r.body.copied).length, 1);
  assert.equal(first[0].body.token, first[1].body.token);
  const account = await access(user);
  assert.deepEqual(await snapshot(account), original);
  assert.deepEqual(
    (await request('workspace', account)).body.states.delivery.draft,
    defaultRecipe(),
  );
  await request('notes', account, { lessonId, text: 'Отдельная заметка' });
  assert.equal((await login(user, 'copy')).body.copied, false);
  const before = await snapshot(account);
  assert.equal(before.progress.notes[lessonId], 'Отдельная заметка');
  assert.deepEqual(await snapshot(), original);
  await restart();
  assert.equal((await request('progress', account)).status, 401);
  const returned = await access(user);
  assert.deepEqual(await snapshot(returned), before);
  const secondBrowser = { ...user, link: actor().link };
  const second = await login(secondBrowser, undefined, issue(secondBrowser, { name: 'Новое имя' }));
  assert.equal(second.body.account.name, 'Новое имя');
  assert.deepEqual(await snapshot(auth(secondBrowser, second.body.token)), before);
  await request('progress/reset', returned, { confirm: 'RESET' });
  await restart();
  const cleared = await access(user, 'copy');
  assert.deepEqual((await request('progress', cleared)).body, {
    answers: {},
    completed: [],
    notes: {},
  });
  assert.deepEqual(await snapshot(), original);
});

test('two active Academy sessions share only earned credit across all 18 Kafka lessons', async (t) => {
  const { access, request } = await fixture(t);
  const user = actor();
  const writer = await access(user, 'separate');
  const reader = await access({ ...user, link: actor().link });
  const course = modules.flatMap((module) => module.lessons);
  assert.equal(course.length, 18);
  const earned = [];
  for (const item of course) {
    for (const kind of ['question', 'scenario']) {
      const response = await request('answer', writer, {
        lessonId: item.id,
        kind,
        choice: item[kind].correctIndex,
      });
      assert.equal(response.status, 200);
      assert.equal(response.body.correct, true);
      if (kind === 'scenario') earned.push(item.id);
      const progress = await request('progress', reader);
      assert.equal(progress.status, 200);
      assert.deepEqual(progress.body.completed.sort(), [...earned].sort());
    }
  }
  assert.deepEqual((await request('progress')).body.completed, []);
  const other = await access(actor(), 'separate');
  assert.deepEqual((await request('progress', other)).body.completed, []);
});

test('interrupted first copy rolls back all rows and leaves the choice retryable', async (t) => {
  const { request, login, access, dataDir } = await fixture(t);
  const user = actor();
  await request('answer', {}, { lessonId, kind: 'question', choice: lesson.question.correctIndex });
  await request('notes', {}, { lessonId, text: 'Сохранить даже после сбоя' });
  const local = new DatabaseSync(join(dataDir, 'learning.sqlite'));
  try {
    // Simulate a temporarily unavailable table *after* the answer insert.
    local.exec('ALTER TABLE notes RENAME TO temporarily_unavailable');
    assert.equal((await login(user, 'copy')).status, 500);
    assert.equal((await login(user)).body.needsChoice, true);
    local.exec('ALTER TABLE temporarily_unavailable RENAME TO notes');
    const recovered = await access(user, 'copy');
    const progress = (await request('progress', recovered)).body;
    assert.equal(progress.answers[lessonId].question.attempts, 1);
    assert.equal(progress.notes[lessonId], 'Сохранить даже после сбоя');
    assert.deepEqual(progress, (await request('progress')).body);
  } finally {
    local.close();
  }
});

test('separate accounts sharing a name isolate every API and reject stale credentials without touching local data', async (t) => {
  const { request, access, commands } = await fixture(t);
  const alice = actor(),
    bob = actor();
  await request('notes', {}, { lessonId, text: 'Локальная запись' });
  const a = await access(alice, 'separate');
  const b = await access(bob, 'separate');
  assert.deepEqual((await request('progress', a)).body.notes, {});
  assert.deepEqual(await access(alice), a);
  await request('notes', a, { lessonId, text: 'Запись первого профиля' });
  await request('answer', a, { lessonId, kind: 'question', choice: lesson.question.correctIndex });
  await request('learning/sandbox', a, { stage: 1 });
  await request('workspace', a, { task: 'delivery', action: 'save', draft: defaultRecipe() });
  await request('incidents/' + incidents[0].id, a, {
    action: 'observe',
    choice: incidents[0].observations[0].id,
  });
  const exported = (await request('export', b)).body;
  assert.deepEqual(exported.progress, { notes: {}, answers: {}, completed: [] });
  for (const key of ['mastery', 'incidents', 'workspaces', 'learningPaths'])
    assert.deepEqual(exported[key], {});
  assert.equal((await request('learning/sandbox', b)).body.progress.stage, 0);
  assert.deepEqual((await request('incidents', b)).body.progress, {});
  const token = a['X-Academy-Session'];
  for (const h of [
    { 'X-Academy-Session': token },
    auth(bob, token),
    auth(alice, ''),
    auth(alice, 'invalid'),
    { ...a, Cookie: a.Cookie + '; ' + b.Cookie },
  ]) {
    for (const path of [
      'progress',
      'export',
      'learning/sandbox',
      'incidents',
      'workspace',
      'lab',
    ]) {
      assert.equal((await request(path, h)).status, 401);
    }
    assert.equal((await request('progress/reset', h, { confirm: 'RESET' })).status, 401);
    assert.equal((await request('notes', h, { lessonId, text: 'Чужая правка' })).status, 401);
  }
  assert.deepEqual(commands, []);
  assert.equal((await request('progress', a)).body.notes[lessonId], 'Запись первого профиля');
  assert.equal((await request('progress')).body.notes[lessonId], 'Локальная запись');
  const replacement = await access({ ...bob, link: alice.link });
  assert.equal((await request('progress', a)).status, 401);
  assert.deepEqual((await request('progress', replacement)).body.notes, {});
});

test('Docker runners only address the current profile namespace and reject untrusted project names', async () => {
  const projects = [];
  const runCommand = async (args) => {
    assert.equal(args[0], 'compose');
    projects.push(args[2]);
    return { code: 1, stdout: '', stderr: 'Docker отключён в тесте.' };
  };
  for (const accountId of [undefined, actor().id, actor().id]) {
    const lab = createLabRunner({ accountId, runCommand });
    const workspace = createWorkspaceRunner({
      accountId,
      hardwareLock: false,
      runCommand,
      store: { workspace: () => null, saveWorkspace: () => {} },
    });
    await lab.execute('start');
    await workspace.execute('delivery', 'prepare');
    const suffix = accountId ? '-' + accountId : '';
    assert.deepEqual(projects.slice(-2), [
      'kafka-workbench-lab' + suffix,
      'kafka-workbench-workspace' + suffix,
    ]);
  }
  assert.equal(new Set(projects).size, 6);
  for (const accountId of ['', {}, '../wrong', 'x'.repeat(32)]) {
    assert.throws(() => createLabRunner({ accountId }));
    assert.throws(() => createWorkspaceRunner({ accountId }));
  }
});
