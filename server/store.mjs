import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function createStore(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, 'learning.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS answers (
      lesson_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('question', 'scenario')),
      correct INTEGER NOT NULL CHECK(correct IN (0, 1)),
      mastered INTEGER NOT NULL CHECK(mastered IN (0, 1)),
      attempts INTEGER NOT NULL CHECK(attempts > 0),
      PRIMARY KEY (lesson_id, kind)
    );
    CREATE TABLE IF NOT EXISTS notes (lesson_id TEXT PRIMARY KEY, text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS incident_states (incident_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workspace_states (task_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS learning_paths (path_id TEXT PRIMARY KEY, stage INTEGER NOT NULL, unlocked INTEGER NOT NULL);
    PRAGMA user_version = 3;
  `);
  const saveAnswer = db.prepare(`
    INSERT INTO answers (lesson_id, kind, correct, mastered, attempts) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(lesson_id, kind) DO UPDATE SET
      correct = excluded.correct,
      mastered = MAX(answers.mastered, excluded.mastered),
      attempts = answers.attempts + 1
  `);
  let closed = false;
  return {
    // Only called on a new, per-account database. Keep the decision in the
    // same transaction as the imported rows, including after an explicit reset.
    initializeAcademy(subject, choice, localDir) {
      db.exec(
        'CREATE TABLE IF NOT EXISTS academy_profile (id INTEGER PRIMARY KEY CHECK(id=1), subject TEXT NOT NULL)',
      );
      if (choice === 'copy')
        db.prepare('ATTACH DATABASE ? AS legacy').run(join(localDir, 'learning.sqlite'));
      try {
        db.exec('BEGIN IMMEDIATE');
        const profile = db.prepare('SELECT subject FROM academy_profile WHERE id=1').get();
        if (profile && profile.subject !== subject)
          throw new Error('Несовпадение профиля Академии.');
        if (!profile && !choice) {
          db.exec('ROLLBACK');
          return null;
        }
        const copied = !profile && choice === 'copy';
        if (!profile) {
          if (copied) {
            db.exec(`
              INSERT INTO main.answers SELECT lesson_id, kind, correct, mastered, attempts FROM legacy.answers;
              INSERT INTO main.notes SELECT lesson_id, text FROM legacy.notes;
              INSERT INTO main.incident_states SELECT incident_id, state FROM legacy.incident_states;
              INSERT INTO main.workspace_states SELECT task_id, state FROM legacy.workspace_states;
              INSERT INTO main.learning_paths SELECT path_id, stage, unlocked FROM legacy.learning_paths;
            `);
          }
          db.prepare('INSERT INTO academy_profile (id, subject) VALUES (1, ?)').run(subject);
        }
        db.exec('COMMIT');
        return { copied };
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      } finally {
        if (choice === 'copy') db.exec('DETACH DATABASE legacy');
      }
    },
    learning(id) {
      const row = db
        .prepare('SELECT stage, unlocked FROM learning_paths WHERE path_id = ?')
        .get(id);
      return row ? { stage: row.stage, unlocked: row.unlocked } : null;
    },
    saveLearning(id, stage, unlocked) {
      db.prepare(
        'INSERT INTO learning_paths (path_id, stage, unlocked) VALUES (?, ?, ?) ON CONFLICT(path_id) DO UPDATE SET stage = excluded.stage, unlocked = MAX(learning_paths.unlocked, excluded.unlocked)',
      ).run(id, stage, unlocked);
      return this.learning(id);
    },
    learningPaths() {
      return Object.fromEntries(
        db
          .prepare('SELECT * FROM learning_paths ORDER BY path_id')
          .all()
          .map((row) => [row.path_id, { stage: row.stage, unlocked: row.unlocked }]),
      );
    },
    progress() {
      const answers = {};
      const mastery = new Map();
      for (const row of db.prepare('SELECT * FROM answers ORDER BY lesson_id, kind').all()) {
        answers[row.lesson_id] ??= {};
        answers[row.lesson_id][row.kind] = {
          correct: Boolean(row.correct),
          attempts: row.attempts,
        };
        if (row.mastered) mastery.set(row.lesson_id, (mastery.get(row.lesson_id) ?? 0) + 1);
      }
      const notes = Object.fromEntries(
        db
          .prepare('SELECT * FROM notes ORDER BY lesson_id')
          .all()
          .map((row) => [row.lesson_id, row.text]),
      );
      return {
        completed: [...mastery].filter(([, count]) => count === 2).map(([id]) => id),
        answers,
        notes,
      };
    },
    answer(lessonId, kind, correct) {
      saveAnswer.run(lessonId, kind, Number(correct), Number(correct));
      return this.progress();
    },
    mastery() {
      const mastery = {};
      for (const row of db
        .prepare('SELECT lesson_id, kind, mastered FROM answers ORDER BY lesson_id, kind')
        .all()) {
        mastery[row.lesson_id] ??= {};
        mastery[row.lesson_id][row.kind] = Boolean(row.mastered);
      }
      return mastery;
    },
    note(lessonId, text) {
      db.prepare(
        'INSERT INTO notes (lesson_id, text) VALUES (?, ?) ON CONFLICT(lesson_id) DO UPDATE SET text = excluded.text',
      ).run(lessonId, text);
    },
    incident(id) {
      const row = db.prepare('SELECT state FROM incident_states WHERE incident_id = ?').get(id);
      return row ? JSON.parse(row.state) : null;
    },
    saveIncident(id, state) {
      db.prepare(
        'INSERT INTO incident_states (incident_id, state) VALUES (?, ?) ON CONFLICT(incident_id) DO UPDATE SET state = excluded.state',
      ).run(id, JSON.stringify(state));
    },
    incidents() {
      return Object.fromEntries(
        db
          .prepare('SELECT * FROM incident_states ORDER BY incident_id')
          .all()
          .map((row) => [row.incident_id, JSON.parse(row.state)]),
      );
    },
    reset() {
      db.exec(
        'BEGIN IMMEDIATE; DELETE FROM answers; DELETE FROM notes; DELETE FROM incident_states; DELETE FROM learning_paths; COMMIT;',
      );
    },
    workspace(id) {
      const row = db.prepare('SELECT state FROM workspace_states WHERE task_id = ?').get(id);
      return row ? JSON.parse(row.state) : null;
    },
    workspaces() {
      return Object.fromEntries(
        db
          .prepare('SELECT task_id, state FROM workspace_states ORDER BY task_id')
          .all()
          .map((row) => [row.task_id, JSON.parse(row.state)]),
      );
    },
    saveWorkspace(id, state) {
      db.prepare(
        'INSERT INTO workspace_states (task_id, state) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET state = excluded.state',
      ).run(id, JSON.stringify(state));
    },
    close() {
      if (!closed) {
        closed = true;
        db.close();
      }
    },
  };
}
