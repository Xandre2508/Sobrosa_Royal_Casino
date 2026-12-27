'use strict';

const express = require('express');
const { VIP_TIERS, PROMOTIONS, PAYMENT_MODE, IS_VERCEL } = require('../config');
const { db, withTransaction, setSetting, logAudit, recordLedgerEntry } = require('../db');
const { getCloudSyncStatus } = require('../cloud-sync');
const { getClientIp, requireAuth, requireVerifiedEmail, requireAdmin } = require('../middleware');
const { serializeUser, isValidIBAN } = require('./auth');
const { fulfillDepositOrder, getMerchantPaymentSettings } = require('./payments');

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
// 3. PAINEL DE ADMINISTRAÇÃO, CONFIGURAÇÃO MB WAY/IBAN & TESOURARIA (RBAC)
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

    const pendingDeposits = db.prepare(`
        SELECT p.order_uid, p.payment_method, p.payment_reference, p.sender_info, p.proof_reference,
               p.amount_cents, p.promo_code, p.status, p.created_at, p.proof_submitted_at,
               u.name AS user_name, u.email AS user_email, u.uid AS user_uid
        FROM payment_orders p
        JOIN users u ON u.id = p.user_id
        WHERE p.provider = 'manual' AND p.status IN ('pending_review', 'awaiting_proof')
        ORDER BY CASE WHEN p.status = 'pending_review' THEN 0 ELSE 1 END, p.id ASC
    `).all();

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
        paymentMode: PAYMENT_MODE,
        paymentSettings: getMerchantPaymentSettings(),
        cloudStorage: {
            ...getCloudSyncStatus(),
            isVercel: IS_VERCEL
        },
        pendingDeposits,
        pendingWithdrawals,
        recentUsers,
        recentAudits
    });
});

// Guardar Nº MB WAY e IBAN do proprietário do casino
router.post('/admin/payment-settings', requireAuth, requireAdmin, (req, res) => {
    const enabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : true;
    const rawMbway = String(req.body?.mbwayPhone || '').trim();
    const rawIban = String(req.body?.iban || '').toUpperCase().replace(/\s+/g, '');
    const accountHolder = String(req.body?.accountHolder || '').trim().replace(/\s+/g, ' ');
    const bankName = String(req.body?.bankName || '').trim().replace(/\s+/g, ' ');
    const instructions = String(req.body?.instructions || '').trim().replace(/\s+/g, ' ');

    if (!rawMbway && !rawIban) {
        return res.status(400).json({
            error: 'Configure pelo menos um método de recebimento (Nº Telemóvel MB WAY ou IBAN Bancário).'
        });
    }

    if (rawMbway) {
        const cleanPhone = rawMbway.replace(/[\s-]/g, '');
        if (!/^(\+351)?9\d{8}$/.test(cleanPhone) && !/^\+\d{9,15}$/.test(cleanPhone)) {
            return res.status(400).json({
                error: 'Número MB WAY inválido. Use um número móvel português válido (ex.: +351 912 345 678 ou 912345678).'
            });
        }
    }

    if (rawIban && !isValidIBAN(rawIban)) {
        return res.status(400).json({
            error: 'IBAN inválido (falhou verificação bancária ISO 13616 Mod-97).'
        });
    }

    if (accountHolder.length < 2 || accountHolder.length > 80 || /[<>]/.test(accountHolder)) {
        return res.status(400).json({ error: 'Indique o nome do titular da conta (2 a 80 caracteres).' });
    }
    if (bankName.length > 60 || /[<>]/.test(bankName)) {
        return res.status(400).json({ error: 'Nome do banco inválido.' });
    }
    if (instructions.length > 240 || /[<>]/.test(instructions)) {
        return res.status(400).json({ error: 'Instruções adicionais demasiado longas ou com caracteres inválidos.' });
    }

    const settings = {
        enabled,
        mbwayPhone: rawMbway,
        iban: rawIban,
        accountHolder,
        bankName,
        instructions: instructions || 'Coloque obrigatoriamente o Código de Referência na descrição do envio.'
    };

    setSetting('merchant_payment_details', settings);

    logAudit({
        userId: req.user.id,
        eventType: 'ADMIN_PAYMENT_SETTINGS_UPDATED',
        severity: 'info',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'],
        details: {
            enabled,
            hasMbway: Boolean(rawMbway),
            hasIban: Boolean(rawIban),
            accountHolder
        }
    });

    return res.json({
        message: 'Dados de recebimento MB WAY e Transferência Bancária guardados com sucesso!',
        paymentSettings: settings
    });
});

// Aprovar ou Rejeitar Depósito MB WAY / Transferência Bancária no Painel Admin
router.post('/admin/deposits/:orderUid/review', requireAuth, requireAdmin, (req, res) => {
    const orderUid = String(req.params.orderUid || '').trim();
    const action = String(req.body?.action || '').trim().toLowerCase(); // 'approve' | 'reject'
    const note = String(req.body?.note || '').trim().slice(0, 200);

    if (!['approve', 'reject'].includes(action)) {
        return res.status(400).json({ error: 'Ação inválida (use approve ou reject).' });
    }

    const order = db.prepare('SELECT * FROM payment_orders WHERE order_uid = ?').get(orderUid);
    if (!order || order.provider !== 'manual') {
        return res.status(404).json({ error: 'Pedido de depósito manual não encontrado.' });
    }
    if (!['pending_review', 'awaiting_proof'].includes(order.status)) {
        return res.status(400).json({ error: `Este depósito já foi processado anteriormente (${order.status}).` });
    }

    try {
        if (action === 'approve') {
            const result = fulfillDepositOrder(
                order.order_uid,
                `admin_approve_${req.user.id}`,
                req.user.id,
                note || 'Recebimento confirmado pela administração'
            );

            logAudit({
                userId: req.user.id,
                eventType: 'ADMIN_DEPOSIT_APPROVED',
                severity: 'info',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: {
                    orderUid: order.order_uid,
                    paymentReference: order.payment_reference,
                    targetUserId: order.user_id,
                    amountCents: order.amount_cents,
                    bonusCreditedCents: result.bonusCreditedCents || 0
                }
            });

            return res.json({
                message: `Depósito ${order.payment_reference} (€${(order.amount_cents / 100).toFixed(2)}) aprovado e saldo creditado na conta do jogador!`
            });
        }

        const nowIso = new Date().toISOString();
        withTransaction(() => {
            db.prepare(`
                UPDATE payment_orders
                SET status = 'rejected', admin_note = ?, reviewed_by = ?, reviewed_at = ?
                WHERE id = ?
            `).run(note || 'Pagamento não localizado na conta destinatária', req.user.id, nowIso, order.id);

            logAudit({
                userId: req.user.id,
                eventType: 'ADMIN_DEPOSIT_REJECTED',
                severity: 'warn',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: {
                    orderUid: order.order_uid,
                    paymentReference: order.payment_reference,
                    targetUserId: order.user_id,
                    amountCents: order.amount_cents,
                    note
                }
            });
        });

        return res.json({
            message: `Pedido de depósito ${order.payment_reference} rejeitado.`
        });
    } catch (err) {
        console.error('[ADMIN DEPOSIT REVIEW ERROR]', err);
        return res.status(500).json({ error: err.message || 'Erro ao processar revisão de depósito.' });
    }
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
