'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { IS_PROD, IS_VERCEL, TOTP_KEY_BUFFER, SESSION_TTL_MS } = require('./config');
const { db, withTransaction } = require('./db');

const VSTATE_COOKIE = 'sobrosa_vstate';
const MAX_DECOMPRESSED_BYTES = 16 * 1024; // Limite estrito anti-zip-bomb (16 KB)

function sealSnapshot(obj) {
    const jsonBuf = Buffer.from(JSON.stringify(obj), 'utf8');
    const compressed = zlib.deflateRawSync(jsonBuf, { level: 6 });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', TOTP_KEY_BUFFER, iv);
    const enc = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, enc]).toString('base64url');
}

function unsealSnapshot(token) {
    if (!token || typeof token !== 'string' || token.length < 40 || token.length > 4096) {
        return null;
    }
    try {
        const raw = Buffer.from(token, 'base64url');
        if (raw.length < 29) return null;
        const iv = raw.subarray(0, 12);
        const tag = raw.subarray(12, 28);
        const enc = raw.subarray(28);
        const decipher = crypto.createDecipheriv('aes-256-gcm', TOTP_KEY_BUFFER, iv);
        decipher.setAuthTag(tag);
        const compressed = Buffer.concat([decipher.update(enc), decipher.final()]);
        const decompressed = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
        return JSON.parse(decompressed.toString('utf8'));
    } catch (_) {
        return null;
    }
}

function writeVercelStateCookie(req, res, { userId, activeSession = true }) {
    if (!IS_VERCEL && process.env.ENABLE_VSTATE_TEST !== '1') return;
    if (!userId || res.headersSent) return;

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!user) return;

    let sessionPart = null;
    if (activeSession) {
        const sess = req.sessionRecord
            ? db.prepare('SELECT token_hash, csrf_token, expires_at FROM sessions WHERE id = ?').get(req.sessionRecord.id)
            : db.prepare('SELECT token_hash, csrf_token, expires_at FROM sessions WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId);
        if (sess) {
            sessionPart = [sess.token_hash, sess.csrf_token, sess.expires_at];
        }
    }

    let pendingVerify = null;
    if (!user.email_verified) {
        const tok = db.prepare(`
            SELECT token_hash, code_hash, expires_at
            FROM auth_tokens
            WHERE user_id = ? AND purpose = 'email_verify' AND consumed_at IS NULL
            ORDER BY id DESC LIMIT 1
        `).get(userId);
        const outbox = db.prepare(`
            SELECT subject, text_body, created_at
            FROM email_outbox
            WHERE user_id = ?
            ORDER BY id DESC LIMIT 1
        `).get(userId);
        if (tok) {
            pendingVerify = {
                th: tok.token_hash,
                ch: tok.code_hash,
                ex: tok.expires_at,
                ob: outbox ? [outbox.subject, outbox.text_body, outbox.created_at] : null
            };
        }
    }

    let pendingLogin2fa = null;
    const ch2fa = db.prepare(`
        SELECT token_hash, code_hash, expires_at
        FROM auth_tokens
        WHERE user_id = ? AND purpose = 'login_2fa' AND consumed_at IS NULL
        ORDER BY id DESC LIMIT 1
    `).get(userId);
    if (ch2fa) {
        const outbox2fa = db.prepare(`
            SELECT subject, text_body, created_at
            FROM email_outbox
            WHERE user_id = ?
            ORDER BY id DESC LIMIT 1
        `).get(userId);
        pendingLogin2fa = {
            th: ch2fa.token_hash,
            ch: ch2fa.code_hash,
            ex: ch2fa.expires_at,
            ob: outbox2fa ? [outbox2fa.subject, outbox2fa.text_body, outbox2fa.created_at] : null
        };
    }

    const payload = {
        v: 1,
        u: {
            uid: user.uid,
            name: user.name,
            email: user.email,
            password_hash: user.password_hash,
            birth_date: user.birth_date,
            role: user.role,
            email_verified: user.email_verified,
            kyc_status: user.kyc_status,
            nif: user.nif,
            phone: user.phone,
            iban: user.iban,
            totp_enabled: user.totp_enabled,
            totp_secret_enc: user.totp_secret_enc,
            totp_pending_enc: user.totp_pending_enc,
            totp_backup_hashes: user.totp_backup_hashes,
            last_totp_step: user.last_totp_step,
            email_2fa_enabled: user.email_2fa_enabled,
            balance_cents: user.balance_cents,
            demo_balance_cents: user.demo_balance_cents,
            bonus_locked_cents: user.bonus_locked_cents,
            wagering_remaining_cents: user.wagering_remaining_cents,
            total_deposited_cents: user.total_deposited_cents,
            total_withdrawn_cents: user.total_withdrawn_cents,
            total_wagered_cents: user.total_wagered_cents,
            total_won_cents: user.total_won_cents,
            vip_tier: user.vip_tier,
            cashback_available_cents: user.cashback_available_cents,
            daily_deposit_limit_cents: user.daily_deposit_limit_cents,
            self_excluded_until: user.self_excluded_until,
            pf_server_seed: user.pf_server_seed,
            pf_server_seed_hash: user.pf_server_seed_hash,
            pf_client_seed: user.pf_client_seed,
            pf_nonce: user.pf_nonce,
            created_at: user.created_at,
            updated_at: user.updated_at
        },
        s: sessionPart,
        pv: pendingVerify,
        p2: pendingLogin2fa
    };

    const sealed = sealSnapshot(payload);
    if (sealed.length <= 3800) {
        res.cookie(VSTATE_COOKIE, sealed, {
            httpOnly: true,
            secure: IS_PROD,
            sameSite: 'lax',
            maxAge: SESSION_TTL_MS * 2,
            path: '/'
        });
    }
}

/**
 * Em cold-starts do Vercel Serverless (onde /tmp começa vazio numa nova instância),
 * restaura de forma transparente a conta/sessão a partir do cookie encriptado AES-256-GCM.
 * Se o utilizador JÁ existir no SQLite desta instância, o SQLite tem sempre prioridade absoluta (anti-replay).
 */
function rehydrateVercelStateIfNeeded(req) {
    if (!IS_VERCEL && process.env.ENABLE_VSTATE_TEST !== '1') return;

    const raw = req.cookies?.[VSTATE_COOKIE];
    if (!raw) return;

    const snap = unsealSnapshot(raw);
    if (!snap || snap.v !== 1 || !snap.u?.uid || !snap.u?.email) return;

    const u = snap.u;
    const nowIso = new Date().toISOString();

    withTransaction(() => {
        let existing = db.prepare('SELECT id FROM users WHERE uid = ? OR email = ?').get(u.uid, u.email);
        let userId = existing?.id || null;

        if (!userId) {
            const info = db.prepare(`
                INSERT INTO users (
                    uid, name, email, password_hash, birth_date, role, email_verified,
                    kyc_status, nif, phone, iban,
                    totp_enabled, totp_secret_enc, totp_pending_enc, totp_backup_hashes, last_totp_step, email_2fa_enabled,
                    balance_cents, demo_balance_cents, bonus_locked_cents, wagering_remaining_cents,
                    total_deposited_cents, total_withdrawn_cents, total_wagered_cents, total_won_cents,
                    vip_tier, cashback_available_cents, daily_deposit_limit_cents, self_excluded_until,
                    pf_server_seed, pf_server_seed_hash, pf_client_seed, pf_nonce,
                    created_at, updated_at
                ) VALUES (
                    ?, ?, ?, ?, ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?, ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?
                )
            `).run(
                u.uid, u.name, u.email, u.password_hash, u.birth_date, u.role || 'player', u.email_verified ? 1 : 0,
                u.kyc_status || 'unsubmitted', u.nif || null, u.phone || null, u.iban || null,
                u.totp_enabled ? 1 : 0, u.totp_secret_enc || null, u.totp_pending_enc || null, u.totp_backup_hashes || '[]', u.last_totp_step ?? null, u.email_2fa_enabled ? 1 : 0,
                u.balance_cents || 0, u.demo_balance_cents ?? 100000, u.bonus_locked_cents || 0, u.wagering_remaining_cents || 0,
                u.total_deposited_cents || 0, u.total_withdrawn_cents || 0, u.total_wagered_cents || 0, u.total_won_cents || 0,
                u.vip_tier || 'BRONZE', u.cashback_available_cents || 0, u.daily_deposit_limit_cents || 100000, u.self_excluded_until || null,
                u.pf_server_seed, u.pf_server_seed_hash, u.pf_client_seed, u.pf_nonce || 0,
                u.created_at || nowIso, u.updated_at || nowIso
            );
            userId = info.lastInsertRowid;
        }

        if (snap.s && Array.isArray(snap.s) && snap.s.length === 3) {
            const [tokenHash, csrfToken, expiresAt] = snap.s;
            if (expiresAt > nowIso) {
                const sessExists = db.prepare('SELECT id FROM sessions WHERE token_hash = ?').get(tokenHash);
                if (!sessExists) {
                    db.prepare(`
                        INSERT INTO sessions (user_id, token_hash, csrf_token, ip_address, user_agent, expires_at, created_at, last_seen_at)
                        VALUES (?, ?, ?, 'rehydrated', 'vercel', ?, ?, ?)
                    `).run(userId, tokenHash, csrfToken, expiresAt, nowIso, nowIso);
                }
            }
        }

        if (snap.pv && snap.pv.th && snap.pv.ex > nowIso) {
            const tokExists = db.prepare('SELECT id FROM auth_tokens WHERE token_hash = ?').get(snap.pv.th);
            if (!tokExists) {
                db.prepare(`
                    INSERT INTO auth_tokens (user_id, purpose, token_hash, code_hash, expires_at, created_at)
                    VALUES (?, 'email_verify', ?, ?, ?, ?)
                `).run(userId, snap.pv.th, snap.pv.ch, snap.pv.ex, nowIso);
                if (snap.pv.ob) {
                    db.prepare(`
                        INSERT INTO email_outbox (user_id, to_email, subject, html_body, text_body, delivery_mode, created_at)
                        VALUES (?, ?, ?, '', ?, 'local_outbox', ?)
                    `).run(userId, u.email, snap.pv.ob[0], snap.pv.ob[1], snap.pv.ob[2]);
                }
            }
        }

        if (snap.p2 && snap.p2.th && snap.p2.ex > nowIso) {
            const tok2Exists = db.prepare('SELECT id FROM auth_tokens WHERE token_hash = ?').get(snap.p2.th);
            if (!tok2Exists) {
                db.prepare(`
                    INSERT INTO auth_tokens (user_id, purpose, token_hash, code_hash, expires_at, created_at)
                    VALUES (?, 'login_2fa', ?, ?, ?, ?)
                `).run(userId, snap.p2.th, snap.p2.ch || null, snap.p2.ex, nowIso);
                if (snap.p2.ob) {
                    db.prepare(`
                        INSERT INTO email_outbox (user_id, to_email, subject, html_body, text_body, delivery_mode, created_at)
                        VALUES (?, ?, ?, '', ?, 'local_outbox', ?)
                    `).run(userId, u.email, snap.p2.ob[0], snap.p2.ob[1], snap.p2.ob[2]);
                }
            }
        }
    });
}

function vercelStateSyncMiddleware(req, res, next) {
    if (!IS_VERCEL && process.env.ENABLE_VSTATE_TEST !== '1') {
        return next();
    }

    rehydrateVercelStateIfNeeded(req);

    const origJson = res.json.bind(res);
    res.json = function (body) {
        try {
            if (!res.headersSent) {
                const isLogout = req.originalUrl.startsWith('/api/auth/logout');
                if (isLogout && req.user?.id) {
                    // Preservar conta encriptada sem sessão ativa para permitir futuro Login após cold-start
                    writeVercelStateCookie(req, res, { userId: req.user.id, activeSession: false });
                } else if (body?.user?.uid) {
                    const row = db.prepare('SELECT id FROM users WHERE uid = ?').get(body.user.uid);
                    if (row) writeVercelStateCookie(req, res, { userId: row.id, activeSession: true });
                } else if (body?.requires2FA && body?.challengeToken) {
                    const { sha256Hex } = require('./crypto-utils');
                    const ch = db.prepare('SELECT user_id FROM auth_tokens WHERE token_hash = ?').get(sha256Hex(body.challengeToken));
                    if (ch) writeVercelStateCookie(req, res, { userId: ch.user_id, activeSession: false });
                } else if (req.user?.id && req.method !== 'GET') {
                    writeVercelStateCookie(req, res, { userId: req.user.id, activeSession: true });
                }
            }
        } catch (e) {
            console.error('[VSTATE SYNC WARN]', e.message);
        }
        return origJson(body);
    };

    return next();
}

module.exports = {
    VSTATE_COOKIE,
    sealSnapshot,
    unsealSnapshot,
    writeVercelStateCookie,
    rehydrateVercelStateIfNeeded,
    vercelStateSyncMiddleware
};
