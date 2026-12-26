import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, basename } from 'node:path';
import { createApp } from '../server/app.mjs';
import { modules } from '../content/curriculum.mjs';
import { practiceGuides } from '../content/practice-guides.mjs';
import {
  cleanSandbox,
  editorKey,
  fillDraft,
  matchesPath,
  portable,
  readDraft,
  revision,
  routeFor,
} from '../src/resume-data.ts';
import { emptySandboxDraft, sandboxDraftKey } from '../src/sandbox-draft.ts';
import { produce, readBatch } from '../src/model.ts';

const lessons = modules.flatMap((m) => m.lessons);
const lesson = lessons[0];
const progress = { completed: [], answers: {}, notes: {} };
const page = { id: 'lesson/' + lesson.id, stage: 3, frame: 1, practiceOpen: true };
const practice = { id: 'workspace/delivery', stage: 3, frame: 0, practiceOpen: true };
function browser() {
  const data = new Map();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    readDraft: (key) => data.get(key) ?? null,
    writeDraft: (key, value) => data.set(key, value),
  };
}

test('standalone server returns an empty script without the shared client and serves it when installed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kafka-resume-'));
  const distDir = join(dir, 'site');
  mkdirSync(distDir);
  writeFileSync(join(distDir, 'index.html'), '<title>Temporary site</title>');
  const app = createApp({
    distDir,
    dataDir: join(dir, 'data'),
    academyKeyFile: join(dir, 'unused.key'),
    labRunner: {},
    workspaceRunner: {},
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    app.locals.close();
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.ok(basename(dir).startsWith('kafka-resume-'));
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(server, 'listening');
  const address = 'http://127.0.0.1:' + server.address().port + '/academy-resume.js';
  const empty = await fetch(address);
  assert.equal(empty.status, 200);
  assert.match(empty.headers.get('content-type'), /javascript/);
  assert.equal(await empty.text(), '');
  writeFileSync(join(distDir, 'academy-resume.js'), '// temporary client');
  const installed = await fetch(address);
  assert.equal(await installed.text(), '// temporary client');
});

test('every active learning path has an unambiguous local resume route', () => {
  const ids = [...lessons.map((l) => 'lesson/' + l.id), ...Object.keys(practiceGuides)];
  assert.equal(ids.length, 32);
  assert.equal(new Set(ids.map(routeFor)).size, 32);
  for (const id of ids) {
    const path = '/#' + routeFor(id);
    assert.ok(matchesPath(path, id));
    assert.equal(ids.filter((other) => matchesPath(path, other)).length, 1);
    for (const invalid of [
      '//remote.invalid/',
      '/#overview',
      '/api/export',
      '/#lesson/../progress',
      path + '?secret=1',
      path + '/other',
    ])
      assert.equal(matchesPath(invalid, id), false);
  }
  assert.equal(matchesPath('/#lab', 'workspace/delivery'), true);
  assert.equal(matchesPath('/#incidents', 'incident/lag-growth'), true);
  assert.equal(routeFor('workspace/../../data'), null);
  assert.equal(routeFor('academy'), null);
});

test('a draft never carries grading, another lesson, saved notes or a submitted solution', async () => {
  const storage = browser();
  const key = 'kafka-answer:' + lesson.id + ':question';
  storage.setItem(key, '1');
  storage.setItem('kafka-note-draft:' + lessons[1].id, 'another lesson');
  storage.setItem('kafka-basic-lab-journal-v1', 'actual broker output');
  const state = {
    ...progress,
    notes: { [lesson.id]: 'saved private text' },
    answers: { [lesson.id]: { question: { attempts: 1, correct: true } } },
  };
  const base = await revision(state.notes[lesson.id]);
  assert.deepEqual(readDraft(storage, page, base, lesson, state), { v: 1, id: page.id, stage: 3 });
  storage.setItem('pending:' + key, '1');
  const draft = readDraft(storage, page, base, lesson, state);
  assert.deepEqual(draft.question, { index: 1, attempts: 1 });
  const other = browser();
  fillDraft(other, draft, 2, base, lesson, state);
  assert.equal(other.getItem(key), null);
  fillDraft(other, draft, 3, base, lesson, progress);
  assert.equal(other.getItem(key), null);
  fillDraft(
    other,
    { ...draft, question: { index: lesson.question.options.length, attempts: 1 } },
    3,
    base,
    lesson,
    state,
  );
  assert.equal(other.getItem(key), null);
  fillDraft(other, draft, 3, base, lesson, state);
  assert.equal(other.getItem(key), '1');
  assert.deepEqual(state.completed, []);
});

test('empty edits survive and newer saved recipes and local notes have priority', async () => {
  for (const item of [page, practice]) {
    const key = editorKey(item.id);
    const writer = browser();
    writer.writeDraft(key, '');
    const current = await revision('earlier');
    const draft = readDraft(writer, item, current, item === page ? lesson : undefined, progress);
    assert.equal(draft.editor.text, '');
    const reader = browser();
    const apply = (base) =>
      fillDraft(reader, draft, 3, base, item === page ? lesson : undefined, progress);
    apply(await revision('more recent'));
    assert.equal(reader.readDraft(key), null);
    apply(current);
    assert.equal(reader.readDraft(key), '');
    reader.writeDraft(key, 'work in progress');
    apply(current);
    assert.equal(reader.readDraft(key), 'work in progress');
  }
});

test('model records, group and offsets can move without accepting unrelated fields or malformed state', () => {
  const sample = emptySandboxDraft();
  sample.state = readBatch(produce(sample.state, 'order-23', 'Получен платёж'), 'billing');
  sample.extra = 'not a model property';
  sample.state.partitions.flat()[0].unrelated = 'unrelated';
  const storage = browser();
  storage.setItem(sandboxDraftKey, JSON.stringify(sample));
  const draft = readDraft(
    storage,
    { id: 'sandbox', stage: 3, practiceOpen: true },
    undefined,
    undefined,
    progress,
  );
  assert.equal(draft.sandbox.extra, undefined);
  assert.equal(draft.sandbox.state.lastRead[0].unrelated, undefined);
  const other = browser();
  fillDraft(other, draft, 3, undefined, undefined, progress);
  const restored = cleanSandbox(other.getItem(sandboxDraftKey));
  assert.equal(restored.state.lastRead[0].value, 'Получен платёж');
  assert.deepEqual(restored.state.groups, sample.state.groups);
  sample.state.groups.billing.position[0] = 999;
  assert.equal(cleanSandbox(JSON.stringify(sample)), undefined);
});

test('likely credentials and overlong edits stay out of snapshots', async () => {
  const storage = browser();
  const base = await revision('');
  for (const text of [
    'пароль: не-для-отправки',
    'Authorization: Bearer example',
    '{"password":"example"}',
    'ea_link=example',
    'sasl.jaas.config=example',
    'api_key: example',
    'x'.repeat(10001),
  ]) {
    assert.equal(portable(text, 10000), false);
    storage.writeDraft(editorKey(page.id), text);
    const draft = readDraft(storage, page, base, lesson, progress);
    assert.equal(draft.editor, undefined);
    const incoming = browser();
    fillDraft(incoming, { ...draft, editor: { base, text } }, 3, base, lesson, progress);
    assert.equal(incoming.readDraft(editorKey(page.id)), null);
  }
  const sample = emptySandboxDraft();
  sample.value = '{"password":"example"}';
  assert.equal(cleanSandbox(JSON.stringify(sample)), undefined);
});
