'use strict';

const crypto = require('node:crypto');
const express = require('express');
const QRCode = require('qrcode');
const {
    IS_PROD,
    ALLOW_DEV_OUTBOX,
    SESSION_COOKIE_NAME,
    SESSION_TTL_MS,
    ADMIN_EMAIL,
    PAYMENT_MODE,
    VIP_TIERS
} = require('../config');
const { db, withTransaction, logAudit } = require('../db');
const {
    hashPassword,
    verifyPassword,
    sha256Hex,
    randomToken,
    randomNumericCode,
    encryptSecret,
    decryptSecret,
    generateTotpSecret,
    buildOtpAuthUri,
    verifyTotpCode,
    generateBackupCodes,
    generateServerSeed
} = require('../crypto-utils');
const { sendVerificationEmail, sendEmail2FACode } = require('../mailer');
const { getClientIp, requireAuth, authRateLimiter } = require('../middleware');

const router = express.Router();

// Hash fictício pré-calculado para mitigar enumeração de utilizadores por timing attack
const DUMMY_PASSWORD_HASH = hashPassword('DummyTimingProtectionPassword123!');

function validateEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    const ok = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(clean) && clean.length <= 160;
    return ok ? clean : null;
}

function validatePasswordStrength(password) {
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
        return 'A palavra-passe deve ter entre 8 e 128 caracteres.';
    }
    if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
        return 'A palavra-passe deve incluir pelo menos uma letra maiúscula, uma minúscula e um número.';
    }
    return null;
}

function validateAdultBirthDate(birthDateStr) {
    if (!birthDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(birthDateStr))) {
        return { ok: false, error: 'Data de nascimento inválida (formato AAAA-MM-DD).' };
    }
    const dob = new Date(`${birthDateStr}T00:00:00Z`);
    if (Number.isNaN(dob.getTime())) {
        return { ok: false, error: 'Data de nascimento inválida.' };
    }
    const now = new Date();
    let age = now.getUTCFullYear() - dob.getUTCFullYear();
    const m = now.getUTCMonth() - dob.getUTCMonth();
    if (m < 0 || (m === 0 && now.getUTCDate() < dob.getUTCDate())) {
        age--;
    }
    if (age < 18) {
        return { ok: false, error: 'Proibido o registo a menores de 18 anos (Lei do Jogo Responsável).' };
    }
    if (age > 120) {
        return { ok: false, error: 'Data de nascimento fora do intervalo permitido.' };
    }
    return { ok: true, age };
}

// Validação algorítmica Módulo 11 de NIF Português
function isValidPortugueseNIF(nif) {
    const clean = String(nif || '').replace(/\s+/g, '');
    if (!/^\d{9}$/.test(clean)) return false;
    if (!['1', '2', '3', '5', '6', '8', '9'].includes(clean[0])) return false;
    let sum = 0;
    for (let i = 0; i < 8; i++) {
        sum += parseInt(clean[i], 10) * (9 - i);
    }
    const mod11 = sum % 11;
    const checkDigit = mod11 < 2 ? 0 : 11 - mod11;
    return checkDigit === parseInt(clean[8], 10);
}

function isValidIBAN(iban) {
    const clean = String(iban || '').toUpperCase().replace(/\s+/g, '');
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(clean)) return false;
    if (clean.startsWith('PT') && clean.length !== 25) return false;
    // Validação ISO 13616 Mod-97
    const rearranged = clean.slice(4) + clean.slice(0, 4);
    let numeric = '';
    for (const ch of rearranged) {
        const code = ch.charCodeAt(0);
        numeric += code >= 65 && code <= 90 ? String(code - 55) : ch;
    }
    let remainder = 0n;
    for (let i = 0; i < numeric.length; i += 9) {
        remainder = BigInt(String(remainder) + numeric.slice(i, i + 9)) % 97n;
    }
    return remainder === 1n;
}

function createSessionAndSetCookie(req, res, userId) {
    const rawSessionToken = randomToken(32);
    const tokenHash = sha256Hex(rawSessionToken);
    const csrfToken = randomToken(24);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    db.prepare(`
        INSERT INTO sessions (user_id, token_hash, csrf_token, ip_address, user_agent, expires_at, created_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        userId,
        tokenHash,
        csrfToken,
        getClientIp(req),
        String(req.headers['user-agent'] || '').slice(0, 300),
        expiresAt,
        now.toISOString(),
        now.toISOString()
    );

    res.cookie(SESSION_COOKIE_NAME, rawSessionToken, {
        httpOnly: true,
        signed: true,
        secure: IS_PROD,
        sameSite: 'lax',
        maxAge: SESSION_TTL_MS,
        path: '/'
    });

    return csrfToken;
}

function serializeUser(user, csrfToken = null) {
    let backupHashes = [];
    try {
        backupHashes = JSON.parse(user.totp_backup_hashes || '[]');
    } catch (_) {
        backupHashes = [];
    }
    const tierInfo = VIP_TIERS[user.vip_tier] || VIP_TIERS.BRONZE;
    return {
        uid: user.uid,
        name: user.name,
        email: user.email,
        birthDate: user.birth_date,
        role: user.role,
        emailVerified: Boolean(user.email_verified),
        kycStatus: user.kyc_status,
        nif: user.nif ? `******${String(user.nif).slice(-3)}` : null,
        iban: user.iban ? `${String(user.iban).slice(0, 4)}••••••••${String(user.iban).slice(-4)}` : null,
        totpEnabled: Boolean(user.totp_enabled),
        email2faEnabled: Boolean(user.email_2fa_enabled),
        backupCodesRemaining: backupHashes.length,
        balanceCents: user.balance_cents,
        balanceEur: (user.balance_cents / 100).toFixed(2),
        demoBalanceCents: user.demo_balance_cents,
        demoBalanceEur: (user.demo_balance_cents / 100).toFixed(2),
        bonusLockedCents: user.bonus_locked_cents,
        wageringRemainingCents: user.wagering_remaining_cents,
        totalDepositedCents: user.total_deposited_cents,
        totalWithdrawnCents: user.total_withdrawn_cents,
        totalWageredCents: user.total_wagered_cents,
        totalWonCents: user.total_won_cents,
        vipTier: user.vip_tier,
        vipInfo: tierInfo,
        cashbackAvailableCents: user.cashback_available_cents,
        dailyDepositLimitCents: user.daily_deposit_limit_cents,
        selfExcludedUntil: user.self_excluded_until,
        provablyFair: {
            serverSeedHash: user.pf_server_seed_hash,
            clientSeed: user.pf_client_seed,
            nonce: user.pf_nonce
        },
        createdAt: user.created_at,
        paymentMode: PAYMENT_MODE,
        csrfToken
    };
}

async function issueEmailVerificationToken(user) {
    const rawToken = randomToken(32);
    const code = randomNumericCode(6);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString();

    // Invalidar tokens de verificação anteriores pendentes
    db.prepare(`
        UPDATE auth_tokens SET consumed_at = ?
        WHERE user_id = ? AND purpose = 'email_verify' AND consumed_at IS NULL
    `).run(now.toISOString(), user.id);

    db.prepare(`
        INSERT INTO auth_tokens (user_id, purpose, token_hash, code_hash, expires_at, created_at)
        VALUES (?, 'email_verify', ?, ?, ?, ?)
    `).run(user.id, sha256Hex(rawToken), sha256Hex(code), expiresAt, now.toISOString());

    const mailRes = await sendVerificationEmail({
        userId: user.id,
        to: user.email,
        name: user.name,
        token: rawToken,
        code
    });

    return { deliveryMode: mailRes.deliveryMode };
}

// --- REGISTO ---
router.post('/register', authRateLimiter, async (req, res) => {
    try {
        const rawName = String(req.body?.name || '').trim().replace(/\s+/g, ' ');
        if (rawName.length < 2 || rawName.length > 80) {
            return res.status(400).json({ error: 'O nome deve ter entre 2 e 80 caracteres.' });
        }
        if (/[<>]/.test(rawName)) {
            logAudit({
                eventType: 'XSS_PAYLOAD_BLOCKED_REGISTER',
                severity: 'warn',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: { attemptedName: rawName.slice(0, 80) }
            });
            return res.status(400).json({ error: 'O nome contém caracteres inválidos (< ou > não permitidos).' });
        }

        const email = validateEmail(req.body?.email);
        if (!email) {
            return res.status(400).json({ error: 'Endereço de email inválido.' });
        }

        const passErr = validatePasswordStrength(req.body?.password);
        if (passErr) {
            return res.status(400).json({ error: passErr });
        }

        const ageCheck = validateAdultBirthDate(req.body?.birthDate);
        if (!ageCheck.ok) {
            return res.status(400).json({ error: ageCheck.error });
        }

        if (req.body?.acceptedTerms !== true) {
            return res.status(400).json({ error: 'Deve aceitar os Termos e Condições e Política de Jogo Responsável (+18).' });
        }

        const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
        if (existing) {
            return res.status(409).json({ error: 'Já existe uma conta registada com este endereço de email.' });
        }

        const uid = 'usr_' + crypto.randomUUID().replace(/-/g, '');
        const passwordHash = hashPassword(req.body.password);
        const { serverSeed, serverSeedHash } = generateServerSeed();
        const clientSeed = randomToken(12);
        const nowIso = new Date().toISOString();

        // Primeiro admin: corresponde ao ADMIN_EMAIL definido em ambiente
        const adminCount = db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'").get().cnt;
        const role = (email === ADMIN_EMAIL || (adminCount === 0 && email === 'admin@sobrosaroyal.pt')) ? 'admin' : 'player';

        const user = withTransaction(() => {
            const info = db.prepare(`
                INSERT INTO users (
                    uid, name, email, password_hash, birth_date, role,
                    balance_cents, demo_balance_cents,
                    pf_server_seed, pf_server_seed_hash, pf_client_seed, pf_nonce,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 0, 100000, ?, ?, ?, 0, ?, ?)
            `).run(
                uid,
                rawName,
                email,
                passwordHash,
                req.body.birthDate,
                role,
                serverSeed,
                serverSeedHash,
                clientSeed,
                nowIso,
                nowIso
            );

            return db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
        });

        const mailInfo = await issueEmailVerificationToken(user);
        const csrfToken = createSessionAndSetCookie(req, res, user.id);

        logAudit({
            userId: user.id,
            eventType: 'USER_REGISTERED',
            severity: 'info',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent'],
            details: { email, role, deliveryMode: mailInfo.deliveryMode }
        });

        return res.status(201).json({
            message: 'Conta criada com sucesso! Enviámos um código de verificação para o seu email.',
            deliveryMode: mailInfo.deliveryMode,
            user: serializeUser(user, csrfToken)
        });
    } catch (err) {
        console.error('[AUTH REGISTER ERROR]', err);
        return res.status(500).json({ error: 'Erro interno ao processar o registo.' });
    }
});

// --- VERIFICAÇÃO DE EMAIL (LINK GET & CÓDIGO POST) ---
router.get('/verify-email', (req, res) => {
    const rawToken = String(req.query?.token || '').trim();
    if (!rawToken) {
        return res.status(400).send('Token de verificação em falta.');
    }
    const nowIso = new Date().toISOString();
    const record = db.prepare(`
        SELECT * FROM auth_tokens
        WHERE token_hash = ? AND purpose = 'email_verify' AND consumed_at IS NULL
    `).get(sha256Hex(rawToken));

    if (!record || record.expires_at <= nowIso) {
        return res.redirect('/InformacoesJogador.html?verify_error=expired');
    }

    withTransaction(() => {
        db.prepare('UPDATE auth_tokens SET consumed_at = ? WHERE id = ?').run(nowIso, record.id);
        db.prepare('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?').run(nowIso, record.user_id);
        logAudit({
            userId: record.user_id,
            eventType: 'EMAIL_VERIFIED_LINK',
            severity: 'info',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent']
        });
    });

    return res.redirect('/InformacoesJogador.html?verified=1');
});

router.post('/verify-email', requireAuth, (req, res) => {
    if (req.user.email_verified) {
        return res.json({ message: 'O seu email já se encontra verificado.', verified: true });
    }
    const code = String(req.body?.code || '').trim().replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) {
        return res.status(400).json({ error: 'Introduza o código numérico de 6 dígitos enviado por email.' });
    }

    const nowIso = new Date().toISOString();
    const record = db.prepare(`
        SELECT * FROM auth_tokens
        WHERE user_id = ? AND purpose = 'email_verify' AND consumed_at IS NULL
        ORDER BY id DESC LIMIT 1
    `).get(req.user.id);

    if (!record || record.expires_at <= nowIso) {
        return res.status(400).json({ error: 'Código expirado. Solicite um novo código de verificação.' });
    }

    if (record.attempts >= 5) {
        db.prepare('UPDATE auth_tokens SET consumed_at = ? WHERE id = ?').run(nowIso, record.id);
        return res.status(429).json({ error: 'Demasiadas tentativas incorretas. Solicite um novo código.' });
    }

    const expectedBuf = Buffer.from(record.code_hash, 'hex');
    const candidateBuf = Buffer.from(sha256Hex(code), 'hex');

    if (!crypto.timingSafeEqual(expectedBuf, candidateBuf)) {
        db.prepare('UPDATE auth_tokens SET attempts = attempts + 1 WHERE id = ?').run(record.id);
        return res.status(400).json({ error: 'Código de verificação incorreto.' });
    }

    withTransaction(() => {
        db.prepare('UPDATE auth_tokens SET consumed_at = ? WHERE id = ?').run(nowIso, record.id);
        db.prepare('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?').run(nowIso, req.user.id);
        logAudit({
            userId: req.user.id,
            eventType: 'EMAIL_VERIFIED_CODE',
            severity: 'info',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent']
        });
    });

    const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({
        message: 'Email verificado com sucesso! Conta ativada para depósitos e jogos reais.',
        verified: true,
        user: serializeUser(updatedUser, req.sessionRecord.csrfToken)
    });
});

router.post('/resend-verification', requireAuth, authRateLimiter, async (req, res) => {
    try {
        if (req.user.email_verified) {
            return res.status(400).json({ error: 'O seu email já está verificado.' });
        }
        const mailInfo = await issueEmailVerificationToken(req.user);
        logAudit({
            userId: req.user.id,
            eventType: 'EMAIL_VERIFICATION_RESENT',
            severity: 'info',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent']
        });
        return res.json({
            message: 'Novo código de verificação enviado para o seu email.',
            deliveryMode: mailInfo.deliveryMode
        });
    } catch (err) {
        console.error('[RESEND VERIFY ERROR]', err);
        return res.status(500).json({ error: 'Erro ao reenviar email de verificação.' });
    }
});

// --- LOGIN + DESAFIO 2FA ---
router.post('/login', authRateLimiter, async (req, res) => {
    try {
        const email = validateEmail(req.body?.email);
        const password = String(req.body?.password || '');
        if (!email || !password) {
            return res.status(400).json({ error: 'Introduza o email e a palavra-passe.' });
        }

        const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
        const now = new Date();
        const nowIso = now.toISOString();

        if (!user) {
            verifyPassword(password, DUMMY_PASSWORD_HASH);
            logAudit({
                eventType: 'LOGIN_FAILED_UNKNOWN_EMAIL',
                severity: 'warn',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: { email }
            });
            return res.status(401).json({ error: 'Credenciais inválidas.' });
        }

        if (user.locked_until && user.locked_until > nowIso) {
            const mins = Math.max(1, Math.ceil((new Date(user.locked_until).getTime() - now.getTime()) / 60000));
            logAudit({
                userId: user.id,
                eventType: 'LOGIN_BLOCKED_LOCKOUT',
                severity: 'warn',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent']
            });
            return res.status(423).json({
                error: `Conta temporariamente bloqueada por segurança após tentativas falhadas. Tente novamente em ${mins} min.`,
                code: 'ACCOUNT_LOCKED'
            });
        }

        const validPass = verifyPassword(password, user.password_hash);
        if (!validPass) {
            const attempts = (user.failed_login_attempts || 0) + 1;
            let lockedUntil = null;
            if (attempts >= 5) {
                lockedUntil = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
            }
            db.prepare(`
                UPDATE users SET failed_login_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?
            `).run(attempts, lockedUntil, nowIso, user.id);

            logAudit({
                userId: user.id,
                eventType: lockedUntil ? 'ACCOUNT_LOCKED_BRUTEFORCE' : 'LOGIN_FAILED_BAD_PASSWORD',
                severity: lockedUntil ? 'critical' : 'warn',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: { attempts }
            });
            return res.status(401).json({ error: 'Credenciais inválidas.' });
        }

        // Reset contador de falhas após palavra-passe válida
        db.prepare('UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?').run(nowIso, user.id);

        // Verificar se 2FA (TOTP ou Email 2FA) está ativo
        if (user.totp_enabled || user.email_2fa_enabled) {
            const challengeRaw = randomToken(32);
            const expiresAt = new Date(now.getTime() + 5 * 60 * 1000).toISOString();
            let emailCodeHash = null;
            let deliveryMode = null;

            if (user.email_2fa_enabled && !user.totp_enabled) {
                const emailCode = randomNumericCode(6);
                emailCodeHash = sha256Hex(emailCode);
                const mailRes = await sendEmail2FACode({
                    userId: user.id,
                    to: user.email,
                    name: user.name,
                    code: emailCode
                });
                deliveryMode = mailRes.deliveryMode;
            }

            db.prepare(`
                INSERT INTO auth_tokens (user_id, purpose, token_hash, code_hash, expires_at, created_at)
                VALUES (?, 'login_2fa', ?, ?, ?, ?)
            `).run(user.id, sha256Hex(challengeRaw), emailCodeHash, expiresAt, nowIso);

            logAudit({
                userId: user.id,
                eventType: 'LOGIN_2FA_CHALLENGE_ISSUED',
                severity: 'info',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent']
            });

            return res.json({
                requires2FA: true,
                challengeToken: challengeRaw,
                deliveryMode,
                methods: {
                    totp: Boolean(user.totp_enabled),
                    backup: Boolean(user.totp_enabled),
                    email: Boolean(user.email_2fa_enabled || user.email_verified)
                },
                maskedEmail: user.email.replace(/^(..)(.*)(@.*)$/, (_, a, b, c) => a + '•'.repeat(Math.min(6, b.length)) + c)
            });
        }

        const csrfToken = createSessionAndSetCookie(req, res, user.id);
        logAudit({
            userId: user.id,
            eventType: 'LOGIN_SUCCESS',
            severity: 'info',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent']
        });

        return res.json({
            requires2FA: false,
            user: serializeUser(user, csrfToken)
        });
    } catch (err) {
        console.error('[LOGIN ERROR]', err);
        return res.status(500).json({ error: 'Erro interno durante a autenticação.' });
    }
});

// Enviar código 2FA por email durante desafio de login
router.post('/2fa/send-email-code', authRateLimiter, async (req, res) => {
    try {
        const challengeToken = String(req.body?.challengeToken || '').trim();
        if (!challengeToken) {
            return res.status(400).json({ error: 'Desafio 2FA inválido.' });
        }
        const nowIso = new Date().toISOString();
        const challenge = db.prepare(`
            SELECT * FROM auth_tokens
            WHERE token_hash = ? AND purpose = 'login_2fa' AND consumed_at IS NULL
        `).get(sha256Hex(challengeToken));

        if (!challenge || challenge.expires_at <= nowIso) {
            return res.status(400).json({ error: 'Sessão de verificação 2FA expirada. Inicie login novamente.' });
        }

        const user = db.prepare('SELECT * FROM users WHERE id = ?').get(challenge.user_id);
        if (!user || (!user.email_2fa_enabled && !user.email_verified)) {
            return res.status(400).json({ error: '2FA por email indisponível para esta conta.' });
        }

        const emailCode = randomNumericCode(6);
        db.prepare('UPDATE auth_tokens SET code_hash = ? WHERE id = ?').run(sha256Hex(emailCode), challenge.id);

        const mailRes = await sendEmail2FACode({
            userId: user.id,
            to: user.email,
            name: user.name,
            code: emailCode
        });

        return res.json({
            message: 'Código de segurança 2FA enviado para o seu email.',
            deliveryMode: mailRes.deliveryMode
        });
    } catch (err) {
        console.error('[SEND EMAIL 2FA ERROR]', err);
        return res.status(500).json({ error: 'Erro ao enviar código 2FA por email.' });
    }
});

// Verificar código 2FA (TOTP, Backup Code ou Email OTP) e concluir login
router.post('/2fa/verify-login', authRateLimiter, (req, res) => {
    const challengeToken = String(req.body?.challengeToken || '').trim();
    const code = String(req.body?.code || '').trim().toUpperCase();
    const method = String(req.body?.method || 'totp').trim().toLowerCase();

    if (!challengeToken || !code) {
        return res.status(400).json({ error: 'Código de autenticação 2FA obrigatório.' });
    }

    const nowIso = new Date().toISOString();
    const challenge = db.prepare(`
        SELECT * FROM auth_tokens
        WHERE token_hash = ? AND purpose = 'login_2fa' AND consumed_at IS NULL
    `).get(sha256Hex(challengeToken));

    if (!challenge || challenge.expires_at <= nowIso) {
        return res.status(400).json({ error: 'Desafio 2FA expirado. Efetue login novamente.' });
    }

    if (challenge.attempts >= 5) {
        db.prepare('UPDATE auth_tokens SET consumed_at = ? WHERE id = ?').run(nowIso, challenge.id);
        logAudit({
            userId: challenge.user_id,
            eventType: 'LOGIN_2FA_MAX_ATTEMPTS',
            severity: 'critical',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent']
        });
        return res.status(429).json({ error: 'Número máximo de tentativas 2FA excedido. Inicie sessão novamente.' });
    }

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(challenge.user_id);
    if (!user) {
        return res.status(400).json({ error: 'Utilizador inválido.' });
    }

    let verified = false;
    let usedStep = null;
    let updatedBackupHashes = null;

    if (method === 'totp' && user.totp_enabled) {
        const secret = decryptSecret(user.totp_secret_enc);
        const check = verifyTotpCode(secret, code, user.last_totp_step);
        verified = check.valid;
        usedStep = check.step;
    } else if (method === 'backup' && user.totp_enabled) {
        const hashes = JSON.parse(user.totp_backup_hashes || '[]');
        const candidateHash = sha256Hex(code);
        const idx = hashes.indexOf(candidateHash);
        if (idx !== -1) {
            verified = true;
            hashes.splice(idx, 1);
            updatedBackupHashes = JSON.stringify(hashes);
        }
    } else if (method === 'email' && challenge.code_hash) {
        const expectedBuf = Buffer.from(challenge.code_hash, 'hex');
        const candidateBuf = Buffer.from(sha256Hex(code), 'hex');
        if (expectedBuf.length === candidateBuf.length && crypto.timingSafeEqual(expectedBuf, candidateBuf)) {
            verified = true;
        }
    }

    if (!verified) {
        db.prepare('UPDATE auth_tokens SET attempts = attempts + 1 WHERE id = ?').run(challenge.id);
        logAudit({
            userId: user.id,
            eventType: 'LOGIN_2FA_FAILED',
            severity: 'warn',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent'],
            details: { method }
        });
        return res.status(401).json({ error: 'Código 2FA inválido ou já utilizado.' });
    }

    withTransaction(() => {
        db.prepare('UPDATE auth_tokens SET consumed_at = ? WHERE id = ?').run(nowIso, challenge.id);
        if (usedStep !== null) {
            db.prepare('UPDATE users SET last_totp_step = ?, updated_at = ? WHERE id = ?').run(usedStep, nowIso, user.id);
        }
        if (updatedBackupHashes !== null) {
            db.prepare('UPDATE users SET totp_backup_hashes = ?, updated_at = ? WHERE id = ?').run(updatedBackupHashes, nowIso, user.id);
        }
    });

    const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    const csrfToken = createSessionAndSetCookie(req, res, freshUser.id);

    logAudit({
        userId: freshUser.id,
        eventType: method === 'backup' ? 'LOGIN_2FA_BACKUP_CODE_USED' : 'LOGIN_2FA_SUCCESS',
        severity: method === 'backup' ? 'warn' : 'info',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'],
        details: { method }
    });

    return res.json({
        message: 'Autenticação de 2 fatores concluída com sucesso.',
        user: serializeUser(freshUser, csrfToken)
    });
});

// --- CONFIGURAÇÃO 2FA TOTP (QR CODE LOCAL + BACKUP CODES) ---
router.post('/2fa/totp/setup', requireAuth, async (req, res) => {
    try {
        if (req.user.totp_enabled) {
            return res.status(400).json({ error: 'A autenticação 2FA por aplicação já está ativa nesta conta.' });
        }
        const secret = generateTotpSecret();
        const otpauthUri = buildOtpAuthUri({
            secret,
            email: req.user.email,
            issuer: 'Sobrosa Royal Casino'
        });

        // Geração 100% local no servidor — o segredo TOTP NUNCA sai para APIs externas!
        const qrCodeDataUrl = await QRCode.toDataURL(otpauthUri, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 220
        });

        db.prepare('UPDATE users SET totp_pending_enc = ?, updated_at = ? WHERE id = ?').run(
            encryptSecret(secret),
            new Date().toISOString(),
            req.user.id
        );

        return res.json({
            qrCodeDataUrl,
            manualKey: secret,
            issuer: 'Sobrosa Royal Casino'
        });
    } catch (err) {
        console.error('[2FA SETUP ERROR]', err);
        return res.status(500).json({ error: 'Erro ao preparar configuração 2FA.' });
    }
});

router.post('/2fa/totp/activate', requireAuth, (req, res) => {
    const code = String(req.body?.code || '').trim();
    if (!req.user.totp_pending_enc) {
        return res.status(400).json({ error: 'Inicie primeiro a geração do código QR 2FA.' });
    }

    const pendingSecret = decryptSecret(req.user.totp_pending_enc);
    const check = verifyTotpCode(pendingSecret, code, req.user.last_totp_step);
    if (!check.valid) {
        return res.status(400).json({ error: 'Código de 6 dígitos incorreto. Verifique a hora do telemóvel e tente novamente.' });
    }

    const { plainCodes, hashes } = generateBackupCodes(8);
    const nowIso = new Date().toISOString();

    withTransaction(() => {
        db.prepare(`
            UPDATE users
            SET totp_enabled = 1,
                totp_secret_enc = ?,
                totp_pending_enc = NULL,
                totp_backup_hashes = ?,
                last_totp_step = ?,
                updated_at = ?
            WHERE id = ?
        `).run(req.user.totp_pending_enc, JSON.stringify(hashes), check.step, nowIso, req.user.id);

        // Revogar todas as outras sessões ativas ao elevar nível de segurança
        db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(req.user.id, req.sessionRecord.id);

        logAudit({
            userId: req.user.id,
            eventType: '2FA_TOTP_ACTIVATED',
            severity: 'info',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent']
        });
    });

    const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({
        message: 'Autenticação de 2 Fatores (TOTP) ativada! Guarde os seus códigos de recuperação num local seguro.',
        backupCodes: plainCodes,
        user: serializeUser(updatedUser, req.sessionRecord.csrfToken)
    });
});

router.post('/2fa/totp/disable', requireAuth, (req, res) => {
    if (!req.user.totp_enabled) {
        return res.status(400).json({ error: 'O 2FA por aplicação não está ativo.' });
    }
    const password = String(req.body?.password || '');
    const code = String(req.body?.code || '').trim().toUpperCase();

    if (!verifyPassword(password, req.user.password_hash)) {
        return res.status(401).json({ error: 'Palavra-passe atual incorreta.' });
    }

    const secret = decryptSecret(req.user.totp_secret_enc);
    const totpCheck = verifyTotpCode(secret, code, req.user.last_totp_step);
    const backupHashes = JSON.parse(req.user.totp_backup_hashes || '[]');
    const isBackup = backupHashes.includes(sha256Hex(code));

    if (!totpCheck.valid && !isBackup) {
        return res.status(401).json({ error: 'Código 2FA ou código de recuperação inválido.' });
    }

    const nowIso = new Date().toISOString();
    db.prepare(`
        UPDATE users
        SET totp_enabled = 0,
            totp_secret_enc = NULL,
            totp_pending_enc = NULL,
            totp_backup_hashes = '[]',
            updated_at = ?
        WHERE id = ?
    `).run(nowIso, req.user.id);

    logAudit({
        userId: req.user.id,
        eventType: '2FA_TOTP_DISABLED',
        severity: 'warn',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent']
    });

    const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({
        message: 'Autenticação 2FA por aplicação desativada.',
        user: serializeUser(updatedUser, req.sessionRecord.csrfToken)
    });
});

router.post('/2fa/email/toggle', requireAuth, (req, res) => {
    if (!req.user.email_verified) {
        return res.status(403).json({ error: 'Verifique primeiro o seu endereço de email para ativar o 2FA por email.' });
    }
    const password = String(req.body?.password || '');
    if (!verifyPassword(password, req.user.password_hash)) {
        return res.status(401).json({ error: 'Palavra-passe atual incorreta.' });
    }
    const enable = Boolean(req.body?.enabled);
    const nowIso = new Date().toISOString();
    db.prepare('UPDATE users SET email_2fa_enabled = ?, updated_at = ? WHERE id = ?').run(enable ? 1 : 0, nowIso, req.user.id);

    logAudit({
        userId: req.user.id,
        eventType: enable ? '2FA_EMAIL_ENABLED' : '2FA_EMAIL_DISABLED',
        severity: enable ? 'info' : 'warn',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent']
    });

    const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({
        message: enable ? '2FA por Email ativado com sucesso.' : '2FA por Email desativado.',
        user: serializeUser(updatedUser, req.sessionRecord.csrfToken)
    });
});

// --- SESSÃO, PERFIL, KYC & JOGO RESPONSÁVEL ---
router.get('/me', (req, res) => {
    if (!req.user) {
        return res.json({ authenticated: false, paymentMode: PAYMENT_MODE });
    }
    return res.json({
        authenticated: true,
        user: serializeUser(req.user, req.sessionRecord.csrfToken)
    });
});

router.post('/logout', requireAuth, (req, res) => {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(req.sessionRecord.id);
    res.clearCookie(SESSION_COOKIE_NAME);
    logAudit({
        userId: req.user.id,
        eventType: 'LOGOUT',
        severity: 'info',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent']
    });
    return res.json({ message: 'Sessão terminada com segurança.' });
});

router.post('/logout-all', requireAuth, (req, res) => {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.user.id);
    res.clearCookie(SESSION_COOKIE_NAME);
    logAudit({
        userId: req.user.id,
        eventType: 'LOGOUT_ALL_SESSIONS',
        severity: 'info',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent']
    });
    return res.json({ message: 'Todas as sessões ativas foram revogadas.' });
});

router.post('/password/change', requireAuth, (req, res) => {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');

    if (!verifyPassword(currentPassword, req.user.password_hash)) {
        return res.status(401).json({ error: 'A palavra-passe atual está incorreta.' });
    }
    const passErr = validatePasswordStrength(newPassword);
    if (passErr) {
        return res.status(400).json({ error: passErr });
    }

    if (req.user.totp_enabled) {
        const totpCode = String(req.body?.totpCode || '');
        const secret = decryptSecret(req.user.totp_secret_enc);
        const check = verifyTotpCode(secret, totpCode, req.user.last_totp_step);
        if (!check.valid) {
            return res.status(401).json({ error: 'Código 2FA obrigatório e válido para alterar a palavra-passe.' });
        }
        db.prepare('UPDATE users SET last_totp_step = ? WHERE id = ?').run(check.step, req.user.id);
    }

    const newHash = hashPassword(newPassword);
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
        newHash,
        new Date().toISOString(),
        req.user.id
    );
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(req.user.id, req.sessionRecord.id);

    logAudit({
        userId: req.user.id,
        eventType: 'PASSWORD_CHANGED',
        severity: 'info',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent']
    });

    return res.json({ message: 'Palavra-passe atualizada com sucesso. Outras sessões foram encerradas.' });
});

router.post('/kyc', requireAuth, (req, res) => {
    if (!req.user.email_verified) {
        return res.status(403).json({ error: 'Verifique primeiro o seu email antes de submeter dados KYC.' });
    }
    const nif = String(req.body?.nif || '').replace(/\s+/g, '');
    const phone = String(req.body?.phone || '').trim();
    const iban = String(req.body?.iban || '').toUpperCase().replace(/\s+/g, '');

    if (!isValidPortugueseNIF(nif)) {
        return res.status(400).json({ error: 'NIF inválido (falhou validação de dígito de controlo Módulo 11).' });
    }
    if (!/^\+?[0-9]{9,15}$/.test(phone.replace(/\s+/g, ''))) {
        return res.status(400).json({ error: 'Número de telemóvel inválido.' });
    }
    if (!isValidIBAN(iban)) {
        return res.status(400).json({ error: 'IBAN inválido (falhou verificação bancária ISO 13616 Mod-97).' });
    }

    const nowIso = new Date().toISOString();
    // Em ambiente com validação automática Mod-11 + Mod-97 + Email Verificado, passa para 'verified' (auditável pelo Admin)
    db.prepare(`
        UPDATE users
        SET nif = ?, phone = ?, iban = ?, kyc_status = 'verified', updated_at = ?
        WHERE id = ?
    `).run(nif, phone, iban, nowIso, req.user.id);

    logAudit({
        userId: req.user.id,
        eventType: 'KYC_VERIFIED',
        severity: 'info',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent']
    });

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({
        message: 'Identidade fiscal (NIF) e conta bancária (IBAN) validadas com sucesso!',
        user: serializeUser(updated, req.sessionRecord.csrfToken)
    });
});

router.post('/responsible-gaming', requireAuth, (req, res) => {
    const dailyLimitEur = req.body?.dailyDepositLimitEur;
    const selfExcludePeriod = req.body?.selfExcludePeriod; // '24h' | '7d' | '30d' | 'permanent'
    const now = new Date();
    const nowIso = now.toISOString();

    if (dailyLimitEur !== undefined) {
        const cents = Math.round(Number(dailyLimitEur) * 100);
        if (!Number.isFinite(cents) || cents < 1000 || cents > 5000000) {
            return res.status(400).json({ error: 'Limite diário de depósito deve situar-se entre €10 e €50.000.' });
        }
        db.prepare('UPDATE users SET daily_deposit_limit_cents = ?, updated_at = ? WHERE id = ?').run(
            cents,
            nowIso,
            req.user.id
        );
        logAudit({
            userId: req.user.id,
            eventType: 'RESPONSIBLE_GAMING_LIMIT_UPDATED',
            severity: 'info',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent'],
            details: { dailyDepositLimitCents: cents }
        });
    }

    if (selfExcludePeriod) {
        let until = null;
        if (selfExcludePeriod === '24h') until = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();
        else if (selfExcludePeriod === '7d') until = new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString();
        else if (selfExcludePeriod === '30d') until = new Date(now.getTime() + 30 * 24 * 3600 * 1000).toISOString();
        else if (selfExcludePeriod === 'permanent') until = 'PERMANENT';
        else return res.status(400).json({ error: 'Período de autoexclusão inválido.' });

        db.prepare('UPDATE users SET self_excluded_until = ?, updated_at = ? WHERE id = ?').run(until, nowIso, req.user.id);
        logAudit({
            userId: req.user.id,
            eventType: 'SELF_EXCLUSION_ACTIVATED',
            severity: 'warn',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent'],
            details: { period: selfExcludePeriod, until }
        });
    }

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({
        message: 'Definições de Jogo Responsável atualizadas.',
        user: serializeUser(updated, req.sessionRecord.csrfToken)
    });
});

// Caixa de Email Local quando SMTP externo não está configurado (desenvolvimento / homologação Vercel)
router.get('/dev-outbox', (req, res) => {
    if (!ALLOW_DEV_OUTBOX) {
        return res.status(404).json({ error: 'Não disponível quando SMTP de produção está ativo.' });
    }
    let targetUserId = req.user?.id || null;
    if (!targetUserId && req.query?.challengeToken) {
        const ch = db.prepare("SELECT user_id FROM auth_tokens WHERE token_hash = ? AND purpose = 'login_2fa' AND consumed_at IS NULL").get(
            sha256Hex(String(req.query.challengeToken))
        );
        targetUserId = ch?.user_id || null;
    }
    if (!targetUserId) {
        return res.status(401).json({ error: 'Sessão necessária para pré-visualizar emails de desenvolvimento.' });
    }

    const emails = db.prepare(`
        SELECT id, to_email, subject, text_body, delivery_mode, created_at
        FROM email_outbox
        WHERE user_id = ?
        ORDER BY id DESC LIMIT 5
    `).all(targetUserId);

    return res.json({ emails });
});

module.exports = {
    router,
    serializeUser,
    isValidIBAN,
    isValidPortugueseNIF
};
