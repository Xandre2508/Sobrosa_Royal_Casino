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
        return {
            exec: (sql) => nativeDb.exec(sql),
            prepare: (sql) => nativeDb.prepare(sql),
            close: () => nativeDb.close()
        };
    }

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
        },
        close: () => wasmDb.close()
    };
}

let activeConn = openDatabase(DB_PATH);

function ensureSchema(conn) {
    conn.exec(`
    CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );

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
        provider TEXT NOT NULL CHECK (provider IN ('stripe', 'sandbox', 'manual')),
        provider_session_id TEXT UNIQUE,
        payment_method TEXT NOT NULL,
        payment_reference TEXT UNIQUE,
        sender_info TEXT,
        proof_reference TEXT,
        proof_submitted_at TEXT,
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        promo_code TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'awaiting_proof', 'pending_review', 'completed', 'rejected', 'expired', 'failed')),
        idempotency_key TEXT NOT NULL UNIQUE,
        webhook_event_id TEXT,
        checkout_url TEXT,
        admin_note TEXT,
        reviewed_by INTEGER REFERENCES users(id),
        reviewed_at TEXT,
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
    `);

    // Migração automática caso exista uma BD local anterior sem colunas de pagamento manual
    const cols = conn.prepare('PRAGMA table_info(payment_orders)').all();
    const hasPaymentRef = cols.some((c) => c.name === 'payment_reference');
    if (!hasPaymentRef) {
        conn.exec('PRAGMA foreign_keys = OFF;');
        conn.exec('BEGIN IMMEDIATE;');
        try {
            conn.exec(`
                CREATE TABLE payment_orders_v2 (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    order_uid TEXT NOT NULL UNIQUE,
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    provider TEXT NOT NULL CHECK (provider IN ('stripe', 'sandbox', 'manual')),
                    provider_session_id TEXT UNIQUE,
                    payment_method TEXT NOT NULL,
                    payment_reference TEXT UNIQUE,
                    sender_info TEXT,
                    proof_reference TEXT,
                    proof_submitted_at TEXT,
                    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
                    promo_code TEXT,
                    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'awaiting_proof', 'pending_review', 'completed', 'rejected', 'expired', 'failed')),
                    idempotency_key TEXT NOT NULL UNIQUE,
                    webhook_event_id TEXT,
                    checkout_url TEXT,
                    admin_note TEXT,
                    reviewed_by INTEGER REFERENCES users(id),
                    reviewed_at TEXT,
                    created_at TEXT NOT NULL,
                    completed_at TEXT
                );
                INSERT INTO payment_orders_v2 (
                    id, order_uid, user_id, provider, provider_session_id, payment_method,
                    amount_cents, promo_code, status, idempotency_key, webhook_event_id,
                    checkout_url, created_at, completed_at
                )
                SELECT
                    id, order_uid, user_id, provider, provider_session_id, payment_method,
                    amount_cents, promo_code, status, idempotency_key, webhook_event_id,
                    checkout_url, created_at, completed_at
                FROM payment_orders;
                DROP TABLE payment_orders;
                ALTER TABLE payment_orders_v2 RENAME TO payment_orders;
            `);
            conn.exec('COMMIT;');
        } catch (err) {
            try { conn.exec('ROLLBACK;'); } catch (_) {}
            throw err;
        } finally {
            conn.exec('PRAGMA foreign_keys = ON;');
        }
    }

    conn.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);
    CREATE INDEX IF NOT EXISTS idx_transactions_user ON transactions(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_payment_orders_status ON payment_orders(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_game_rounds_user ON game_rounds(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_game_rounds_active ON game_rounds(user_id, game, status);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
    `);
}

ensureSchema(activeConn);

const db = {
    exec: (sql) => activeConn.exec(sql),
    prepare: (sql) => activeConn.prepare(sql),
    exportSnapshotBuffer: () => {
        if (!IS_VERCEL) {
            try {
                activeConn.exec('PRAGMA wal_checkpoint(TRUNCATE);');
            } catch (_) {
                // Ignorar em modo DELETE
            }
        }
        return fs.readFileSync(DB_PATH);
    },
    replaceWithBuffer: (buffer) => {
        try {
            activeConn.close();
        } catch (_) {
            // Ignorar
        }
        for (const ext of ['-wal', '-shm']) {
            try { fs.unlinkSync(DB_PATH + ext); } catch (_) {}
        }
        fs.writeFileSync(DB_PATH, buffer);
        activeConn = openDatabase(DB_PATH);
        ensureSchema(activeConn);
    }
};

let txDepth = 0;
let mutationCounter = 0;

function markMutated() {
    mutationCounter++;
}

function getMutationCounter() {
    return mutationCounter;
}

function withTransaction(fn) {
    if (txDepth > 0) {
        return fn();
    }
    db.exec('BEGIN IMMEDIATE;');
    txDepth++;
    try {
        const result = fn();
        db.exec('COMMIT;');
        markMutated();
        return result;
    } catch (err) {
        try {
            db.exec('ROLLBACK;');
        } catch (_) {
            // Ignorar
        }
        throw err;
    } finally {
        txDepth--;
    }
}

function getSetting(key, fallback = null) {
    const row = db.prepare('SELECT value_json FROM system_settings WHERE key = ?').get(key);
    if (!row) return fallback;
    try {
        return JSON.parse(row.value_json);
    } catch (_) {
        return fallback;
    }
}

function setSetting(key, value) {
    const nowIso = new Date().toISOString();
    db.prepare(`
        INSERT INTO system_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(key, JSON.stringify(value), nowIso);
    markMutated();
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
    markMutated();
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
    markMutated();
    return txUid;
}

module.exports = {
    db,
    withTransaction,
    getSetting,
    setSetting,
    markMutated,
    getMutationCounter,
    logAudit,
    recordLedgerEntry
};
