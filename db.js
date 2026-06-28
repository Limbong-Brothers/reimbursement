'use strict';

const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const os = require('os');
const bcrypt = require('bcryptjs');

// Target the OS temporary directory for serverless environments
const DATA_DIR = path.join(os.tmpdir(), 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'reimbursement.db');
const db = new DatabaseSync(DB_PATH);

// Pragmas for integrity + sane concurrency on a local server.
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('employee','manager','finance','admin')),
  department    TEXT NOT NULL DEFAULT '',
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS claims (
  id              INTEGER PRIMARY KEY,
  claim_no        TEXT NOT NULL UNIQUE,
  employee_id     INTEGER NOT NULL REFERENCES users(id),
  claimant_name   TEXT NOT NULL,
  expense_date    TEXT NOT NULL,
  department      TEXT NOT NULL,
  bank_name       TEXT NOT NULL,
  recipient_name  TEXT NOT NULL,
  bank_account_no TEXT NOT NULL,
  expense_type    TEXT NOT NULL,
  amount_cents    INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency        TEXT NOT NULL DEFAULT 'IDR',
  description     TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'submitted'
                  CHECK (status IN ('submitted','approved','rejected','paid')),
  manager_id      INTEGER REFERENCES users(id),
  manager_comment TEXT NOT NULL DEFAULT '',
  decided_at      TEXT,
  paid_by         INTEGER REFERENCES users(id),
  paid_at         TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS attachments (
  id            INTEGER PRIMARY KEY,
  claim_id      INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  stored_name   TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type     TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  uploaded_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS claim_history (
  id          INTEGER PRIMARY KEY,
  claim_id    INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  actor_id    INTEGER NOT NULL REFERENCES users(id),
  actor_name  TEXT NOT NULL,
  action      TEXT NOT NULL,
  from_status TEXT,
  to_status   TEXT,
  comment     TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_claims_employee ON claims(employee_id);
CREATE INDEX IF NOT EXISTS idx_claims_status   ON claims(status);
CREATE INDEX IF NOT EXISTS idx_attach_claim    ON attachments(claim_id);
CREATE INDEX IF NOT EXISTS idx_history_claim   ON claim_history(claim_id);
`);

// ---------------------------------------------------------------------------
// Seed default accounts on first run so the app is usable immediately.
// Passwords are read from env if provided, otherwise a known default is used
// and a warning is printed urging the operator to change them.
// ---------------------------------------------------------------------------
function seedDefaults() {
  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (count > 0) return;

  const defaults = [
    { username: 'admin',   pass: process.env.SEED_ADMIN_PASSWORD   || 'admin123',   full_name: 'System Admin',   role: 'admin',    department: 'IT' },
    { username: 'employee',pass: process.env.SEED_EMPLOYEE_PASSWORD || 'employee123',full_name: 'Emma Employee',  role: 'employee', department: 'Marketing' },
    { username: 'manager', pass: process.env.SEED_MANAGER_PASSWORD  || 'manager123', full_name: 'Mark Manager',   role: 'manager',  department: 'Marketing' },
    { username: 'finance', pass: process.env.SEED_FINANCE_PASSWORD  || 'finance123', full_name: 'Fiona Finance',  role: 'finance',  department: 'Finance' },
  ];

  const ins = db.prepare(
    `INSERT INTO users (username, password_hash, full_name, role, department)
     VALUES (?, ?, ?, ?, ?)`
  );
  for (const u of defaults) {
    ins.run(u.username, bcrypt.hashSync(u.pass, 10), u.full_name, u.role, u.department);
  }

  console.log('\n  Seeded default accounts (username / password):');
  for (const u of defaults) console.log(`    - ${u.username.padEnd(9)} / ${u.pass}   [${u.role}]`);
  console.log('  ⚠  Change these in the Admin panel before real use.\n');
}
seedDefaults();

module.exports = { db, DB_PATH, DATA_DIR };
