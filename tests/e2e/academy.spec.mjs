import { expect } from '@playwright/test';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { modules } from '../../content/curriculum.mjs';
import { hubOrigin, test } from './academy-fixture.mjs';

// This spec uses synthetic credentials. Keep the signed requests out of trace archives.
test.use({ trace: 'off' });

const first = { id: '1'.repeat(32), name: 'Саша Примеров' };
const second = { id: '2'.repeat(32), name: first.name };
const [lesson, nextLesson] = modules.flatMap(({ lessons }) => lessons);
const localText = 'Локальный профиль: ключ определяет партицию.';
const savedText = 'Моя заметка в Академии: журнал сохраняет события.';
const draftText = 'Черновик первого аккаунта до подтверждения.';
const lessonUrl = (origin) => origin + '/#lesson/' + lesson.id;
const button = (page, name) => page.getByRole('button', { name, exact: true });
const focus = (page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));
const online = (page) => page.evaluate(() => window.dispatchEvent(new Event('online')));
const note = (page) => page.getByLabel('Ваши наблюдения', { exact: true });

async function openNotes(page, text) {
  if (!(await note(page).isVisible())) await button(page, 'Мои заметки').click();
  await expect(note(page)).toHaveValue(text);
}

async function saveNote(page, text) {
  await note(page).fill(text);
  await button(page, 'Сохранить заметку').click();
  await expect(page.locator('.notes').getByRole('status')).toHaveText('Заметка сохранена.');
}

async function expectConnected(page) {
  await expect(page.locator('body')).toContainText(first.name);
  await expect(page.getByRole('link', { name: 'Аккаунт в Академии', exact: true })).toHaveAttribute(
    'href',
    hubOrigin + '/#account',
  );
  await expect(page.locator('body')).toContainText('Синхронизировано');
}

async function seedLocal(page, origin) {
  const result = await page.request.post(origin + '/api/notes', {
    data: { lessonId: lesson.id, text: localText },
  });
  expect(result.ok()).toBe(true);
}

async function answer(page, index, choice, feedback) {
  const assessment = page.locator('.assessment').nth(index);
  await assessment.getByRole('radio').nth(choice).check();
  await button(assessment, 'Проверить ответ').click();
  await expect(assessment.getByRole('status')).toContainText(feedback);
}

async function toPractice(page) {
  await expect(page.locator('.learning-stage-title')).toHaveText('1. Урок на русском');
  await page.locator('.learning-next .primary').click();
  await expect(page.locator('.learning-stage-title')).toHaveText('2. Русская документация');
  await page.locator('.learning-next .primary').click();
  await expect(page.locator('.learning-stage-title')).toHaveText('3. Наглядный пример');
  for (const step of await page.locator('.learning-example-controls button').all())
    await step.click();
  await page.locator('.learning-next .primary').click();
  await expect(page.locator('.learning-stage-title')).toHaveText('4. Самостоятельная практика');
}

async function checkAccountLayout(page, selector, name) {
  const target = page.locator(selector);
  await expect(target).toBeVisible();
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 920 });
    await expect
      .poll(() =>
        target.evaluate((node) => {
          const root = document.documentElement;
          const controls = [node, ...node.querySelectorAll('a,button')];
          return (
            root.scrollWidth <= root.clientWidth + 1 &&
            controls.every((control) => {
              const bounds = control.getBoundingClientRect();
              return (
                bounds.left >= -1 &&
                bounds.right <= root.clientWidth + 1 &&
                control.scrollWidth <= control.clientWidth + 1
              );
            })
          );
        }),
      )
      .toBe(true);
    if (process.env.KAFKA_QA_DIR && width !== 320) {
      await mkdir(process.env.KAFKA_QA_DIR, { recursive: true });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({
        path: join(process.env.KAFKA_QA_DIR, 'academy-' + name + '-' + width + '.png'),
        animations: 'disabled',
      });
    }
  }
}

test('Academy copies only after confirmation, preserves local results and exports the active profile', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await seedLocal(page, origin);
  // One fully completed lesson and one partially passed lesson in the old database.
  for (const [subject, kind] of [
    [lesson, 'question'],
    [lesson, 'scenario'],
    [nextLesson, 'question'],
  ]) {
    const response = await page.request.post(origin + '/api/answer', {
      data: { lessonId: subject.id, kind, choice: subject[kind].correctIndex },
    });
    expect((await response.json()).correct).toBe(true);
  }
  const local = await (await page.request.get(origin + '/api/progress')).json();
  await hub.identify(first);
  await page.goto(lessonUrl(origin));
  await expect(button(page, 'Скопировать локальный прогресс')).toBeVisible();
  await expect(button(page, 'Начать с чистого профиля')).toBeVisible();
  await expect(button(page, 'Остаться в локальном режиме')).toBeVisible();
  expect(hub.reports).toEqual([]);
  await button(page, 'Скопировать локальный прогресс').click();
  await expectConnected(page);
  await expect(page).toHaveURL(lessonUrl(origin));
  await expect(page.locator('.sidebar-progress')).toContainText('1 / 18');
  expect(hub.reports.length).toBeGreaterThan(0);
  for (const report of hub.reports) {
    expect(report).toEqual({
      course: 'kafka',
      accountId: first.id,
      completed: [lesson.id],
      accepted: true,
    });
  }
  await openNotes(page, localText);
  await saveNote(page, savedText);
  await page.reload();
  await expectConnected(page);
  await openNotes(page, savedText);
  await page.getByRole('link', { name: 'Мой прогресс', exact: true }).click();
  const download = page.waitForEvent('download');
  const sent = page.waitForRequest(origin + '/api/export');
  await page.getByText('Экспорт прогресса', { exact: true }).click();
  expect(Boolean((await sent).headers()['x-academy-session'])).toBe(true);
  const exported = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  expect(exported.progress.completed).toEqual([lesson.id]);
  expect(exported.progress.notes[lesson.id]).toBe(savedText);
  expect(exported.progress.answers).toEqual(local.answers);
  expect(await (await page.request.get(origin + '/api/progress')).json()).toEqual(local);
  await hub.verifyPrivacy();
});

test('Academy sends one mastered lesson after both checks and retries failed sync without losing the answer', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await hub.identify(first);
  await page.goto(lessonUrl(origin));
  await button(page, 'Начать с чистого профиля').click();
  await expectConnected(page);
  await toPractice(page);
  await answer(
    page,
    0,
    (lesson.question.correctIndex + 1) % lesson.question.options.length,
    'Подсказка',
  );
  await answer(page, 0, lesson.question.correctIndex, 'Верно');
  await expect(page.locator('.sidebar-progress')).toContainText('0 / 18');
  expect(hub.reports.length).toBeGreaterThan(0);
  expect(hub.reports.every((report) => report.completed.length === 0)).toBe(true);
  hub.progressOffline = true;
  await answer(page, 1, lesson.scenario.correctIndex, 'Верно');
  await expect(page.getByText('Урок освоен', { exact: true })).toBeVisible();
  await expect(page.locator('body')).toContainText('Ожидает синхронизации');
  await expect
    .poll(() => hub.reports.at(-1))
    .toEqual({
      course: 'kafka',
      accountId: first.id,
      completed: [lesson.id],
      accepted: false,
    });
  hub.progressOffline = false;
  await button(page, 'Повторить синхронизацию').click();
  await expectConnected(page);
  expect(hub.reports.at(-1)).toEqual({
    course: 'kafka',
    accountId: first.id,
    completed: [lesson.id],
    accepted: true,
  });
  await page.reload();
  await expectConnected(page);
  await expect(page.getByText('Урок освоен', { exact: true })).toBeVisible();
  await expect(page.locator('.assessment').first()).toContainText('Сохранено попыток: 2');
  await hub.verifyPrivacy();
});

test('identical display names never mix notes or drafts; changed and missing cookies invalidate the old session', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await seedLocal(page, origin);
  await hub.identify(first);
  await page.goto(lessonUrl(origin));
  await button(page, 'Начать с чистого профиля').click();
  await expectConnected(page);
  await openNotes(page, '');
  await saveNote(page, savedText);
  await note(page).fill(draftText);
  await hub.identify(second);
  await hub.expectStaleSessionRejected();
  await focus(page);
  await button(page, 'Начать с чистого профиля').click();
  await expectConnected(page);
  await openNotes(page, '');
  await saveNote(page, 'Заметка второго аккаунта.');
  expect(hub.reports.at(-1).accountId).toBe(second.id);
  await hub.identify(null);
  await hub.expectStaleSessionRejected();
  await focus(page);
  await expect(page.locator('body')).not.toContainText(first.name);
  await openNotes(page, localText);
  await hub.identify(first);
  await focus(page);
  await expectConnected(page);
  await openNotes(page, draftText);
  expect(hub.reports.at(-1).accountId).toBe(first.id);
  await hub.verifyPrivacy();
});

test('standalone mode survives an unreachable Academy and a declined account switch', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await seedLocal(page, origin);
  hub.sessionOffline = true;
  await page.goto(lessonUrl(origin));
  await openNotes(page, localText);
  await note(page).fill(draftText);
  hub.sessionOffline = false;
  await hub.identify(first);
  await focus(page);
  await button(page, 'Остаться в локальном режиме').click();
  await openNotes(page, draftText);
  await saveNote(page, draftText);
  expect(hub.reports).toEqual([]);
  const local = await (await page.request.get(origin + '/api/progress')).json();
  expect(local.notes[lesson.id]).toBe(draftText);
  await hub.verifyPrivacy();
});

test('the same Academy account reopens native Kafka data in an empty browser context', async ({
  browser,
  page,
  academy,
}) => {
  const { origin, hub, attach } = academy;
  await hub.identify(first);
  await page.goto(lessonUrl(origin));
  await button(page, 'Начать с чистого профиля').click();
  await expectConnected(page);
  await openNotes(page, '');
  await saveNote(page, savedText);
  await page.locator('.learning-next .primary').click();
  await expect(page.locator('.learning-stage-title')).toHaveText('2. Русская документация');
  await hub.verifyPrivacy();
  const other = await browser.newContext();
  try {
    const fresh = await other.newPage();
    const otherHub = await attach(fresh);
    await otherHub.identify(first);
    await fresh.goto(lessonUrl(origin));
    await expectConnected(fresh);
    await expect(fresh.locator('.learning-stage-title')).toHaveText('2. Русская документация');
    await openNotes(fresh, savedText);
    await otherHub.verifyPrivacy();
  } finally {
    await other.close();
  }
});

test('a session outage preserves the active draft and local mode keeps a different unsaved draft', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await seedLocal(page, origin);
  await hub.identify(first);
  await page.goto(lessonUrl(origin));
  await button(page, 'Начать с чистого профиля').click();
  await expectConnected(page);
  await openNotes(page, '');
  await note(page).fill(draftText);
  hub.sessionOffline = true;
  await focus(page);
  await expect(page.getByText('Ожидает синхронизации', { exact: true })).toBeVisible();
  await expect(note(page)).toHaveValue(draftText);
  hub.sessionOffline = false;
  await online(page);
  await expectConnected(page);
  await expect(note(page)).toHaveValue(draftText);
  await button(page, 'Открыть локальный профиль').click();
  await openNotes(page, localText);
  const localDraft = 'Локальный черновик не должен переходить в профиль Академии.';
  await note(page).fill(localDraft);
  await button(page, 'Войти через Академию').click();
  await expectConnected(page);
  await openNotes(page, draftText);
  await hub.identify(null);
  await focus(page);
  await expect(page.locator('body')).not.toContainText(first.name);
  await openNotes(page, localDraft);
  await hub.verifyPrivacy();
});

test('a persistent 409 rechecks the current session once and online resumes synchronization', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await hub.identify(first);
  hub.progressConflict = true;
  await page.goto(lessonUrl(origin));
  await button(page, 'Начать с чистого профиля').click();
  await expect.poll(() => hub.reports.length).toBe(2);
  await expect(page.getByText('Ожидает синхронизации', { exact: true })).toBeVisible();
  const firstReport = hub.requests.indexOf('progress');
  expect(hub.requests.slice(firstReport)).toEqual(['progress', 'session', 'progress']);
  expect(hub.reports.every((report) => !report.accepted)).toBe(true);
  hub.progressConflict = false;
  await online(page);
  await expectConnected(page);
  expect(hub.reports).toHaveLength(3);
  expect(hub.reports.at(-1)).toEqual({
    course: 'kafka',
    accountId: first.id,
    completed: [],
    accepted: true,
  });
  await hub.verifyPrivacy();
});

test('consent to copy history cannot follow an account switch while the first-login form is open', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await seedLocal(page, origin);
  await hub.identify(first);
  await page.goto(lessonUrl(origin));
  await expect(button(page, 'Скопировать локальный прогресс')).toBeVisible();
  await checkAccountLayout(page, '.academy-card', 'choice');
  // Another tab changes the cookie before the user confirms the old form.
  await hub.identify(second);
  const rechecked = page.waitForResponse(origin + '/api/academy/login');
  await button(page, 'Скопировать локальный прогресс').click();
  const response = await rechecked;
  const result = await response.json();
  expect(result.account.id).toBe(second.id);
  expect(result.needsChoice).toBe(true);
  expect(response.request().postDataJSON().choice).toBeUndefined();
  expect(hub.reports).toEqual([]);
  await button(page, 'Начать с чистого профиля').click();
  await expectConnected(page);
  await expect(page.locator('.learning-stage-title')).toHaveText('1. Урок на русском');
  await checkAccountLayout(page, '.academy-strip', 'signed-in');
  await openNotes(page, '');
  expect(hub.reports.every((report) => report.accountId === second.id)).toBe(true);
  expect((await (await page.request.get(origin + '/api/progress')).json()).notes[lesson.id]).toBe(
    localText,
  );
  await hub.verifyPrivacy();
});

test('a second open browser refreshes earned credit on focus without losing its own unsaved note', async ({
  browser,
  page,
  academy,
}) => {
  const { origin, hub, attach } = academy;
  await hub.identify(first);
  await page.goto(lessonUrl(origin));
  await button(page, 'Начать с чистого профиля').click();
  await expectConnected(page);
  const other = await browser.newContext();
  try {
    const reader = await other.newPage();
    const readerHub = await attach(reader);
    await readerHub.identify(first);
    await reader.goto(lessonUrl(origin));
    await expectConnected(reader);
    await expect(reader.locator('.sidebar-progress')).toContainText('0 / 18');
    await openNotes(reader, '');
    await note(reader).fill(draftText);
    const field = await note(reader).elementHandle();
    await toPractice(page);
    await answer(page, 0, lesson.question.correctIndex, 'Верно');
    await answer(page, 1, lesson.scenario.correctIndex, 'Верно');
    await expect(page.getByText('Урок освоен', { exact: true })).toBeVisible();
    await expect.poll(() => hub.reports.at(-1)?.completed).toEqual([lesson.id]);
    await focus(reader);
    await expect(reader.locator('.sidebar-progress')).toContainText('1 / 18');
    await expect(note(reader)).toBeVisible();
    await expect(note(reader)).toHaveValue(draftText);
    // Replacing the document or remounting the editor would interrupt typing
    // and lose its selection even if a draft later restored the same text.
    expect(await field.evaluate((node) => node.isConnected)).toBe(true);
    await expect
      .poll(() => readerHub.reports.at(-1))
      .toEqual({
        course: 'kafka',
        accountId: first.id,
        completed: [lesson.id],
        accepted: true,
      });
    await expectConnected(reader);
    await hub.verifyPrivacy();
    await readerHub.verifyPrivacy();
  } finally {
    await other.close();
  }
});

test('a delayed focus refresh cannot roll back an answer saved in the same browser', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await hub.identify(first);
  await page.goto(lessonUrl(origin));
  await button(page, 'Начать с чистого профиля').click();
  await expectConnected(page);
  await toPractice(page);
  await answer(page, 0, lesson.question.correctIndex, 'Верно');
  const release = Promise.withResolvers();
  let captured = false;
  await page.route(
    origin + '/api/progress',
    async (route) => {
      const response = await route.fetch();
      const snapshot = await response.json();
      captured =
        snapshot.completed.length === 0 && snapshot.answers[lesson.id]?.question?.correct === true;
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const refresh = page.waitForResponse(origin + '/api/progress');
  try {
    await focus(page);
    await expect.poll(() => captured).toBe(true);
    const assessment = page.locator('.assessment').nth(1);
    await assessment.getByRole('radio').nth(lesson.scenario.correctIndex).check();
    // A client may serialize writes behind the held read. Bound the wait so
    // those clients can finish the write after the snapshot is released.
    const early = page.waitForResponse(origin + '/api/answer', { timeout: 2000 }).catch((error) => {
      if (error.name !== 'TimeoutError') throw error;
      return null;
    });
    await button(assessment, 'Проверить ответ').click();
    if (await early) await expect(page.locator('.sidebar-progress')).toContainText('1 / 18');
  } finally {
    release.resolve();
  }
  await (await refresh).finished();
  await expect.poll(() => hub.reports.at(-1)?.completed).toEqual([lesson.id]);
  await expectConnected(page);
  await expect(page.getByText('Урок освоен', { exact: true })).toBeVisible();
  await expect(page.locator('.sidebar-progress')).toContainText('1 / 18');
  await expect(page.locator('.assessment').nth(1)).toContainText('Сохранено попыток: 1');
  await hub.verifyPrivacy();
});

test('an interrupted first login can resume copying browser drafts after the server committed', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await seedLocal(page, origin);
  await page.goto(lessonUrl(origin));
  await toPractice(page);
  const selected = page
    .locator('.assessment')
    .first()
    .getByRole('radio')
    .nth(lesson.question.correctIndex);
  await selected.check();
  await hub.identify(first);
  await focus(page);
  await expect(button(page, 'Скопировать локальный прогресс')).toBeVisible();
  let committed = false;
  await page.route(origin + '/api/academy/login', async (route) => {
    if (route.request().postDataJSON().choice !== 'copy') return route.continue();
    const response = await route.fetch();
    committed = response.ok() && (await response.json()).copied === true;
    await route.abort('connectionreset');
  });
  await button(page, 'Скопировать локальный прогресс').click();
  await expect(button(page, 'Повторить вход')).toBeVisible();
  expect(committed).toBe(true);
  await button(page, 'Повторить вход').click();
  await expectConnected(page);
  await expect(page.locator('.learning-stage-title')).toHaveText('4. Самостоятельная практика');
  await expect(selected).not.toBeChecked();
  await button(page, 'Повторить копирование черновиков').click();
  await expect(selected).toBeChecked();
  await expect(button(page, 'Повторить копирование черновиков')).toHaveCount(0);
  await openNotes(page, localText);
  await page.reload();
  await expectConnected(page);
  await expect(selected).toBeChecked();
  await hub.verifyPrivacy();
});

// The real isolated SQLite write commits first. Only delivery of its response
// is paused, leaving the browser mutation queue in a reproducible state.
async function holdWrite(page, origin, endpoint) {
  const release = Promise.withResolvers();
  let committed = false;
  await page.route(
    origin + '/api/' + endpoint,
    async (route) => {
      const response = await route.fetch();
      committed = response.ok();
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  return {
    committed: () => expect.poll(() => committed).toBe(true),
    release: () => release.resolve(),
  };
}

async function submitQuestion(page) {
  const assessment = page.locator('.assessment').first();
  await assessment.getByRole('radio').nth(lesson.question.correctIndex).check();
  await button(assessment, 'Проверить ответ').click();
  await expect(assessment).toContainText('Проверяем');
}

async function enterAndReadProfile(page, origin, action) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.url() === origin + '/api/progress' &&
        Boolean(candidate.request().headers()['x-academy-session']),
    ),
    button(page, action).click(),
  ]);
  expect(response.ok()).toBe(true);
  await expectConnected(page);
  return response.json();
}

test('first Academy copy includes a local note and an answer queued behind its delayed response', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await page.goto(lessonUrl(origin));
  await toPractice(page);
  await openNotes(page, '');
  const held = await holdWrite(page, origin, 'notes');
  try {
    await note(page).fill(localText);
    await button(page, 'Сохранить заметку').click();
    await held.committed();
    await submitQuestion(page);
    const before = await (await page.request.get(origin + '/api/progress')).json();
    expect(before.notes[lesson.id]).toBe(localText);
    expect(before.answers[lesson.id]).toBeUndefined();
    await hub.identify(first);
    const [session, login] = await Promise.all([
      page.waitForResponse(hubOrigin + '/api/hub/session'),
      page.waitForResponse(origin + '/api/academy/login'),
      focus(page),
    ]);
    expect((await session.json()).account.id).toBe(first.id);
    expect((await login.json()).needsChoice).toBe(true);
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    await expect(button(page, 'Скопировать локальный прогресс')).toHaveCount(0);
  } finally {
    held.release();
  }
  await expect(button(page, 'Скопировать локальный прогресс')).toBeVisible();
  const copied = await enterAndReadProfile(page, origin, 'Скопировать локальный прогресс');
  const local = await (await page.request.get(origin + '/api/progress')).json();
  expect(local.notes[lesson.id]).toBe(localText);
  expect(local.answers[lesson.id]?.question).toMatchObject({ correct: true, attempts: 1 });
  expect(copied).toEqual(local);
  await expect(page.locator('.assessment').first()).toContainText('Сохранено попыток: 1');
  await openNotes(page, localText);
  await hub.verifyPrivacy();
});

test('a pending answer and focus refresh cannot block a different Academy account or transfer the attempt', async ({
  page,
  academy,
}) => {
  const { origin, hub } = academy;
  await hub.identify(first);
  await page.goto(lessonUrl(origin));
  await button(page, 'Начать с чистого профиля').click();
  await expectConnected(page);
  await toPractice(page);
  const held = await holdWrite(page, origin, 'answer');
  try {
    await submitQuestion(page);
    await held.committed();
    const [login] = await Promise.all([
      page.waitForResponse(origin + '/api/academy/login'),
      focus(page),
    ]);
    expect((await login.json()).account.id).toBe(first.id);
    await hub.identify(second);
    await focus(page);
    // A background refresh for the old profile must not wait for the pending
    // answer before letting the newly identified learner make their choice.
    await expect(button(page, 'Начать с чистого профиля')).toBeVisible();
    await expect(page.locator('.assessment')).toHaveCount(0);
  } finally {
    held.release();
  }
  const fresh = await enterAndReadProfile(page, origin, 'Начать с чистого профиля');
  expect(fresh.answers).toEqual({});
  expect(fresh.completed).toEqual([]);
  expect(hub.reports.at(-1).accountId).toBe(second.id);
  await expect(page.locator('.learning-stage-title')).toHaveText('1. Урок на русском');
  await hub.identify(first);
  await focus(page);
  await expect(page.locator('.learning-stage-title')).toHaveText('4. Самостоятельная практика');
  await expect(page.locator('.assessment').first()).toContainText('Сохранено попыток: 1');
  await expectConnected(page);
  expect(hub.reports.at(-1).accountId).toBe(first.id);
  await hub.verifyPrivacy();
});
