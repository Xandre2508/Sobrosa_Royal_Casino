'use strict';

const crypto = require('node:crypto');
const rateLimit = require('express-rate-limit');
const { SESSION_COOKIE_NAME, NODE_ENV } = require('./config');
const { db, logAudit } = require('./db');
const { sha256Hex } = require('./crypto-utils');

const IS_TEST = NODE_ENV === 'test';

function getClientIp(req) {
    return req.ip || req.socket?.remoteAddress || 'unknown';
}

function attachSession(req, res, next) {
    req.user = null;
    req.sessionRecord = null;

    const rawToken = req.signedCookies?.[SESSION_COOKIE_NAME];
    if (!rawToken || typeof rawToken !== 'string') {
        return next();
    }

    const tokenHash = sha256Hex(rawToken);
    const nowIso = new Date().toISOString();

    const row = db.prepare(`
        SELECT
            s.id AS session_id,
            s.csrf_token AS session_csrf,
            s.expires_at AS session_expires_at,
            u.*
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?
    `).get(tokenHash);

    if (!row) {
        res.clearCookie(SESSION_COOKIE_NAME);
        return next();
    }

    if (row.session_expires_at <= nowIso) {
        db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
        res.clearCookie(SESSION_COOKIE_NAME);
        return next();
    }

    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowIso, row.session_id);

    req.sessionRecord = {
        id: row.session_id,
        csrfToken: row.session_csrf,
        expiresAt: row.session_expires_at
    };
    req.user = row;
    return next();
}

function requireCsrf(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        return next();
    }
    // Webhook Stripe usa verificação de assinatura HMAC-SHA256 própria no raw body
    if (req.originalUrl.startsWith('/api/webhooks/stripe')) {
        return next();
    }

    // Verificação Origin / Host (compatível com reverse proxy X-Forwarded-Host) contra CSRF cross-origin
    const origin = req.headers.origin;
    const rawHost = req.headers.host;
    const forwardedHost = String(req.headers['x-forwarded-host'] || '')
        .split(',')[0]
        .trim();

    if (origin && origin !== 'null' && (rawHost || forwardedHost)) {
        try {
            const originHost = new URL(origin).host;
            const matchesHost = (rawHost && originHost === rawHost) || (forwardedHost && originHost === forwardedHost);
            if (!matchesHost) {
                logAudit({
                    userId: req.user?.id || null,
                    eventType: 'CSRF_ORIGIN_MISMATCH',
                    severity: 'warn',
                    ip: getClientIp(req),
                    userAgent: req.headers['user-agent'],
                    details: { origin, host: rawHost, forwardedHost, path: req.originalUrl }
                });
                return res.status(403).json({ error: 'Origem do pedido inválida (proteção CSRF).' });
            }
        } catch (_) {
            return res.status(403).json({ error: 'Cabeçalho Origin malformado.' });
        }
    }

    // Se existir sessão autenticada, exigir token X-CSRF-Token sincronizado em tempo constante
    if (req.sessionRecord) {
        const headerToken = String(req.headers['x-csrf-token'] || '');
        const expected = String(req.sessionRecord.csrfToken || '');
        const bufA = Buffer.from(headerToken, 'utf8');
        const bufB = Buffer.from(expected, 'utf8');
        if (!headerToken || bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
            logAudit({
                userId: req.user?.id || null,
                eventType: 'CSRF_TOKEN_INVALID',
                severity: 'warn',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: { path: req.originalUrl }
            });
            return res.status(403).json({
                error: 'Token de segurança CSRF em falta ou inválido. Recarregue a página.',
                code: 'CSRF_INVALID'
            });
        }
    }

    return next();
}

function requireAuth(req, res, next) {
    if (!req.user) {
        return res.status(401).json({
            error: 'Sessão não iniciada. Efetue login para continuar.',
            code: 'UNAUTHENTICATED'
        });
    }
    return next();
}

function requireVerifiedEmail(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: 'Autenticação necessária.', code: 'UNAUTHENTICATED' });
    }
    if (!req.user.email_verified) {
        return res.status(403).json({
            error: 'Necessita de verificar o seu endereço de email antes de realizar operações a dinheiro real.',
            code: 'EMAIL_NOT_VERIFIED'
        });
    }
    return next();
}

function requireNotSelfExcluded(req, res, next) {
    if (req.user?.self_excluded_until) {
        const until = req.user.self_excluded_until;
        if (until === 'PERMANENT' || until > new Date().toISOString()) {
            return res.status(403).json({
                error: until === 'PERMANENT'
                    ? 'Conta em autoexclusão permanente (Jogo Responsável). Depósitos e apostas estão bloqueados.'
                    : `Conta em período de autoexclusão voluntária até ${new Date(until).toLocaleString('pt-PT')}.`,
                code: 'SELF_EXCLUDED'
            });
        }
    }
    return next();
}

function requireAdmin(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: 'Autenticação necessária.', code: 'UNAUTHENTICATED' });
    }
    if (req.user.role !== 'admin') {
        logAudit({
            userId: req.user.id,
            eventType: 'UNAUTHORIZED_ADMIN_ACCESS',
            severity: 'critical',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent'],
            details: { path: req.originalUrl }
        });
        return res.status(403).json({ error: 'Acesso restrito a administradores.', code: 'FORBIDDEN' });
    }
    return next();
}

const authRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: IS_TEST ? 200 : 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        error: 'Demasiadas tentativas de autenticação a partir deste IP. Aguarde 15 minutos.',
        code: 'RATE_LIMITED'
    }
});

const apiRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: IS_TEST ? 1000 : 180,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        error: 'Limite de pedidos excedido. Aguarde alguns segundos.',
        code: 'RATE_LIMITED'
    }
});

module.exports = {
    getClientIp,
    attachSession,
    requireCsrf,
    requireAuth,
    requireVerifiedEmail,
    requireNotSelfExcluded,
    requireAdmin,
    authRateLimiter,
    apiRateLimiter
};
