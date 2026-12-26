import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { createApp } from '../../server/app.mjs';
import { createWorkspaceRunner } from '../../server/workspace.mjs';
const workspaceStates = new Map();
const dataDir = mkdtempSync(join(tmpdir(), 'kafka-workbench-e2e-'));
const app = createApp({
  distDir: resolve(process.env.KAFKA_E2E_DIST ?? 'dist'),
  academyKeyFile: join(dataDir, 'no-academy-key'),
  dataDir,
  workspaceRunner: createWorkspaceRunner({
    store: {
      workspace: (id) => workspaceStates.get(id),
      saveWorkspace: (id, state) => workspaceStates.set(id, state),
    },
    hardwareLock: false,
    runCommand: async () => ({
      code: 1,
      stdout: '',
      stderr: 'Docker отключён в браузерной проверке.',
    }),
  }),
  labRunner: {
    actions: ['start', 'topic', 'produce', 'consume', 'inspect', 'stop'],
    status: async () => ({
      available: false,
      running: false,
      status: 'Docker недоступен в изолированной браузерной проверке.',
    }),
    execute: async () => ({
      ok: false,
      output: 'Браузерная проверка не управляет реальным Docker.',
    }),
  },
});
const server = app.listen(4185, '127.0.0.1');
function close() {
  server.close(() => {
    app.locals.close();
    if (dirname(dataDir) === tmpdir() && dataDir.startsWith(join(tmpdir(), 'kafka-workbench-e2e-')))
      rmSync(dataDir, { recursive: true, force: true });
  });
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
