import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.mjs';

const keyPath = fileURLToPath(new URL('../.academy/kafka.key', import.meta.url));
const sessionIdleMs = 24 * 60 * 60 * 1000;
const hex64 = /^[0-9a-f]{64}$/u;

// Reject duplicate links instead of relying on the order of Path-scoped cookies.
function linkDigest(req) {
  const links = (req.get('cookie') ?? '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('ea_link='));
  if (links.length !== 1) return null;
  const link = links[0].slice('ea_link='.length);
  return hex64.test(link) ? createHash('sha256').update(link, 'ascii').digest('hex') : null;
}

function readKey(file) {
  try {
    const source = readFileSync(file, 'utf8');
    if (/^[0-9a-f]{64}(?:\r?\n)?$/iu.test(source)) return Buffer.from(source.trim(), 'hex');
  } catch {
    // Standalone installations need no Academy configuration.
  }
  return null;
}

function verifyTicket(ticket, key, sid) {
  if (!sid || ticket.length > 2048) return null;
  const parts = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/u.exec(ticket);
  if (!parts) return null;
  const [, payload, encodedMac] = parts;
  const mac = Buffer.from(encodedMac, 'base64url');
  const expected = createHmac('sha256', key).update(payload, 'ascii').digest();
  if (mac.toString('base64url') !== encodedMac || !timingSafeEqual(mac, expected)) return null;
  try {
    const bytes = Buffer.from(payload, 'base64url');
    if (bytes.toString('base64url') !== payload) return null;
    const claims = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const now = Math.floor(Date.now() / 1000);
    if (
      claims?.v !== 1 ||
      claims.aud !== 'kafka' ||
      typeof claims.sub !== 'string' ||
      !/^[a-f0-9]{32}$/u.test(claims.sub) ||
      typeof claims.name !== 'string' ||
      !claims.name.trim() ||
      claims.name.length > 80 ||
      !Number.isSafeInteger(claims.iat) ||
      !Number.isSafeInteger(claims.exp) ||
      claims.iat > now + 5 ||
      claims.exp <= now ||
      claims.exp - claims.iat !== 120 ||
      claims.sid !== sid
    )
      return null;
    return { id: claims.sub, name: claims.name };
  } catch {
    return null;
  }
}

export function createAcademy({
  dataDir,
  academyKeyFile = process.env.ACADEMY_KEY_FILE || keyPath,
  createProfile,
}) {
  const profiles = new Map();
  const sessions = new Map();
  function open(id, choice) {
    const existing = profiles.get(id);
    if (existing) return { profile: existing, copied: false };
    const dir = join(dataDir, 'academy', id);
    if (!choice && !existsSync(join(dir, 'learning.sqlite'))) return null;
    const store = createStore(dir);
    try {
      const result = store.initializeAcademy(id, choice, dataDir);
      if (!result) return null;
      const profile = createProfile(store, id);
      profiles.set(id, profile);
      return { profile, copied: result.copied };
    } finally {
      if (!profiles.has(id)) store.close();
    }
  }

  function login(req, res) {
    const { ticket, choice } = req.body ?? {};
    if (
      typeof ticket !== 'string' ||
      Object.keys(req.body).some((key) => !['ticket', 'choice'].includes(key)) ||
      (choice !== undefined && choice !== 'copy' && choice !== 'separate')
    )
      return res
        .status(400)
        .json({ error: 'Передайте билет Академии и допустимый выбор профиля.' });
    const key = readKey(academyKeyFile);
    if (!key)
      return res.status(503).json({ error: 'Для входа не настроен ключ Академии для Kafka.' });
    const sid = linkDigest(req);
    const account = verifyTicket(ticket, key, sid);
    if (!account)
      return res.status(401).json({ error: 'Подтвердите вход через Академию ещё раз.' });

    const now = Date.now();
    for (const [link, session] of sessions) {
      if (session.until <= now || (link === sid && session.id !== account.id))
        sessions.delete(link);
    }
    const result = open(account.id, choice);
    if (!result) return res.json({ account, needsChoice: true });
    const token = sessions.get(sid)?.token ?? randomBytes(32).toString('hex');
    sessions.set(sid, { id: account.id, token, until: now + sessionIdleMs });
    res.json({ account, needsChoice: false, token, copied: result.copied });
  }

  function select(req, res, next) {
    const token = req.get('X-Academy-Session');
    if (token === undefined) return next();
    const sid = linkDigest(req);
    const session = sid && sessions.get(sid);
    if (
      !session ||
      session.until <= Date.now() ||
      !hex64.test(token) ||
      !timingSafeEqual(Buffer.from(token, 'ascii'), Buffer.from(session.token, 'ascii'))
    )
      return res.status(401).json({ error: 'Сессия Академии изменилась. Обновите вход.' });
    session.until = Date.now() + sessionIdleMs;
    res.locals.profile = profiles.get(session.id);
    next();
  }

  function close() {
    for (const profile of profiles.values()) profile.store.close();
    profiles.clear();
    sessions.clear();
  }
  return { login, select, close };
}
