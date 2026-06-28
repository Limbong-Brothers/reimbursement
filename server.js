'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const { db, DATA_DIR } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// Target the writeable OS temporary directory for serverless runtime compliance
const UPLOAD_DIR = path.join(os.tmpdir(), 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Session secret: persisted to disk so logins survive a server restart.
// ---------------------------------------------------------------------------
const SECRET_FILE = path.join(DATA_DIR, 'session.secret');
let SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  if (fs.existsSync(SECRET_FILE)) {
    SESSION_SECRET = fs.readFileSync(SECRET_FILE, 'utf8');
  } else {
    SESSION_SECRET = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(SECRET_FILE, SESSION_SECRET, { mode: 0o600 });
  }
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: false,            // local HTTP; set true behind HTTPS
    maxAge: 1000 * 60 * 60 * 8 // 8 hours
  }
}));

// ---------------------------------------------------------------------------
// File uploads
// ---------------------------------------------------------------------------
const ALLOWED_MIME = new Set([
  'application/pdf',
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain', 'text/csv'
]);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).slice(0, 12).replace(/[^.\w]/g, '');
    cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024, files: 8 }, // 10 MB each, up to 8 files
  fileFilter: (req, file, cb) => {
    if (ALLOWED_MIME.has(file.mimetype)) return cb(null, true);
    cb(new Error(`File type not allowed: ${file.mimetype}`));
  }
});

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------
function currentUser(req) {
  if (!req.session.userId) return null;
  return db.prepare('SELECT id, username, full_name, role, department, active FROM users WHERE id = ?')
    .get(req.session.userId) || null;
}
function requireAuth(req, res, next) {
  const u = currentUser(req);
  if (!u || !u.active) return res.status(401).json({ error: 'Not signed in' });
  req.user = u;
  next();
}
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'You do not have permission for this action' });
    }
    next();
  };
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------
function parseAmountToCents(input) {
  if (typeof input === 'number') return Math.round(input * 100);
  const cleaned = String(input).replace(/[^0-9.,-]/g, '').replace(/,/g, '');
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100);
}
function nextClaimNo() {
  const year = new Date().getFullYear();
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM claims WHERE claim_no LIKE ?`
  ).get(`RC-${year}-%`);
  return `RC-${year}-${String(row.n + 1).padStart(4, '0')}`;
}
function logHistory(claimId, actor, action, fromStatus, toStatus, comment = '') {
  db.prepare(
    `INSERT INTO claim_history (claim_id, actor_id, actor_name, action, from_status, to_status, comment)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(claimId, actor.id, actor.full_name, action, fromStatus, toStatus, comment);
}
function serializeClaim(row) {
  const attachments = db.prepare(
    `SELECT id, original_name, mime_type, size_bytes, uploaded_at FROM attachments WHERE claim_id = ? ORDER BY id`
  ).all(row.id);
  const history = db.prepare(
    `SELECT actor_name, action, from_status, to_status, comment, created_at FROM claim_history WHERE claim_id = ? ORDER BY id`
  ).all(row.id);
  return {
    id: row.id,
    claim_no: row.claim_no,
    employee_id: row.employee_id,
    claimant_name: row.claimant_name,
    expense_date: row.expense_date,
    department: row.department,
    bank_name: row.bank_name,
    recipient_name: row.recipient_name,
    bank_account_no: row.bank_account_no,
    expense_type: row.expense_type,
    amount: row.amount_cents / 100,
    currency: row.currency,
    description: row.description,
    status: row.status,
    manager_comment: row.manager_comment,
    decided_at: row.decided_at,
    paid_at: row.paid_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    attachments,
    history
  };
}

const REQUIRED_FIELDS = [
  'claimant_name', 'expense_date', 'department', 'bank_name',
  'recipient_name', 'bank_account_no', 'expense_type'
];

// ---------------------------------------------------------------------------
// Auth routes
// ---------------------------------------------------------------------------
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Username and password are required' });
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username).trim());
  if (!user || !user.active || !bcrypt.compareSync(String(password), user.password_hash)) {
    return res.status(401).json({ error: 'Incorrect username or password' });
  }
  req.session.userId = user.id;
  res.json({ user: { id: user.id, username: user.username, full_name: user.full_name, role: user.role, department: user.department } });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  const u = currentUser(req);
  if (!u || !u.active) return res.status(401).json({ error: 'Not signed in' });
  res.json({ user: u });
});

app.post('/api/me/password', requireAuth, (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!new_password || String(new_password).length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters' });
  }
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!bcrypt.compareSync(String(current_password || ''), row.password_hash)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
    .run(bcrypt.hashSync(String(new_password), 10), req.user.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

// List — scoped by role. Employees see their own; manager/finance/admin see all.
app.get('/api/claims', requireAuth, (req, res) => {
  const { status, department, q } = req.query;
  const where = [];
  const params = [];

  if (req.user.role === 'employee') {
    where.push('c.employee_id = ?');
    params.push(req.user.id);
  }
  if (status) { where.push('c.status = ?'); params.push(status); }
  if (department) { where.push('c.department = ?'); params.push(department); }
  if (q) {
    where.push('(c.claim_no LIKE ? OR c.claimant_name LIKE ? OR c.recipient_name LIKE ? OR c.expense_type LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  const sql = `
    SELECT c.* FROM claims c
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY c.created_at DESC, c.id DESC`;
  const rows = db.prepare(sql).all(...params);
  res.json({ claims: rows.map(serializeClaim) });
});

// Summary counts for dashboard cards.
app.get('/api/claims/summary', requireAuth, (req, res) => {
  const scope = req.user.role === 'employee' ? 'WHERE employee_id = ?' : '';
  const params = req.user.role === 'employee' ? [req.user.id] : [];
  const rows = db.prepare(
    `SELECT status, COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS total
     FROM claims ${scope} GROUP BY status`
  ).all(...params);
  const summary = { submitted: 0, approved: 0, rejected: 0, paid: 0, total_amount: 0 };
  for (const r of rows) {
    summary[r.status] = r.n;
    summary.total_amount += r.total / 100;
  }
  res.json({ summary });
});

function loadClaimOr404(req, res) {
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id);
  if (!row) { res.status(404).json({ error: 'Claim not found' }); return null; }
  return row;
}

app.get('/api/claims/:id', requireAuth, (req, res) => {
  const row = loadClaimOr404(req, res);
  if (!row) return;
  if (req.user.role === 'employee' && row.employee_id !== req.user.id) {
    return res.status(403).json({ error: 'You can only view your own claims' });
  }
  res.json({ claim: serializeClaim(row) });
});

// Create a claim (employee or admin).
app.post('/api/claims', requireAuth, requireRole('employee', 'admin', 'manager', 'finance'),
  upload.array('files', 8), (req, res) => {
  try {
    const b = req.body || {};
    for (const f of REQUIRED_FIELDS) {
      if (!b[f] || !String(b[f]).trim()) {
        cleanupUploads(req.files);
        return res.status(400).json({ error: `Missing required field: ${f}` });
      }
    }
    const cents = parseAmountToCents(b.amount);
    if (cents === null || cents <= 0) {
      cleanupUploads(req.files);
      return res.status(400).json({ error: 'Amount must be a positive number' });
    }

    const claimNo = nextClaimNo();
    const info = db.prepare(`
      INSERT INTO claims
        (claim_no, employee_id, claimant_name, expense_date, department, bank_name,
         recipient_name, bank_account_no, expense_type, amount_cents, currency, description, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted')
    `).run(
      claimNo, req.user.id, String(b.claimant_name).trim(), String(b.expense_date).trim(),
      String(b.department).trim(), String(b.bank_name).trim(), String(b.recipient_name).trim(),
      String(b.bank_account_no).trim(), String(b.expense_type).trim(), cents,
      String(b.currency || 'IDR').trim().slice(0, 8), String(b.description || '').trim()
    );
    const claimId = info.lastInsertRowid;

    for (const file of req.files || []) {
      db.prepare(`INSERT INTO attachments (claim_id, stored_name, original_name, mime_type, size_bytes)
                  VALUES (?, ?, ?, ?, ?)`)
        .run(claimId, file.filename, file.originalname, file.mimetype, file.size);
    }
    logHistory(claimId, req.user, 'submitted', null, 'submitted', '');
    const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(claimId);
    res.status(201).json({ claim: serializeClaim(row) });
  } catch (err) {
    cleanupUploads(req.files);
    res.status(400).json({ error: err.message });
  }
});

// Edit + resubmit a rejected claim (owner only).
app.put('/api/claims/:id', requireAuth, upload.array('files', 8), (req, res) => {
  const row = loadClaimOr404(req, res);
  if (!row) return cleanupUploads(req.files);
  if (row.employee_id !== req.user.id && req.user.role !== 'admin') {
    cleanupUploads(req.files);
    return res.status(403).json({ error: 'You can only edit your own claims' });
  }
  if (row.status !== 'rejected') {
    cleanupUploads(req.files);
    return res.status(409).json({ error: 'Only rejected claims can be edited and resubmitted' });
  }
  try {
    const b = req.body || {};
    for (const f of REQUIRED_FIELDS) {
      if (!b[f] || !String(b[f]).trim()) {
        cleanupUploads(req.files);
        return res.status(400).json({ error: `Missing required field: ${f}` });
      }
    }
    const cents = parseAmountToCents(b.amount);
    if (cents === null || cents <= 0) {
      cleanupUploads(req.files);
      return res.status(400).json({ error: 'Amount must be a positive number' });
    }
    db.prepare(`
      UPDATE claims SET
        claimant_name = ?, expense_date = ?, department = ?, bank_name = ?,
        recipient_name = ?, bank_account_no = ?, expense_type = ?, amount_cents = ?,
        currency = ?, description = ?, status = 'submitted', manager_comment = '',
        manager_id = NULL, decided_at = NULL, updated_at = datetime('now')
      WHERE id = ?
    `).run(
      String(b.claimant_name).trim(), String(b.expense_date).trim(), String(b.department).trim(),
      String(b.bank_name).trim(), String(b.recipient_name).trim(), String(b.bank_account_no).trim(),
      String(b.expense_type).trim(), cents, String(b.currency || row.currency).trim().slice(0, 8),
      String(b.description || '').trim(), row.id
    );
    for (const file of req.files || []) {
      db.prepare(`INSERT INTO attachments (claim_id, stored_name, original_name, mime_type, size_bytes)
                  VALUES (?, ?, ?, ?, ?)`)
        .run(row.id, file.filename, file.originalname, file.mimetype, file.size);
    }
    logHistory(row.id, req.user, 'resubmitted', 'rejected', 'submitted', String(b.resubmit_note || '').trim());
    const updated = db.prepare('SELECT * FROM claims WHERE id = ?').get(row.id);
    res.json({ claim: serializeClaim(updated) });
  } catch (err) {
    cleanupUploads(req.files);
    res.status(400).json({ error: err.message });
  }
});

// Manager approves.
app.post('/api/claims/:id/approve', requireAuth, requireRole('manager', 'admin'), (req, res) => {
  const row = loadClaimOr404(req, res);
  if (!row) return;
  if (row.status !== 'submitted') {
    return res.status(409).json({ error: `Cannot approve a claim that is "${row.status}"` });
  }
  db.prepare(`UPDATE claims SET status='approved', manager_id=?, manager_comment=?, decided_at=datetime('now'), updated_at=datetime('now') WHERE id=?`)
    .run(req.user.id, String((req.body && req.body.comment) || '').trim(), row.id);
  logHistory(row.id, req.user, 'approved', 'submitted', 'approved', String((req.body && req.body.comment) || '').trim());
  res.json({ claim: serializeClaim(db.prepare('SELECT * FROM claims WHERE id=?').get(row.id)) });
});

// Manager rejects -> returns to employee.
app.post('/api/claims/:id/reject', requireAuth, requireRole('manager', 'admin'), (req, res) => {
  const row = loadClaimOr404(req, res);
  if (!row) return;
  const comment = String((req.body && req.body.comment) || '').trim();
  if (!comment) return res.status(400).json({ error: 'A reason is required when rejecting a claim' });
  if (row.status !== 'submitted') {
    return res.status(409).json({ error: `Cannot reject a claim that is "${row.status}"` });
  }
  db.prepare(`UPDATE claims SET status='rejected', manager_id=?, manager_comment=?, decided_at=datetime('now'), updated_at=datetime('now') WHERE id=?`)
    .run(req.user.id, comment, row.id);
  logHistory(row.id, req.user, 'rejected', 'submitted', 'rejected', comment);
  res.json({ claim: serializeClaim(db.prepare('SELECT * FROM claims WHERE id=?').get(row.id)) });
});

// Finance marks an approved claim as paid.
app.post('/api/claims/:id/mark-paid', requireAuth, requireRole('finance', 'admin'), (req, res) => {
  const row = loadClaimOr404(req, res);
  if (!row) return;
  if (row.status !== 'approved') {
    return res.status(409).json({ error: 'Only approved claims can be marked as paid' });
  }
  db.prepare(`UPDATE claims SET status='paid', paid_by=?, paid_at=datetime('now'), updated_at=datetime('now') WHERE id=?`)
    .run(req.user.id, row.id);
  logHistory(row.id, req.user, 'marked paid', 'approved', 'paid', String((req.body && req.body.comment) || '').trim());
  res.json({ claim: serializeClaim(db.prepare('SELECT * FROM claims WHERE id=?').get(row.id)) });
});

// Download an attachment (access scoped like the parent claim).
app.get('/api/claims/:id/attachments/:attId', requireAuth, (req, res) => {
  const row = loadClaimOr404(req, res);
  if (!row) return;
  if (req.user.role === 'employee' && row.employee_id !== req.user.id) {
    return res.status(403).json({ error: 'You can only view your own attachments' });
  }
  const att = db.prepare('SELECT * FROM attachments WHERE id = ? AND claim_id = ?').get(req.params.attId, row.id);
  if (!att) return res.status(404).json({ error: 'Attachment not found' });
  const filePath = path.join(UPLOAD_DIR, att.stored_name);
  if (!fs.existsSync(filePath)) return res.status(410).json({ error: 'File is missing from storage' });
  res.setHeader('Content-Type', att.mime_type);
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(att.original_name)}"`);
  fs.createReadStream(filePath).pipe(res);
});

// ---------------------------------------------------------------------------
// Finance export (CSV)
// ---------------------------------------------------------------------------
function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
app.get('/api/export.csv', requireAuth, requireRole('finance', 'admin'), (req, res) => {
  const { status, department, from, to } = req.query;
  const where = [];
  const params = [];
  if (status) { where.push('status = ?'); params.push(status); }
  if (department) { where.push('department = ?'); params.push(department); }
  if (from) { where.push('expense_date >= ?'); params.push(from); }
  if (to) { where.push('expense_date <= ?'); params.push(to); }
  const rows = db.prepare(
    `SELECT c.*, u.username AS employee_username FROM claims c JOIN users u ON u.id = c.employee_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY c.created_at`
  ).all(...params);

  const headers = ['Claim No', 'Submitted By', 'Claimant Name', 'Expense Date', 'Department',
    'Bank Name', 'Recipient Name', 'Bank Account No', 'Expense Type', 'Amount', 'Currency',
    'Description', 'Status', 'Manager Comment', 'Decided At', 'Paid At', 'Created At'];
  const lines = [headers.map(csvCell).join(',')];
  for (const r of rows) {
    lines.push([
      r.claim_no, r.employee_username, r.claimant_name, r.expense_date, r.department,
      r.bank_name, r.recipient_name, r.bank_account_no, r.expense_type,
      (r.amount_cents / 100).toFixed(2), r.currency, r.description, r.status,
      r.manager_comment, r.decided_at, r.paid_at, r.created_at
    ].map(csvCell).join(','));
  }
  const csv = '\uFEFF' + lines.join('\r\n'); // BOM so Excel reads UTF-8
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="reimbursements-${new Date().toISOString().slice(0,10)}.csv"`);
  res.send(csv);
});

// ---------------------------------------------------------------------------
// Admin: user management
// ---------------------------------------------------------------------------
app.get('/api/users', requireAuth, requireRole('admin'), (req, res) => {
  const rows = db.prepare('SELECT id, username, full_name, role, department, active, created_at FROM users ORDER BY id').all();
  res.json({ users: rows });
});
app.post('/api/users', requireAuth, requireRole('admin'), (req, res) => {
  const { username, password, full_name, role, department } = req.body || {};
  if (!username || !password || !full_name || !role) {
    return res.status(400).json({ error: 'username, password, full_name and role are required' });
  }
  if (!['employee', 'manager', 'finance', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const exists = db.prepare('SELECT 1 FROM users WHERE username = ?').get(String(username).trim());
  if (exists) return res.status(409).json({ error: 'Username already exists' });
  const info = db.prepare(
    `INSERT INTO users (username, password_hash, full_name, role, department) VALUES (?, ?, ?, ?, ?)`
  ).run(String(username).trim(), bcrypt.hashSync(String(password), 10), String(full_name).trim(), role, String(department || '').trim());
  res.status(201).json({ id: info.lastInsertRowid });
});
app.put('/api/users/:id', requireAuth, requireRole('admin'), (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'User not found' });
  const { full_name, role, department, active, password } = req.body || {};
  if (role && !['employee', 'manager', 'finance', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }
  db.prepare(`UPDATE users SET full_name = ?, role = ?, department = ?, active = ? WHERE id = ?`).run(
    full_name != null ? String(full_name).trim() : u.full_name,
    role || u.role,
    department != null ? String(department).trim() : u.department,
    active != null ? (active ? 1 : 0) : u.active,
    u.id
  );
  if (password) {
    if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(String(password), 10), u.id);
  }
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Static frontend + error handling
// ---------------------------------------------------------------------------
app.use(express.static(path.join(__dirname, 'public')));

function cleanupUploads(files) {
  for (const f of files || []) {
    fs.promises.unlink(path.join(UPLOAD_DIR, f.filename)).catch(() => {});
  }
}

// Multer / generic error handler.
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }
  if (err) return res.status(400).json({ error: err.message || 'Request failed' });
  next();
});

app.listen(PORT, HOST, () => {
  console.log(`\n  Reimbursement portal running:`);
  console.log(`    Local:   http://localhost:${PORT}`);
  console.log(`    Network: http://<your-LAN-ip>:${PORT}  (others on your network)\n`);
});