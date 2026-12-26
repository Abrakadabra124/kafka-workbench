import { expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from './academy-fixture.mjs';
import { modules } from '../../content/curriculum.mjs';
import { practiceGuides } from '../../content/practice-guides.mjs';

test.use({ trace: 'off' });

const first = { id: '1'.repeat(32), name: 'Саша Примеров' };
const second = { id: '2'.repeat(32), name: first.name };
const route = '/#lesson/event-log';
const draftText = 'Проверить чтение события после рестарта группы.';
const cleanProfile = (page) => page.getByRole('button', { name: 'Начать с чистого профиля' });
const stage = (page) => page.locator('.learning-stage-title');
const next = (page) => page.locator('.learning-next .primary');
const frames = (page) => page.locator('.learning-example-controls button');
const choice = (page, kind, index) =>
  page.locator('.assessment').nth(kind).getByRole('radio').nth(index);
const note = (page) => page.getByLabel('Ваши наблюдения', { exact: true });

// Serve the shared script's interface from the same path as the production build.
// Keep the snapshot in test memory only. The mock has no network or storage client.
function installResume() {
  const active = new Set();
  let overlap = false;
  const script = document.currentScript;
  const synchronous = Boolean(
    script && !script.async && !script.defer && document.readyState === 'loading',
  );
  window.AcademyResume = {
    changed() {},
    connect(options) {
      if (active.size) overlap = true;
      active.add(options);
      return () => active.delete(options);
    },
  };
  window.resumeTest = {
    status() {
      return {
        overlap,
        synchronous,
        active: [...active].map(({ course, accountId }) => ({ course, accountId })),
      };
    },
    current: () => [...active][0],
  };
}

async function install(page, origin) {
  await page.route(origin + '/academy-resume.js', (request) =>
    request.fulfill({
      contentType: 'application/javascript',
      body: '(' + installResume.toString() + ')();',
    }),
  );
}

async function expectOwner(page, account) {
  await expect
    .poll(() => page.evaluate(() => window.resumeTest?.status()))
    .toEqual({
      overlap: false,
      synchronous: true,
      active: account ? [{ course: 'kafka', accountId: account.id }] : [],
    });
}

async function visitLesson(page, academy) {
  await install(page, academy.origin);
  await academy.hub.identify(first);
  await page.goto(academy.origin + route);
  await expect(cleanProfile(page)).toBeVisible();
  await expectOwner(page, null);
  await cleanProfile(page).click();
  await expectOwner(page, first);
  await expect(stage(page)).toHaveText('1. Урок на русском');
  expect(await page.evaluate(() => window.resumeTest.current().canRestore())).toBe(false);
}

async function openNotes(page, expected) {
  if (!(await note(page).isVisible()))
    await page.getByRole('button', { name: 'Мои заметки', exact: true }).click();
  await expect(note(page)).toHaveValue(expected);
}

async function toExample(page) {
  await next(page).click();
  await expect(stage(page)).toHaveText('2. Русская документация');
  await next(page).click();
  await expect(stage(page)).toHaveText('3. Наглядный пример');
}

async function read(page, expectedText = '') {
  await expect
    .poll(() =>
      page.evaluate((text) => {
        const state = window.resumeTest.current().read();
        return Boolean(state?.path && state.draft && JSON.stringify(state.draft).includes(text));
      }, expectedText),
    )
    .toBe(true);
  return page.evaluate((path) => {
    const state = window.resumeTest.current().read();
    if (
      state.path !== path ||
      typeof state.title !== 'string' ||
      !state.title.trim() ||
      !state.draft ||
      typeof state.draft !== 'object' ||
      Array.isArray(state.draft)
    )
      throw new Error('Invalid Academy resume state');
    const json = JSON.stringify(state);
    if (
      /"(?:password|ticket|token|ea_link|x-academy-session|correctIndex|explanation|hint)"\s*:|eyJ[\w-]+\.[\w-]{43}/i.test(
        json,
      )
    )
      throw new Error('Private or solution data in resume state');
    return JSON.parse(json);
  }, route);
}

async function withDevice(browser, academy, check, mockClient = true) {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    const reader = await context.newPage();
    const hub = await academy.attach(reader);
    await hub.identify(first);
    if (mockClient) await install(reader, academy.origin);
    const submissions = [];
    reader.on('request', (request) => {
      if (request.method() === 'POST' && /\/api\/(answer|notes)$/.test(request.url()))
        submissions.push(new URL(request.url()).pathname);
    });
    await check(reader);
    expect(submissions).toEqual([]);
    expect(hub.reports.every((report) => report.completed.length === 0)).toBe(true);
    await hub.verifyPrivacy();
  } finally {
    await context.close();
  }
}

async function restore(page, origin, snapshot) {
  if (page.url() !== 'about:blank') await page.goto('about:blank');
  await page.goto(origin + '/');
  await expectOwner(page, first);
  expect(await page.evaluate(() => window.resumeTest.current().canRestore())).toBe(true);
  await page.evaluate(async (state) => {
    await window.resumeTest.current().restore(state);
  }, snapshot);
  await expect(page).toHaveURL(origin + route);
  await expect(stage(page)).toBeVisible();
  await expect(page.locator('.sidebar-progress')).toContainText('0 / 18');
}

test('resume connects after confirmation only and disconnects on account change and logout', async ({
  page,
  academy,
}) => {
  await visitLesson(page, academy);
  await openNotes(page, '');
  await note(page).fill(draftText);
  await read(page, draftText);
  await page.evaluate(() => {
    window.oldClient = window.resumeTest.current();
  });
  await academy.hub.identify(second);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(cleanProfile(page)).toBeVisible();
  await expectOwner(page, null);
  await cleanProfile(page).click();
  await expectOwner(page, second);
  expect(await page.evaluate(() => window.oldClient.read())).toBeNull();
  expect(await page.evaluate(() => window.oldClient.canRestore())).toBe(false);
  await expect(stage(page)).toHaveText('1. Урок на русском');
  await openNotes(page, '');
  expect(JSON.stringify(await read(page)).includes(draftText)).toBe(false);
  await academy.hub.identify(null);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.academy-strip')).toHaveCount(0);
  await expectOwner(page, null);
  await academy.hub.verifyPrivacy();
});

test('the entry script registers the actual title and stage of each of the 32 learning routes', async ({
  page,
  academy,
}) => {
  test.setTimeout(90000);
  await visitLesson(page, academy);
  const paths = [
    ...modules.flatMap((m) => m.lessons.map((l) => 'lesson/' + l.id)),
    ...Object.keys(practiceGuides).map((id) =>
      id === 'basic-lab'
        ? 'lab/basic'
        : id.replace('workspace/', 'lab/').replace('incident/', 'incidents/'),
    ),
  ];
  expect(paths).toHaveLength(32);
  for (const id of paths) {
    await page.goto(academy.origin + '/#' + id);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const state = window.resumeTest.current()?.read();
          return state && { path: state.path, title: !!state.title, stage: state.draft.stage };
        }),
      )
      .toEqual({ path: '/#' + id, title: true, stage: 0 });
  }
  await academy.hub.verifyPrivacy();
});

test('a stale snapshot cannot unlock practice, submit answers, open an external URL or steal focus from a direct link', async ({
  page,
  academy,
  browser,
}) => {
  await visitLesson(page, academy);
  const snapshot = await read(page);
  const modified = {
    ...snapshot,
    draft: {
      ...snapshot.draft,
      stage: 3,
      frame: 666,
      unlocked: 3,
      question: { index: 0, attempts: 0 },
    },
  };
  await withDevice(browser, academy, async (reader) => {
    await reader.goto(academy.origin + '/');
    await expectOwner(reader, first);
    for (const path of ['//remote.invalid/', '/#lesson/keys-partitions', '/api/export']) {
      const accepted = await reader.evaluate((s) => window.resumeTest.current().restore(s), {
        ...modified,
        path,
      });
      expect(accepted).toBe(false);
      await expect(reader).toHaveURL(academy.origin + '/');
    }
    await restore(reader, academy.origin, modified);
    await expect(stage(reader)).toHaveText('1. Урок на русском');
    await expect(reader.locator('.learning-stages button').nth(3)).toBeDisabled();
    await expect(reader.locator('input[name="question"]:checked')).toHaveCount(0);
    const deep = academy.origin + '/#lesson/keys-partitions';
    await reader.goto(deep);
    expect(await reader.evaluate((s) => window.resumeTest.current().restore(s), snapshot)).toBe(
      false,
    );
    await expect(reader).toHaveURL(deep);
  });
});

test('HTTPS uses the current hostname for the account link and session instead of loopback', async ({
  page,
  academy,
}) => {
  const host = 'https://kafka-study.invalid:4184';
  const account = 'https://kafka-study.invalid:8740';
  const calls = [];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === host) {
      const response = await page.request.get(academy.origin + url.pathname);
      const headers = response.headers();
      if (headers['content-security-policy'])
        headers['content-security-policy'] = headers['content-security-policy'].replace(
          'http://127.0.0.1:8740',
          account,
        );
      return route.fulfill({ response, headers });
    }
    if (url.origin !== account) return route.abort();
    if (request.method() === 'POST') calls.push(url.pathname);
    return route.fulfill({
      json: { account: null },
      headers: {
        'Access-Control-Allow-Origin': host,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
      },
    });
  });
  await page.goto(host + '/');
  await expect(page.getByRole('link', { name: 'Аккаунт в Академии' })).toHaveAttribute(
    'href',
    account + '/#account',
  );
  expect(calls).toContain('/api/hub/session');
});

test('a fresh device resumes the visual example at its active frame without unlocking practice', async ({
  page,
  academy,
  browser,
}) => {
  await visitLesson(page, academy);
  await toExample(page);
  await frames(page).nth(2).click();
  await expect(frames(page).nth(2)).toHaveAttribute('aria-pressed', 'true');
  const snapshot = await read(page);
  await withDevice(browser, academy, async (reader) => {
    await restore(reader, academy.origin, snapshot);
    await expect(stage(reader)).toHaveText('3. Наглядный пример');
    await expect(frames(reader).nth(2)).toHaveAttribute('aria-pressed', 'true');
    await expect(next(reader)).toBeDisabled();
    await expect(reader.locator('.assessment').first()).toBeHidden();
  });
  await academy.hub.verifyPrivacy();
});

test('an unfinished practice resumes as editable choices and a note, preserving local edits on return', async ({
  page,
  academy,
  browser,
}) => {
  await visitLesson(page, academy);
  await toExample(page);
  for (const frame of await frames(page).all()) await frame.click();
  await next(page).click();
  await expect(stage(page)).toHaveText('4. Самостоятельная практика');
  await choice(page, 0, 1).check();
  await choice(page, 1, 0).check();
  await openNotes(page, '');
  await note(page).fill(draftText);
  const snapshot = await read(page, draftText);
  await withDevice(browser, academy, async (reader) => {
    await restore(reader, academy.origin, snapshot);
    await expect(stage(reader)).toHaveText('4. Самостоятельная практика');
    await expect(choice(reader, 0, 1)).toBeChecked();
    await expect(choice(reader, 1, 0)).toBeChecked();
    await expect(reader.locator('.assessment .feedback')).toHaveCount(0);
    await openNotes(reader, draftText);
    const edited = 'Уточнить, какой offset подтверждён.';
    await note(reader).fill(edited);
    await choice(reader, 0, 0).check();
    await restore(reader, academy.origin, snapshot);
    await openNotes(reader, edited);
    await expect(choice(reader, 0, 0)).toBeChecked();
  });
  await page.locator('.learning-stages button').nth(1).click();
  await expect(stage(page)).toHaveText('2. Русская документация');
  const reviewing = await read(page, draftText);
  await withDevice(browser, academy, async (reader) => {
    await restore(reader, academy.origin, reviewing);
    await expect(stage(reader)).toHaveText('2. Русская документация');
    await reader.getByRole('button', { name: 'Продолжить начатую практику' }).click();
    await expect(choice(reader, 0, 1)).toBeChecked();
    await expect(choice(reader, 1, 0)).toBeChecked();
  });
  await academy.hub.verifyPrivacy();
});

test('an outdated draft cannot hide a newer saved server note on a fresh device', async ({
  page,
  academy,
  browser,
}) => {
  await visitLesson(page, academy);
  await openNotes(page, '');
  await note(page).fill(draftText);
  const snapshot = await read(page, draftText);
  const newer = 'После перезапуска чтение идёт от подтверждённой позиции.';
  await note(page).fill(newer);
  await page.getByRole('button', { name: 'Сохранить заметку', exact: true }).click();
  await expect(page.locator('.notes').getByRole('status')).toHaveText('Заметка сохранена.');
  await withDevice(browser, academy, async (reader) => {
    await restore(reader, academy.origin, snapshot);
    await openNotes(reader, newer);
  });
  await academy.hub.verifyPrivacy();
});

test('the shared client resumes on landing, respects a deep link and lets the user resolve a conflict', async ({
  page,
  browser,
  academy,
}) => {
  const { hub, origin } = academy;
  await hub.identify(first);
  await page.goto(origin + route);
  test.skip(
    !existsSync(resolve(process.env.KAFKA_E2E_DIST ?? 'dist', 'academy-resume.js')),
    'Standalone build without the shared script',
  );
  expect(await page.evaluate(() => typeof window.AcademyResume?.connect)).toBe('function');
  await cleanProfile(page).click();
  await expect(stage(page)).toBeVisible();
  await openNotes(page, '');
  await note(page).fill(draftText);
  const remote = () => hub.resume()?.state.draft.editor?.text;
  await expect.poll(remote).toBe(draftText);
  const version = hub.resume().rev;
  await withDevice(
    browser,
    academy,
    async (reader) => {
      await reader.goto(origin + '/');
      await expect(reader).toHaveURL(origin + route);
      await openNotes(reader, draftText);
      const panel = reader.locator('[data-academy-resume]');
      await expect(panel.locator('#toggle')).toBeVisible();
      await reader.reload();
      await expect(panel.locator('#toggle')).toHaveText('Сохранено');
      await openNotes(reader, draftText);
      expect(hub.resume().rev).toBe(version);
      await reader.goto(origin + '/#curriculum');
      await expect(panel.locator('#toggle')).toBeVisible();
      await expect(reader).toHaveURL(origin + '/#curriculum');
      await panel.locator('#toggle').click();
      await panel.getByRole('button', { name: 'Продолжить', exact: true }).click();
      await expect(reader).toHaveURL(origin + route);
      await openNotes(reader, draftText);
      const changed = 'Проверю отставание до и после перезапуска.';
      expect(hub.resume().rev).toBe(version);
      await note(page).fill(changed);
      await expect.poll(() => hub.resume().rev).toBe(version + 1);
      expect(remote()).toBe(changed);
      const local = 'Несохранённое изменение второго устройства.';
      await note(reader).fill(local);
      await expect(panel.locator('#toggle')).toHaveText('Два варианта');
      await expect(note(reader)).toHaveValue(local);
      await panel.locator('#toggle').click();
      await panel.getByRole('button', { name: 'Открыть с другого устройства' }).click();
      await expect(panel.locator('#toggle')).toHaveText('Сохранено');
      await openNotes(reader, changed);
    },
    false,
  );
  await hub.verifyPrivacy();
});

for (const kind of ['sandbox', 'lab/delivery']) {
  test(
    'a second browser recovers unsaved practice data for ' + kind,
    async ({ page, browser, academy }) => {
      const { origin, hub } = academy;
      const url = origin + '/#' + kind;
      await install(page, origin);
      await hub.identify(first);
      await page.goto(url);
      await cleanProfile(page).click();
      await expectOwner(page, first);
      await toExample(page);
      for (const frame of await frames(page).all()) await frame.click();
      await next(page).click();
      await expect(stage(page)).toHaveText('4. Самостоятельная практика');
      const input = (target) =>
        target.getByLabel(kind === 'sandbox' ? 'Значение' : 'JSON-рецепт', { exact: true });
      const edited =
        kind === 'sandbox' ? 'Получена оплата заказа 128' : '{"records":[{"key":"order-128"';
      await input(page).fill(edited);
      if (kind === 'sandbox')
        await page.getByRole('button', { name: 'Отправить', exact: true }).click();
      const view = () => page.evaluate(() => window.resumeTest.current().read());
      await expect
        .poll(async () => JSON.stringify((await view())?.draft).includes('128'))
        .toBe(true);
      const snapshot = await view();
      expect(snapshot.path).toBe('/#' + kind);
      await withDevice(browser, academy, async (reader) => {
        const actions = [];
        reader.on('request', (req) => {
          if (req.method() === 'POST' && /\/api\/(workspace|lab|learning)/.test(req.url()))
            actions.push(req.url());
        });
        await reader.goto(origin + '/');
        await expectOwner(reader, first);
        await reader.evaluate((state) => window.resumeTest.current().restore(state), snapshot);
        await expect(reader).toHaveURL(url);
        await expect(input(reader)).toHaveValue(edited);
        if (kind === 'sandbox') {
          await reader.getByRole('button', { name: 'Прочитать пакет', exact: true }).click();
          await expect(reader.locator('.sandbox-workstation')).toContainText('прочитано 1');
        }
        expect(actions).toEqual([]);
      });
      await hub.verifyPrivacy();
    },
  );
}
