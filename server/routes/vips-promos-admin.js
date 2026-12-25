'use strict';

const express = require('express');
const { VIP_TIERS, PROMOTIONS } = require('../config');
const { db, withTransaction, logAudit, recordLedgerEntry } = require('../db');
const { getClientIp, requireAuth, requireVerifiedEmail, requireAdmin } = require('../middleware');
const { serializeUser } = require('./auth');

const router = express.Router();

const VIP_ORDER = ['BRONZE', 'PRATA', 'OURO', 'DIAMANTE'];

// ============================================================================
// 1. CLUBE VIP (PROGRESSÃO, UPGRADE COM SALDO & RESGATE DE CASHBACK)
// ============================================================================
router.get('/vip/status', (req, res) => {
    const tiers = VIP_ORDER.map((k) => VIP_TIERS[k]);
    if (!req.user) {
        return res.json({ tiers, currentTier: null });
    }
    return res.json({
        tiers,
        currentTier: req.user.vip_tier,
        totalDepositedCents: req.user.total_deposited_cents,
        cashbackAvailableCents: req.user.cashback_available_cents
    });
});

router.post('/vip/upgrade', requireAuth, requireVerifiedEmail, (req, res) => {
    const targetTier = String(req.body?.tier || '').trim().toUpperCase();
    if (!VIP_TIERS[targetTier]) {
        return res.status(400).json({ error: 'Estatuto VIP inválido.' });
    }

    const currentIdx = VIP_ORDER.indexOf(req.user.vip_tier);
    const targetIdx = VIP_ORDER.indexOf(targetTier);
    if (targetIdx <= currentIdx) {
        return res.status(400).json({ error: `Já possui estatuto ${req.user.vip_tier} ou superior.` });
    }

    const costCents = VIP_TIERS[targetTier].purchaseCostCents;

    try {
        const updatedUser = withTransaction(() => {
            const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
            if (fresh.balance_cents < costCents) {
                const err = new Error(
                    `Saldo real insuficiente para adquirir o estatuto ${VIP_TIERS[targetTier].name} (custo: €${(costCents / 100).toFixed(2)}).`
                );
                err.status = 400;
                throw err;
            }

            const newBal = fresh.balance_cents - costCents;
            const nowIso = new Date().toISOString();

            db.prepare('UPDATE users SET balance_cents = ?, vip_tier = ?, updated_at = ? WHERE id = ?').run(
                newBal,
                targetTier,
                nowIso,
                fresh.id
            );

            recordLedgerEntry({
                userId: fresh.id,
                wallet: 'real',
                type: 'vip_purchase',
                amountCents: -costCents,
                balanceAfterCents: newBal,
                description: `Adesão imediata ao Estatuto VIP ${VIP_TIERS[targetTier].name}`
            });

            logAudit({
                userId: fresh.id,
                eventType: 'VIP_TIER_PURCHASED',
                severity: 'info',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: { from: fresh.vip_tier, to: targetTier, costCents }
            });

            return db.prepare('SELECT * FROM users WHERE id = ?').get(fresh.id);
        });

        return res.json({
            message: `Parabéns! O seu estatuto foi elevado para VIP ${VIP_TIERS[targetTier].name}!`,
            user: serializeUser(updatedUser, req.sessionRecord.csrfToken)
        });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[VIP UPGRADE ERROR]', err);
        return res.status(500).json({ error: 'Erro ao atualizar estatuto VIP.' });
    }
});

router.post('/vip/claim-cashback', requireAuth, requireVerifiedEmail, (req, res) => {
    try {
        const result = withTransaction(() => {
            const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
            if (fresh.cashback_available_cents < 10) {
                const err = new Error('Cashback mínimo para resgate é €0.10.');
                err.status = 400;
                throw err;
            }
            const amount = fresh.cashback_available_cents;
            const newBal = fresh.balance_cents + amount;
            const nowIso = new Date().toISOString();

            db.prepare(`
                UPDATE users
                SET balance_cents = ?, cashback_available_cents = 0, updated_at = ?
                WHERE id = ?
            `).run(newBal, nowIso, fresh.id);

            recordLedgerEntry({
                userId: fresh.id,
                wallet: 'real',
                type: 'cashback',
                amountCents: amount,
                balanceAfterCents: newBal,
                description: `Resgate de Cashback VIP (${fresh.vip_tier})`
            });

            return { amount, user: db.prepare('SELECT * FROM users WHERE id = ?').get(fresh.id) };
        });

        return res.json({
            message: `Cashback VIP de €${(result.amount / 100).toFixed(2)} creditado diretamente no seu saldo real!`,
            user: serializeUser(result.user, req.sessionRecord.csrfToken)
        });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[VIP CASHBACK ERROR]', err);
        return res.status(500).json({ error: 'Erro ao resgatar cashback.' });
    }
});

// ============================================================================
// 2. PROMOÇÕES & BÓNUS
// ============================================================================
router.get('/promotions', (req, res) => {
    const claimedSet = new Set();
    if (req.user) {
        const rows = db.prepare('SELECT promo_code FROM user_promotions WHERE user_id = ?').all(req.user.id);
        rows.forEach((r) => claimedSet.add(r.promo_code));
    }
    const list = Object.values(PROMOTIONS).map((p) => ({
        ...p,
        claimed: claimedSet.has(p.code)
    }));
    return res.json({ promotions: list });
});

router.post('/promotions/claim', requireAuth, requireVerifiedEmail, (req, res) => {
    const code = String(req.body?.promoCode || '').trim().toUpperCase();
    const promo = PROMOTIONS[code];
    if (!promo) {
        return res.status(404).json({ error: 'Código promocional inexistente.' });
    }

    if (promo.matchRate) {
        return res.status(400).json({
            error: `A promoção ${promo.code} é um bónus de depósito. Selecione-a no modal de Depósito para receber o valor extra!`,
            code: 'REQUIRES_DEPOSIT'
        });
    }

    if (promo.requires2FA && !req.user.totp_enabled && !req.user.email_2fa_enabled) {
        return res.status(403).json({
            error: 'Esta oferta exclusiva requer que ative primeiro a Autenticação de 2 Fatores (2FA) na sua conta!',
            code: '2FA_REQUIRED'
        });
    }

    try {
        const updatedUser = withTransaction(() => {
            const exists = db.prepare('SELECT id FROM user_promotions WHERE user_id = ? AND promo_code = ?').get(
                req.user.id,
                promo.code
            );
            if (exists) {
                const err = new Error('Já reivindicou esta promoção anteriormente.');
                err.status = 409;
                throw err;
            }

            const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
            const bonusCents = promo.fixedBonusCents;
            const wageringCents = bonusCents * promo.wageringMultiplier;
            const newBal = fresh.balance_cents + bonusCents;
            const nowIso = new Date().toISOString();

            db.prepare(`
                INSERT INTO user_promotions (user_id, promo_code, bonus_cents, wagering_required_cents, claimed_at)
                VALUES (?, ?, ?, ?, ?)
            `).run(fresh.id, promo.code, bonusCents, wageringCents, nowIso);

            db.prepare(`
                UPDATE users
                SET balance_cents = ?,
                    bonus_locked_cents = bonus_locked_cents + ?,
                    wagering_remaining_cents = wagering_remaining_cents + ?,
                    updated_at = ?
                WHERE id = ?
            `).run(newBal, bonusCents, wageringCents, nowIso, fresh.id);

            recordLedgerEntry({
                userId: fresh.id,
                wallet: 'real',
                type: 'bonus',
                amountCents: bonusCents,
                balanceAfterCents: newBal,
                referenceId: `claim_${fresh.id}_${promo.code}`,
                description: `${promo.title} (${promo.code})`
            });

            logAudit({
                userId: fresh.id,
                eventType: 'PROMOTION_CLAIMED',
                severity: 'info',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: { promoCode: promo.code, bonusCents }
            });

            return db.prepare('SELECT * FROM users WHERE id = ?').get(fresh.id);
        });

        return res.json({
            message: `Bónus de €${(promo.fixedBonusCents / 100).toFixed(2)} (${promo.code}) creditado com sucesso!`,
            user: serializeUser(updatedUser, req.sessionRecord.csrfToken)
        });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[PROMO CLAIM ERROR]', err);
        return res.status(500).json({ error: 'Erro ao reivindicar promoção.' });
    }
});

// ============================================================================
// 3. PAINEL DE ADMINISTRAÇÃO & AUDITORIA DE CIBERSEGURANÇA (RBAC ADMIN)
// ============================================================================
router.get('/admin/overview', requireAuth, requireAdmin, (req, res) => {
    const metrics = db.prepare(`
        SELECT
            COUNT(*) AS total_users,
            SUM(CASE WHEN email_verified = 1 THEN 1 ELSE 0 END) AS verified_users,
            SUM(CASE WHEN totp_enabled = 1 OR email_2fa_enabled = 1 THEN 1 ELSE 0 END) AS mfa_users,
            COALESCE(SUM(balance_cents), 0) AS total_liabilities_cents,
            COALESCE(SUM(total_deposited_cents), 0) AS total_deposits_cents,
            COALESCE(SUM(total_wagered_cents), 0) AS total_wagered_cents,
            COALESCE(SUM(total_won_cents), 0) AS total_won_cents
        FROM users
    `).get();

    const pendingWithdrawals = db.prepare(`
        SELECT w.withdrawal_uid, w.amount_cents, w.iban, w.account_holder, w.status, w.created_at,
               u.email AS user_email, u.uid AS user_uid, u.kyc_status
        FROM withdrawals w
        JOIN users u ON u.id = w.user_id
        WHERE w.status = 'pending'
        ORDER BY w.id ASC
    `).all();

    const recentUsers = db.prepare(`
        SELECT uid, name, email, role, email_verified, kyc_status, totp_enabled, email_2fa_enabled,
               balance_cents, total_deposited_cents, vip_tier, created_at
        FROM users
        ORDER BY id DESC LIMIT 30
    `).all();

    const recentAudits = db.prepare(`
        SELECT a.id, a.event_type, a.severity, a.ip_address, a.details_json, a.created_at,
               u.email AS user_email
        FROM audit_logs a
        LEFT JOIN users u ON u.id = a.user_id
        ORDER BY a.id DESC LIMIT 40
    `).all();

    return res.json({
        metrics: {
            ...metrics,
            houseGgrCents: metrics.total_wagered_cents - metrics.total_won_cents
        },
        pendingWithdrawals,
        recentUsers,
        recentAudits
    });
});

router.post('/admin/withdrawals/:uid/review', requireAuth, requireAdmin, (req, res) => {
    const withdrawalUid = String(req.params.uid || '').trim();
    const action = String(req.body?.action || '').trim().toLowerCase(); // 'approve' | 'reject'
    const note = String(req.body?.note || '').trim().slice(0, 200);

    if (!['approve', 'reject'].includes(action)) {
        return res.status(400).json({ error: 'Ação inválida (use approve ou reject).' });
    }

    try {
        withTransaction(() => {
            const wd = db.prepare('SELECT * FROM withdrawals WHERE withdrawal_uid = ?').get(withdrawalUid);
            if (!wd || wd.status !== 'pending') {
                const err = new Error('Pedido de levantamento não encontrado ou já revisto.');
                err.status = 404;
                throw err;
            }

            const nowIso = new Date().toISOString();
            const newStatus = action === 'approve' ? 'approved' : 'rejected';

            db.prepare(`
                UPDATE withdrawals
                SET status = ?, admin_note = ?, reviewed_by = ?, reviewed_at = ?
                WHERE id = ?
            `).run(newStatus, note || null, req.user.id, nowIso, wd.id);

            if (action === 'approve') {
                db.prepare(`
                    UPDATE users SET total_withdrawn_cents = total_withdrawn_cents + ?, updated_at = ? WHERE id = ?
                `).run(wd.amount_cents, nowIso, wd.user_id);
            } else {
                // Reembolsar atomicamente a carteira do jogador em caso de rejeição
                const targetUser = db.prepare('SELECT balance_cents FROM users WHERE id = ?').get(wd.user_id);
                const refundedBalance = targetUser.balance_cents + wd.amount_cents;
                db.prepare('UPDATE users SET balance_cents = ?, updated_at = ? WHERE id = ?').run(
                    refundedBalance,
                    nowIso,
                    wd.user_id
                );
                recordLedgerEntry({
                    userId: wd.user_id,
                    wallet: 'real',
                    type: 'withdrawal_refund',
                    amountCents: wd.amount_cents,
                    balanceAfterCents: refundedBalance,
                    referenceId: `refund_${wd.withdrawal_uid}`,
                    description: `Estorno de levantamento rejeitado (${note || 'Verificação administrativa'})`
                });
            }

            logAudit({
                userId: req.user.id,
                eventType: action === 'approve' ? 'ADMIN_WITHDRAWAL_APPROVED' : 'ADMIN_WITHDRAWAL_REJECTED',
                severity: 'info',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: { withdrawalUid, targetUserId: wd.user_id, amountCents: wd.amount_cents, note }
            });
        });

        return res.json({
            message: action === 'approve'
                ? 'Levantamento aprovado para transferência bancária SEPA.'
                : 'Levantamento rejeitado e saldo estornado para o jogador.'
        });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[ADMIN WITHDRAW REVIEW ERROR]', err);
        return res.status(500).json({ error: 'Erro ao rever levantamento.' });
    }
});

module.exports = { router };
