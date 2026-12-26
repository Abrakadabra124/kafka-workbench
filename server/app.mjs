import express from 'express';
import helmet from 'helmet';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { modules } from '../content/curriculum.mjs';
import { lessonGuides } from '../content/lesson-guides.mjs';
import { practiceGuides } from '../content/practice-guides.mjs';
import { createStore } from './store.mjs';
import { createAcademy } from './academy.mjs';
import { createLabRunner } from './lab.mjs';
import { createWorkspaceRunner, workspaceActions, workspaceTasks } from './workspace.mjs';
import { incidents } from '../content/incidents.mjs';
import { publicIncident, createIncidentState, actIncident } from './incident-engine.mjs';

const projectDir = fileURLToPath(new URL('../', import.meta.url));
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const localAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const kinds = new Set(['question', 'scenario']);
const lessons = new Map(
  modules.flatMap((module) => module.lessons).map((lesson) => [lesson.id, lesson]),
);
const incidentIds = new Set(incidents.map((incident) => incident.id));
const incidentActions = new Set(['observe', 'hypothesis', 'fix', 'verify', 'reset']);
const incidentChoiceActions = new Set(['observe', 'hypothesis', 'fix']);

function publicCourse(value) {
  if (Array.isArray(value)) return value.map(publicCourse);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'correctIndex' && key !== 'explanation')
        .map(([key, entry]) => [key, publicCourse(entry)]),
    );
  }
  return value;
}

function validBody(body, keys) {
  return (
    body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body).every((key) => keys.includes(key))
  );
}

export function createApp({
  dataDir = resolve(projectDir, 'data'),
  labRunner,
  workspaceRunner,
  workspaceRunnerFactory,
  academyKeyFile,
  distDir = resolve(projectDir, 'dist'),
  devOrigin,
} = {}) {
  const app = express();
  function createProfile(store, accountId) {
    const options = { store, accountId };
    let workspace;
    if (workspaceRunnerFactory) workspace = workspaceRunnerFactory(options);
    else if (!workspaceRunner) workspace = createWorkspaceRunner(options);
    else if (!accountId) workspace = workspaceRunner;
    else {
      // A legacy test runner closes over the local store. Its replacement must
      // isolate account drafts without ever reaching a real Docker daemon.
      workspace = createWorkspaceRunner({
        ...options,
        hardwareLock: false,
        runCommand: async () => ({
          code: 1,
          stdout: '',
          stderr: 'Стенд отключён в проверочном режиме.',
        }),
      });
    }
    return { store, workspace, labRunner: labRunner ?? createLabRunner({ accountId }) };
  }
  const local = createProfile(createStore(dataDir));
  const academy = createAcademy({ dataDir, academyKeyFile, createProfile });
  app.disable('x-powered-by');
  app.locals.close = () => {
    academy.close();
    local.store.close();
  };
  app.use(
    helmet({
      strictTransportSecurity: false,
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          fontSrc: ["'self'"],
          connectSrc: ["'self'", 'http://127.0.0.1:8740'],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          upgradeInsecureRequests: null,
        },
      },
    }),
  );
  app.use((req, res, next) => {
    try {
      const host = req.get('host');
      if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/iu.test(host))
        throw new Error('host');
      const target = new URL(`http://${host}`);
      if (!localHosts.has(target.hostname) || !localAddresses.has(req.socket.remoteAddress))
        throw new Error('host');
      const origin = req.get('origin');
      if (origin && origin !== target.origin && origin !== devOrigin) throw new Error('origin');
      if (req.get('sec-fetch-site') === 'cross-site') throw new Error('origin');
      next();
    } catch {
      res.status(403).json({ error: 'Доступ разрешён только с локального адреса приложения.' });
    }
  });
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '64kb', strict: true }));
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.post('/api/academy/login', academy.login);
  app.use(
    '/api',
    (_req, res, next) => {
      res.locals.profile = local;
      next();
    },
    academy.select,
  );
  app.get('/api/course', (_req, res) => res.json({ modules: publicCourse(modules) }));
  app.get('/api/progress', (_req, res) => res.json(res.locals.profile.store.progress()));
  const guides = new Map([
    ...Object.entries(lessonGuides).map(([id, guide]) => [`lesson/${id}`, guide]),
    ...Object.entries(practiceGuides),
  ]);
  function learningProgress(store, id) {
    const saved = store.learning(id);
    if (saved) return saved;
    const [kind, subject] = id.split('/');
    const started =
      kind === 'lesson'
        ? Boolean(store.progress().answers[subject])
        : kind === 'incident'
          ? Boolean(store.incident(subject)?.attempts || store.incident(subject)?.observed?.length)
          : kind === 'workspace'
            ? Boolean(store.workspace(subject)?.history?.length || store.workspace(subject)?.draft)
            : false;
    return { stage: 0, unlocked: started ? 3 : 0 };
  }
  app.get('/api/learning/:id', (req, res) => {
    const guide = guides.get(req.params.id);
    if (!guide) return res.status(404).json({ error: 'Такого учебного маршрута нет.' });
    const { feedback: _feedback, ...publicGuide } = guide;
    res.json({
      guide: publicGuide,
      progress: learningProgress(res.locals.profile.store, req.params.id),
    });
  });
  app.post('/api/learning/:id', (req, res) => {
    const id = req.params.id;
    if (
      !guides.has(id) ||
      !validBody(req.body, ['stage']) ||
      !Number.isInteger(req.body?.stage) ||
      req.body.stage < 0 ||
      req.body.stage > 3
    )
      return res.status(400).json({ error: 'Укажите учебный маршрут и этап от 0 до 3.' });
    const { store } = res.locals.profile;
    const previous = learningProgress(store, id);
    if (req.body.stage > previous.unlocked + 1)
      return res.status(409).json({ error: 'Сначала пройдите предыдущую часть занятия.' });
    res.json({
      progress: store.saveLearning(id, req.body.stage, Math.max(previous.unlocked, req.body.stage)),
    });
  });
  app.post('/api/answer', (req, res) => {
    const { lessonId, kind, choice } = req.body ?? {};
    const assessment = kinds.has(kind) ? lessons.get(lessonId)?.[kind] : undefined;
    if (
      !validBody(req.body, ['lessonId', 'kind', 'choice']) ||
      !kinds.has(kind) ||
      !assessment ||
      !Number.isInteger(choice) ||
      choice < 0 ||
      choice >= assessment.options.length
    ) {
      return res
        .status(400)
        .json({ error: 'Укажите существующий урок, тип задания и номер варианта ответа.' });
    }
    const correct = choice === assessment.correctIndex;
    res.json({
      correct,
      explanation: lessonGuides[lessonId].feedback[kind][choice].explanation,
      hint: lessonGuides[lessonId].feedback[kind][choice].hint,
      progress: res.locals.profile.store.answer(lessonId, kind, correct),
    });
  });
  app.post('/api/notes', (req, res) => {
    const { lessonId, text } = req.body ?? {};
    if (
      !validBody(req.body, ['lessonId', 'text']) ||
      !lessons.has(lessonId) ||
      typeof text !== 'string' ||
      text.length > 10000
    ) {
      return res.status(400).json({
        error:
          'Заметка должна относиться к существующему уроку и содержать не более 10 000 символов.',
      });
    }
    res.locals.profile.store.note(lessonId, text);
    res.json({ ok: true });
  });
  app.get('/api/export', (_req, res) => {
    const { store } = res.locals.profile;
    res.set('Content-Disposition', 'attachment; filename="kafka-workbench-progress.json"');
    res.json({
      schemaVersion: 3,
      exportedAt: new Date().toISOString(),
      progress: store.progress(),
      mastery: store.mastery(),
      incidents: store.incidents(),
      workspaces: store.workspaces(),
      learningPaths: store.learningPaths(),
    });
  });
  app.post('/api/progress/reset', (req, res) => {
    if (!validBody(req.body, ['confirm']) || req.body.confirm !== 'RESET') {
      return res.status(400).json({ error: 'Для сброса прогресса передайте confirm: RESET.' });
    }
    const { store } = res.locals.profile;
    store.reset();
    res.json({ ok: true, progress: store.progress() });
  });
  app.get('/api/incidents', (_req, res) =>
    res.json({
      incidents: incidents.map((incident) => publicIncident(incident.id)),
      progress: res.locals.profile.store.incidents(),
    }),
  );
  app.get('/api/incidents/:id', (req, res) => {
    const { id } = req.params;
    if (!incidentIds.has(id))
      return res.status(404).json({ error: 'Такого инцидента нет в тренажёре.' });
    res.json({
      incident: publicIncident(id),
      state: res.locals.profile.store.incident(id) ?? createIncidentState(id),
    });
  });
  app.post('/api/incidents/:id', (req, res) => {
    const { id } = req.params;
    if (!incidentIds.has(id))
      return res.status(404).json({ error: 'Такого инцидента нет в тренажёре.' });
    const { action, choice } = req.body ?? {};
    if (
      !validBody(req.body, ['action', 'choice']) ||
      !incidentActions.has(action) ||
      (incidentChoiceActions.has(action)
        ? typeof choice !== 'string' || choice.length > 120
        : choice !== undefined)
    ) {
      return res
        .status(400)
        .json({ error: 'Укажите допустимое действие и идентификатор варианта для этого шага.' });
    }
    try {
      const { store } = res.locals.profile;
      const state = actIncident(id, store.incident(id) ?? createIncidentState(id), {
        action,
        choice,
      });
      store.saveIncident(id, state);
      res.json({ incident: publicIncident(id), state });
    } catch (error) {
      if (error.code !== 'INVALID_INCIDENT_INPUT') throw error;
      res.status(400).json({ error: error.message });
    }
  });
  app.get('/api/workspace', async (_req, res) =>
    res.json(await res.locals.profile.workspace.status()),
  );
  app.post('/api/workspace', async (req, res) => {
    const { task, action, draft, confirm } = req.body ?? {};
    if (
      !validBody(req.body, ['task', 'action', 'draft', 'confirm']) ||
      !workspaceTasks.some((t) => t.id === task) ||
      !workspaceActions.includes(action) ||
      (draft !== undefined && typeof draft !== 'string') ||
      (['prepare', 'stop'].includes(action) && confirm !== 'RESET')
    )
      return res.status(400).json({
        error: 'Укажите допустимое задание/действие; подготовка и удаление требуют confirm: RESET.',
      });
    const result = await res.locals.profile.workspace.execute(task, action, draft);
    res.status(result.httpStatus ?? 200).json(result);
  });
  app.get('/api/lab', async (_req, res) => res.json(await res.locals.profile.labRunner.status()));
  app.post('/api/lab', async (req, res) => {
    const { labRunner } = res.locals.profile;
    if (!validBody(req.body, ['action']) || !labRunner.actions.includes(req.body.action)) {
      return res.status(400).json({ error: 'Неизвестная операция лаборатории.' });
    }
    const result = await labRunner.execute(req.body.action);
    res.status(result.httpStatus ?? (result.ok ? 200 : 503)).json({
      ok: result.ok,
      output: result.output,
      ...(result.status ? { status: result.status } : {}),
    });
  });
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Метод API не найден.' }));
  app.use(express.static(distDir, { index: false, etag: true }));
  // A standalone build may not include the optional Academy bundle. Never
  // serve the SPA's HTML to a classic script request in that case.
  app.get('/academy-resume.js', (_req, res) => {
    res.set('Cache-Control', 'no-store').type('js').send('');
  });
  app.get('/{*path}', (_req, res) => {
    const index = resolve(distDir, 'index.html');
    if (existsSync(index)) return res.sendFile(index);
    res.status(503).json({ error: 'Интерфейс ещё не собран. Выполните npm run build.' });
  });
  app.use((error, _req, res, _next) => {
    const status =
      error.type === 'entity.too.large' ? 413 : error.type === 'entity.parse.failed' ? 400 : 500;
    res.status(status).json({
      error:
        status === 413
          ? 'Запрос превышает 64 КБ.'
          : status === 400
            ? 'Некорректный JSON.'
            : 'Не удалось выполнить запрос.',
    });
  });
  return app;
}
