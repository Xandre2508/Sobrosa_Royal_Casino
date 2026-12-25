'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DB_PATH, IS_VERCEL } = require('./config');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

function openDatabase(dbFilePath) {
    let DatabaseSync = null;
    try {
        ({ DatabaseSync } = require('node:sqlite'));
    } catch (_) {
        DatabaseSync = null;
    }

    if (DatabaseSync) {
        const nativeDb = new DatabaseSync(dbFilePath);
        nativeDb.exec('PRAGMA busy_timeout = 5000;');
        nativeDb.exec(`PRAGMA journal_mode = ${IS_VERCEL ? 'DELETE' : 'WAL'};`);
        nativeDb.exec('PRAGMA foreign_keys = ON;');
        return nativeDb;
    }

    // Fallback universal WebAssembly (sem compilação nativa) para runtimes Node < 22.5 (ex.: Node 18/20 Serverless)
    const { Database } = require('node-sqlite3-wasm');
    const wasmDb = new Database(dbFilePath);
    wasmDb.exec('PRAGMA foreign_keys = ON;');
    return {
        exec: (sql) => wasmDb.exec(sql),
        prepare: (sql) => {
            const normalize = (args) =>
                args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
            return {
                run: (...args) => wasmDb.run(sql, normalize(args)),
                get: (...args) => wasmDb.get(sql, normalize(args)),
                all: (...args) => wasmDb.all(sql, normalize(args))
            };
        }
    };
}

const db = openDatabase(DB_PATH);

db.exec(`
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    birth_date TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'player' CHECK (role IN ('player', 'admin')),
    email_verified INTEGER NOT NULL DEFAULT 0,
    kyc_status TEXT NOT NULL DEFAULT 'unsubmitted' CHECK (kyc_status IN ('unsubmitted', 'pending', 'verified', 'rejected')),
    nif TEXT,
    phone TEXT,
    iban TEXT,

    totp_enabled INTEGER NOT NULL DEFAULT 0,
    totp_secret_enc TEXT,
    totp_pending_enc TEXT,
    totp_backup_hashes TEXT NOT NULL DEFAULT '[]',
    last_totp_step INTEGER,
    email_2fa_enabled INTEGER NOT NULL DEFAULT 0,

    balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
    demo_balance_cents INTEGER NOT NULL DEFAULT 100000 CHECK (demo_balance_cents >= 0),
    bonus_locked_cents INTEGER NOT NULL DEFAULT 0 CHECK (bonus_locked_cents >= 0),
    wagering_remaining_cents INTEGER NOT NULL DEFAULT 0 CHECK (wagering_remaining_cents >= 0),

    total_deposited_cents INTEGER NOT NULL DEFAULT 0,
    total_withdrawn_cents INTEGER NOT NULL DEFAULT 0,
    total_wagered_cents INTEGER NOT NULL DEFAULT 0,
    total_won_cents INTEGER NOT NULL DEFAULT 0,
    vip_tier TEXT NOT NULL DEFAULT 'BRONZE' CHECK (vip_tier IN ('BRONZE', 'PRATA', 'OURO', 'DIAMANTE')),
    cashback_available_cents INTEGER NOT NULL DEFAULT 0 CHECK (cashback_available_cents >= 0),

    daily_deposit_limit_cents INTEGER NOT NULL DEFAULT 100000,
    self_excluded_until TEXT,

    failed_login_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,

    pf_server_seed TEXT NOT NULL,
    pf_server_seed_hash TEXT NOT NULL,
    pf_client_seed TEXT NOT NULL,
    pf_nonce INTEGER NOT NULL DEFAULT 0,

    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    csrf_token TEXT NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK (purpose IN ('email_verify', 'login_2fa', 'email_2fa_code', 'password_reset')),
    token_hash TEXT NOT NULL UNIQUE,
    code_hash TEXT,
    metadata_json TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tx_uid TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wallet TEXT NOT NULL DEFAULT 'real' CHECK (wallet IN ('real', 'demo')),
    type TEXT NOT NULL CHECK (type IN ('deposit', 'withdrawal_request', 'withdrawal_refund', 'bet', 'payout', 'bonus', 'vip_purchase', 'cashback', 'demo_reset')),
    amount_cents INTEGER NOT NULL,
    balance_after_cents INTEGER NOT NULL,
    reference_id TEXT UNIQUE,
    description TEXT NOT NULL,
    metadata_json TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_uid TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('stripe', 'sandbox')),
    provider_session_id TEXT UNIQUE,
    payment_method TEXT NOT NULL,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    promo_code TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'expired', 'failed')),
    idempotency_key TEXT NOT NULL UNIQUE,
    webhook_event_id TEXT,
    checkout_url TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE TABLE IF NOT EXISTS withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    withdrawal_uid TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    iban TEXT NOT NULL,
    account_holder TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    admin_note TEXT,
    reviewed_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    reviewed_at TEXT
);

CREATE TABLE IF NOT EXISTS game_rounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    round_uid TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wallet TEXT NOT NULL DEFAULT 'real' CHECK (wallet IN ('real', 'demo')),
    game TEXT NOT NULL CHECK (game IN ('crash', 'mines', 'slots', 'roulette')),
    bet_cents INTEGER NOT NULL CHECK (bet_cents > 0),
    payout_cents INTEGER NOT NULL DEFAULT 0 CHECK (payout_cents >= 0),
    multiplier_x100 INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('active', 'won', 'lost', 'cashed_out')),
    state_json TEXT NOT NULL,
    server_seed TEXT NOT NULL,
    server_seed_hash TEXT NOT NULL,
    client_seed TEXT NOT NULL,
    nonce INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    settled_at TEXT
);

CREATE TABLE IF NOT EXISTS user_promotions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    promo_code TEXT NOT NULL,
    bonus_cents INTEGER NOT NULL,
    wagering_required_cents INTEGER NOT NULL,
    claimed_at TEXT NOT NULL,
    UNIQUE(user_id, promo_code)
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    event_type TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warn', 'critical')),
    ip_address TEXT,
    user_agent TEXT,
    details_json TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS email_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    html_body TEXT NOT NULL,
    text_body TEXT NOT NULL,
    delivery_mode TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_transactions_user ON transactions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_game_rounds_user ON game_rounds(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_game_rounds_active ON game_rounds(user_id, game, status);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
`);

let txDepth = 0;

function withTransaction(fn) {
    if (txDepth > 0) {
        return fn();
    }
    db.exec('BEGIN IMMEDIATE;');
    txDepth++;
    try {
        const result = fn();
        db.exec('COMMIT;');
        return result;
    } catch (err) {
        try {
            db.exec('ROLLBACK;');
        } catch (_) {
            // Ignorar erro secundário de rollback
        }
        throw err;
    } finally {
        txDepth--;
    }
}

function logAudit({ userId = null, eventType, severity = 'info', ip = null, userAgent = null, details = {} }) {
    const stmt = db.prepare(`
        INSERT INTO audit_logs (user_id, event_type, severity, ip_address, user_agent, details_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
        userId,
        eventType,
        severity,
        ip ? String(ip).slice(0, 100) : null,
        userAgent ? String(userAgent).slice(0, 300) : null,
        JSON.stringify(details),
        new Date().toISOString()
    );
}

function recordLedgerEntry({
    userId,
    wallet = 'real',
    type,
    amountCents,
    balanceAfterCents,
    referenceId = null,
    description,
    metadata = {}
}) {
    const txUid = 'tx_' + crypto.randomUUID().replace(/-/g, '');
    db.prepare(`
        INSERT INTO transactions (tx_uid, user_id, wallet, type, amount_cents, balance_after_cents, reference_id, description, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        txUid,
        userId,
        wallet,
        type,
        amountCents,
        balanceAfterCents,
        referenceId,
        description,
        JSON.stringify(metadata),
        new Date().toISOString()
    );
    return txUid;
}

module.exports = {
    db,
    withTransaction,
    logAudit,
    recordLedgerEntry
};
