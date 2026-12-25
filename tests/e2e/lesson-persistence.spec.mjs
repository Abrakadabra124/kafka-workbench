import { test, expect } from '@playwright/test';
import { modules } from '../../content/curriculum.mjs';

const lesson = modules[0].lessons[0];
const oldNote = 'Исходная заметка: группы читают журнал независимо.';
const firstEdit = 'Первая правка: commit сохраняет следующий offset.';
const newestEdit = 'Новая правка после возврата: бизнес-эффект проверяется отдельно.';

test.beforeEach(async ({ request }) => {
  const reset = await request.post('/api/progress/reset', { data: { confirm: 'RESET' } });
  expect(reset.ok()).toBeTruthy();
});

// The real isolated server handles the mutation first. Only its HTTP response
// is held, so the tests exercise a committed write arriving after navigation.
async function holdResponse(page, endpoint, accepts = () => true) {
  const reached = Promise.withResolvers();
  const released = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let consumed = false;
  await page.route(`**/api/${endpoint}`, async (route) => {
    const request = route.request();
    if (consumed || request.method() !== 'POST' || !accepts(request.postDataJSON())) {
      await route.continue();
      return;
    }
    consumed = true;
    const response = await route.fetch();
    reached.resolve({ status: response.status(), body: await response.json() });
    await released.promise;
    await route.fulfill({ response });
    finished.resolve();
  });
  return {
    reached: reached.promise,
    release: () => released.resolve(),
    finished: finished.promise,
  };
}

async function openNotes(page) {
  await page.getByRole('button', { name: 'Мои заметки', exact: true }).click();
  await expect(page.getByLabel('Ваши наблюдения', { exact: true })).toBeVisible();
}

async function returnThroughCatalogue(page) {
  await page.getByRole('link', { name: 'К программе', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Учебный маршрут');
  await page.locator(`.curriculum a[href="#lesson/${lesson.id}"]`).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(lesson.title);
  await openNotes(page);
}

async function seedNote(request, page) {
  expect(
    (await request.post('/api/notes', { data: { lessonId: lesson.id, text: oldNote } })).ok(),
  ).toBeTruthy();
  await page.goto(`/#lesson/${lesson.id}`);
  await openNotes(page);
  await expect(page.getByLabel('Ваши наблюдения', { exact: true })).toHaveValue(oldNote);
}

async function prepareFinalAnswer(request, page) {
  // This suite targets response lifetime, not first-entry teaching order.
  for (const stage of [1, 2, 3]) {
    expect(
      (
        await request.post(`/api/learning/${encodeURIComponent(`lesson/${lesson.id}`)}`, {
          data: { stage },
        })
      ).ok(),
    ).toBeTruthy();
  }
  expect(
    (
      await request.post('/api/answer', {
        data: { lessonId: lesson.id, kind: 'question', choice: lesson.question.correctIndex },
      })
    ).ok(),
  ).toBeTruthy();
  await page.goto(`/#lesson/${lesson.id}`);
  await expect(page.locator('.learning-stage-title')).toHaveText('4. Самостоятельная практика');
}

async function submitFinalAnswer(page) {
  const assessment = page.locator('.assessment').nth(1);
  await assessment.getByRole('radio').nth(lesson.scenario.correctIndex).check();
  await assessment.getByRole('button', { name: 'Проверить ответ', exact: true }).click();
}

test('delayed successful answer updates shared progress after leaving the lesson', async ({
  page,
  request,
}) => {
  await prepareFinalAnswer(request, page);
  const gate = await holdResponse(page, 'answer', (body) => body.kind === 'scenario');
  try {
    await submitFinalAnswer(page);
    const committed = await gate.reached;
    expect(committed.status).toBe(200);
    expect(committed.body.correct).toBe(true);
    expect(committed.body.progress.completed).toEqual([lesson.id]);
    await page.getByRole('link', { name: 'Мой прогресс', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Мой прогресс');
    await expect(page.locator('.sidebar-progress')).toContainText('0 / 18');
    gate.release();
    await gate.finished;
    await expect(page.locator('.sidebar-progress')).toContainText('1 / 18');
    await expect(
      page.getByRole('heading', { name: '1 из 18 уроков пройдено', exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(page.locator('.sidebar-progress')).toContainText('1 / 18');
  } finally {
    gate.release();
  }
});

test('delayed note response refreshes a returned lesson and survives reload', async ({
  page,
  request,
}) => {
  await seedNote(request, page);
  const gate = await holdResponse(page, 'notes');
  try {
    await page.getByLabel('Ваши наблюдения', { exact: true }).fill(firstEdit);
    await page.getByRole('button', { name: 'Сохранить заметку', exact: true }).click();
    expect((await gate.reached).status).toBe(200);
    await returnThroughCatalogue(page);
    gate.release();
    await gate.finished;
    // Returning mounted a new LearningPath whose GET is queued behind the held
    // save. Its rendered stage proves the browser processed that old response.
    await expect(page.locator('.learning-stage-title')).toHaveText('1. Урок на русском');
    await expect(page.getByLabel('Ваши наблюдения', { exact: true })).toHaveValue(firstEdit);
    await page.reload();
    await openNotes(page);
    await expect(page.getByLabel('Ваши наблюдения', { exact: true })).toHaveValue(firstEdit);
    expect((await (await request.get('/api/progress')).json()).notes[lesson.id]).toBe(firstEdit);
  } finally {
    gate.release();
  }
});

test('delayed old note response cannot overwrite a new edit made after returning', async ({
  page,
  request,
}) => {
  await seedNote(request, page);
  const gate = await holdResponse(page, 'notes');
  try {
    await page.getByLabel('Ваши наблюдения', { exact: true }).fill(firstEdit);
    await page.getByRole('button', { name: 'Сохранить заметку', exact: true }).click();
    expect((await gate.reached).status).toBe(200);
    await returnThroughCatalogue(page);
    await page.getByLabel('Ваши наблюдения', { exact: true }).fill(newestEdit);
    gate.release();
    await gate.finished;
    await expect(page.locator('.learning-stage-title')).toHaveText('1. Урок на русском');
    await expect(page.getByLabel('Ваши наблюдения', { exact: true })).toHaveValue(newestEdit);
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/notes') &&
        response.request().method() === 'POST' &&
        response.request().postDataJSON().text === newestEdit,
    );
    await page.getByRole('button', { name: 'Сохранить заметку', exact: true }).click();
    expect((await saved).ok()).toBeTruthy();
    await expect(page.locator('.notes').getByRole('status')).toHaveText('Заметка сохранена.');
    await page.reload();
    await openNotes(page);
    await expect(page.getByLabel('Ваши наблюдения', { exact: true })).toHaveValue(newestEdit);
    expect((await (await request.get('/api/progress')).json()).notes[lesson.id]).toBe(newestEdit);
  } finally {
    gate.release();
  }
});

test('reset queued behind a delayed answer clears both server and visible progress', async ({
  page,
  request,
}) => {
  await prepareFinalAnswer(request, page);
  const gate = await holdResponse(page, 'answer', (body) => body.kind === 'scenario');
  let resetRequests = 0;
  page.on('request', (outgoing) => {
    if (outgoing.url().endsWith('/api/progress/reset') && outgoing.method() === 'POST')
      resetRequests += 1;
  });
  try {
    await submitFinalAnswer(page);
    expect((await gate.reached).body.progress.completed).toEqual([lesson.id]);
    await page.getByRole('link', { name: 'Мой прогресс', exact: true }).click();
    await page.getByText('Управление локальными данными', { exact: true }).click();
    await page.getByRole('button', { name: 'Сбросить прогресс', exact: true }).click();
    await page.getByRole('button', { name: 'Да, удалить', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Да, удалить', exact: true })).toBeDisabled();
    expect(resetRequests).toBe(0);
    const resetResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/progress/reset') && response.request().method() === 'POST',
    );
    gate.release();
    expect((await resetResponse).ok()).toBeTruthy();
    await expect(
      page.getByRole('button', { name: 'Сбросить прогресс', exact: true }),
    ).toBeVisible();
    await expect(page.locator('.sidebar-progress')).toContainText('0 / 18');
    expect(resetRequests).toBe(1);
    expect(await (await request.get('/api/progress')).json()).toEqual({
      completed: [],
      answers: {},
      notes: {},
    });
    await page.reload();
    await expect(page.locator('.sidebar-progress')).toContainText('0 / 18');
  } finally {
    gate.release();
  }
});

test('failed note save keeps the edited text available for a successful retry', async ({
  page,
  request,
}) => {
  await seedNote(request, page);
  let attempts = 0;
  await page.route('**/api/notes', async (route) => {
    attempts += 1;
    if (attempts === 1) {
      await route.fulfill({
        status: 503,
        json: { error: 'Не удалось сохранить заметку. Повторите попытку.' },
      });
    } else {
      await route.continue();
    }
  });
  await page.getByLabel('Ваши наблюдения', { exact: true }).fill(firstEdit);
  await page.getByRole('button', { name: 'Сохранить заметку', exact: true }).click();
  await expect(page.locator('.notes').getByRole('status')).toHaveText(
    'Не удалось сохранить заметку. Повторите попытку.',
  );
  await expect(page.getByLabel('Ваши наблюдения', { exact: true })).toHaveValue(firstEdit);
  expect((await (await request.get('/api/progress')).json()).notes[lesson.id]).toBe(oldNote);
  await page.getByRole('button', { name: 'Сохранить заметку', exact: true }).click();
  await expect(page.locator('.notes').getByRole('status')).toHaveText('Заметка сохранена.');
  expect(attempts).toBe(2);
  await page.reload();
  await openNotes(page);
  await expect(page.getByLabel('Ваши наблюдения', { exact: true })).toHaveValue(firstEdit);
});
