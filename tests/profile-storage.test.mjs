import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activateProfile,
  deactivateProfile,
  profileStorage,
  parseJournal,
} from '../src/profile-storage.ts';
import { emptySandboxDraft, sandboxDraftKey } from '../src/sandbox-draft.ts';

const alice = 'a'.repeat(32);
const bob = 'b'.repeat(32);
const answer = 'kafka-answer:event-log:question';
const note = 'kafka-note-draft:event-log';
const recipe = 'kafka-recipe-draft:delivery';
const journal = 'kafka-basic-lab-journal-v1';
const sampleJournal = {
  completed: ['start', 'topic'],
  output: 'Сохранённый журнал брокера',
  updatedAt: '2026-11-25T00:00:00Z',
};

function isolatedBrowser(t) {
  // Never read Node's native localStorage or the developer's browser profile.
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map();
  const storage = {
    get length() {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
    setItem: (key, value) => data.set(key, value),
    getItem: (key) => data.get(key) ?? null,
    removeItem: (key) => data.delete(key),
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  activateProfile(null);
  t.after(() => {
    activateProfile(null);
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  return storage;
}

test('standalone keys survive account switches and a late callback stays with its original profile', (t) => {
  const browser = isolatedBrowser(t);
  browser.setItem(answer, '2');
  const local = profileStorage();
  assert.equal(local.getItem(answer), '2');
  deactivateProfile();
  assert.equal(local.isCurrent(), false);
  assert.equal(activateProfile(alice), true);
  const first = profileStorage();
  assert.equal(first.getItem(answer), null);
  first.writeDraft(note, 'Личный черновик');
  first.writeDraft(recipe, '{незаконченный JSON');
  activateProfile(bob);
  const second = profileStorage();
  assert.equal(first.isCurrent(), false);
  assert.equal(second.readDraft(note), null);
  assert.equal(second.readDraft(recipe), null);
  first.setItem(journal, JSON.stringify(sampleJournal));
  assert.equal(second.getItem(journal), null);
  second.writeDraft(note, 'Второй профиль');
  activateProfile(alice);
  assert.equal(profileStorage().readDraft(note), 'Личный черновик');
  assert.equal(profileStorage().readDraft(recipe), '{незаконченный JSON');
  assert.deepEqual(parseJournal(profileStorage().getItem(journal)), sampleJournal);
  assert.equal(first.isCurrent(), false);
  activateProfile(null);
  assert.equal(profileStorage().getItem(answer), '2');
  assert.equal(profileStorage().readDraft(note), null);
  assert.equal(browser.getItem(journal), null);
  assert.throws(() => activateProfile('alice:invalid'), /Неверный профиль/u);
});

test('explicit local copy imports supported data once, without overwriting, deleting or importing other accounts', (t) => {
  const browser = isolatedBrowser(t);
  browser.setItem(answer, '2');
  browser.setItem('kafka-answer:event-log:scenario', '1');
  browser.setItem(sandboxDraftKey, JSON.stringify({ ...emptySandboxDraft(), key: 'old-key' }));
  browser.setItem(journal, JSON.stringify(sampleJournal));
  browser.setItem('other-app-session', 'unrelated');
  browser.setItem('kafka-answer:bad:scenario', '99');
  profileStorage().writeDraft(note, 'Наблюдения');
  profileStorage().writeDraft(recipe, '{');
  activateProfile(bob);
  profileStorage().writeDraft('kafka-note-draft:other', 'Не копировать');
  activateProfile(alice);
  profileStorage().setItem(answer, '0');
  assert.equal(activateProfile(alice, true), true);
  const copied = profileStorage();
  assert.equal(copied.getItem(answer), '0');
  assert.equal(copied.getItem('kafka-answer:event-log:scenario'), '1');
  assert.equal(copied.readDraft(note), 'Наблюдения');
  assert.equal(copied.readDraft(recipe), '{');
  assert.equal(copied.readDraft('kafka-note-draft:other'), null);
  assert.equal(copied.getItem('other-app-session'), null);
  assert.equal(copied.getItem('kafka-answer:bad:scenario'), null);
  assert.equal(JSON.parse(copied.getItem(sandboxDraftKey)).key, 'old-key');
  assert.deepEqual(parseJournal(copied.getItem(journal)), sampleJournal);
  const clear = copied.clearLessonDrafts;
  activateProfile(bob);
  clear();
  assert.equal(profileStorage().readDraft('kafka-note-draft:other'), 'Не копировать');
  activateProfile(alice, true);
  assert.equal(profileStorage().readDraft(note), null);
  assert.equal(profileStorage().getItem(answer), null);
  assert.equal(profileStorage().readDraft(recipe), '{');
  assert.equal(profileStorage().getItem(journal), JSON.stringify(sampleJournal));
  activateProfile(null);
  assert.equal(profileStorage().readDraft(note), 'Наблюдения');
  assert.equal(browser.getItem(answer), '2');
});

test('an old acknowledgement cannot clear a newer draft, including intentional empty text', (t) => {
  isolatedBrowser(t);
  activateProfile(alice);
  const storage = profileStorage();
  storage.writeDraft(note, 'Прежняя заметка');
  storage.writeDraft(note, '');
  storage.discardDraft(note, 'Прежняя заметка');
  assert.equal(storage.readDraft(note), '');
  storage.discardDraft(note, '');
  assert.equal(storage.readDraft(note), null);
  storage.writeDraft(recipe, 'новый рецепт');
  storage.discardDraft(recipe, 'старый рецепт');
  assert.equal(storage.readDraft(recipe), 'новый рецепт');
  assert.equal(storage.writeDraft(note, 'x'.repeat(10001)), false);
  storage.setItem(note, '{');
  assert.equal(storage.readDraft(note), null);
  assert.equal(parseJournal(JSON.stringify({ ...sampleJournal, completed: ['unknown'] })), null);
});

test('quota errors allow an explicit retry of the copy and keep local fallbacks isolated', (t) => {
  const browser = isolatedBrowser(t);
  browser.setItem(answer, '1');
  profileStorage().writeDraft(note, 'Изначальный текст');
  const write = browser.setItem;
  browser.setItem = () => {
    throw new Error('quota');
  };
  assert.equal(activateProfile(alice, true), false);
  assert.equal(profileStorage().getItem(answer), null);
  assert.equal(profileStorage().writeDraft(note, 'Новый ввод'), false);
  activateProfile(bob);
  assert.equal(profileStorage().readDraft(note), null);
  browser.setItem = write;
  assert.equal(activateProfile(alice, true), true);
  assert.equal(profileStorage().getItem(answer), '1');
  assert.equal(profileStorage().readDraft(note), 'Новый ввод');
  assert.equal(profileStorage().writeDraft(note, 'Новый ввод'), true);
  activateProfile(null);
  assert.equal(profileStorage().readDraft(note), 'Изначальный текст');
});
