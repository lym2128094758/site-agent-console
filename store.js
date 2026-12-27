import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

export const dataDir = resolve(process.env.SITE_AGENT_DATA_DIR || 'data');
mkdirSync(dataDir, { recursive: true });
export const db = new DatabaseSync(resolve(dataDir, 'console.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS actions (id TEXT PRIMARY KEY, definition TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY, actor TEXT NOT NULL, operation TEXT NOT NULL,
    payload TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY, time INTEGER NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL, outcome TEXT NOT NULL, request TEXT
  );
  CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT UNIQUE NOT NULL, scope TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, points INTEGER NOT NULL
  );
`);
export const id = () => randomBytes(12).toString('hex');
export const secret = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');
export const setting = (key, fallback) => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
};
export const put = (key, value) => db.prepare(`
  INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
`).run(key, JSON.stringify(value));

export function seed() {
  if (setting('seeded', false)) return;
  db.exec('BEGIN');
  try {
    const insert = db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?)');
    insert.run('1001', '林晓', 'lin@example.test', 120);
    insert.run('1002', '周宁', 'zhou@example.test', 260);
    insert.run('1003', '陈舟', 'chen@example.test', 45);
    const account = { name: 'accountId', type: 'string', label: '账号 ID', required: true };
    const points = { name: 'points', type: 'integer', label: '积分', required: true, min: 1, max: 1000000 };
    const actions = [
      { id: 'lookup_account', name: '查询账号', description: '按账号 ID 查询资料与积分', method: 'GET', path: '/accounts/{accountId}', params: [account] },
      { id: 'add_points', name: '增加积分', description: '给指定账号增加积分', method: 'POST', path: '/accounts/{accountId}/points', params: [account, points] },
      { id: 'delete_account', name: '删除账号', description: '永久删除指定账号', method: 'DELETE', path: '/accounts/{accountId}', params: [account] }
    ];
    const save = db.prepare('INSERT INTO actions VALUES (?, ?)');
    for (const action of actions) save.run(action.id, JSON.stringify({ ...action, enabled: true, demo: true, revision: id() }));
    put('seeded', true);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
