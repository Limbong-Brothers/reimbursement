# Reimbursement Portal

A self-contained local web app for submitting, approving, and processing expense
reimbursement claims. Runs entirely on your own machine or office network — no
cloud, no external services. Data lives in a local SQLite file and uploaded
receipts live in a local folder.

## What it does

- **Employees** submit claims with all required details and attach receipts/files.
- **Managers** review pending claims and **approve** or **reject**. A rejected
  claim is returned to the claimant with the manager's reason; the claimant can
  edit it and resubmit.
- **Finance** sees every claim, marks approved claims as **paid**, and **exports
  to CSV** (opens in Excel).
- **Admin** manages user accounts and roles.

Each claim captures: Name, Date, Department, Bank Name, Recipient Name, Bank
Account No., Type of Expense, Amount, Description, and file attachments — plus a
full history/audit trail of every action.

## Requirements

- **Node.js 22.5 or newer** (uses Node's built-in SQLite — no database to install,
  no native build tools needed). Check with `node --version`.

## Setup

```bash
npm install      # installs express, multer, etc. (pure-JS, no compiler needed)
npm start        # starts the server
```

Then open **http://localhost:3000** in a browser.

To let colleagues on the same office network use it, share your machine's LAN IP,
e.g. `http://192.168.1.42:3000`, and make sure your firewall allows port 3000.

### Change the port

```bash
PORT=8080 npm start
```

## Default accounts (first run)

On first launch the app creates four demo accounts. **Change these before real use**
(sign in as admin → Users, or use the Password button):

| Username   | Password      | Role     |
|------------|---------------|----------|
| `admin`    | `admin123`    | admin    |
| `employee` | `employee123` | employee |
| `manager`  | `manager123`  | manager  |
| `finance`  | `finance123`  | finance  |

You can set your own initial passwords by exporting `SEED_ADMIN_PASSWORD`,
`SEED_MANAGER_PASSWORD`, etc. **before the very first run** (before the database
is created).

## Where data is stored

- `data/reimbursement.db` — the SQLite database (all claims, users, history).
- `uploads/` — uploaded receipt files.
- `data/session.secret` — generated login-session key.

**To back up, copy the `data/` and `uploads/` folders.** Deleting `data/` resets
everything and re-creates the demo accounts on next start.

## Workflow

```
Employee submits ──▶ Pending review ──▶ Manager approves ──▶ Approved ──▶ Finance marks paid ──▶ Paid
                          │
                          └─ Manager rejects (with reason) ──▶ Rejected ──▶ Employee edits & resubmits ──┘
```

## Security notes

- Passwords are hashed (bcrypt); they are never stored in plain text.
- Sessions use an HTTP-only cookie; login persists across restarts.
- File uploads are limited to 10 MB each, 8 per claim, and restricted to common
  document/image types.
- This app serves plain **HTTP** for local use. If you expose it beyond your
  trusted network, put it behind a reverse proxy with HTTPS and set the session
  cookie `secure: true` in `server.js`.

## Tech

Node.js + Express, built-in `node:sqlite`, Multer (uploads), bcryptjs, and a
dependency-free vanilla-JS frontend. No build step.
