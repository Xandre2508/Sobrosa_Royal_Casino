'use strict';

const crypto = require('node:crypto');
const express = require('express');
const Stripe = require('stripe');
const {
    APP_BASE_URL,
    PAYMENT_MODE,
    MERCHANT_DEFAULTS,
    STRIPE_SECRET_KEY,
    STRIPE_PUBLISHABLE_KEY,
    STRIPE_WEBHOOK_SECRET,
    VIP_TIERS,
    PROMOTIONS
} = require('../config');
const { db, withTransaction, getSetting, logAudit, recordLedgerEntry, markMutated } = require('../db');
const { decryptSecret, verifyTotpCode } = require('../crypto-utils');
const {
    getClientIp,
    requireAuth,
    requireVerifiedEmail,
    requireNotSelfExcluded
} = require('../middleware');
const { serializeUser, isValidIBAN } = require('./auth');

const router = express.Router();

const stripeClient = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;

const VIP_ORDER = ['BRONZE', 'PRATA', 'OURO', 'DIAMANTE'];

function getMerchantPaymentSettings() {
    const saved = getSetting('merchant_payment_details', null) || {};
    return {
        enabled: saved.enabled !== undefined ? Boolean(saved.enabled) : MERCHANT_DEFAULTS.enabled,
        mbwayPhone: String(saved.mbwayPhone ?? MERCHANT_DEFAULTS.mbwayPhone ?? '').trim(),
        iban: String(saved.iban ?? MERCHANT_DEFAULTS.iban ?? '').trim().toUpperCase().replace(/\s+/g, ''),
        accountHolder: String(saved.accountHolder ?? MERCHANT_DEFAULTS.accountHolder ?? '').trim(),
        bankName: String(saved.bankName ?? MERCHANT_DEFAULTS.bankName ?? '').trim(),
        instructions: String(saved.instructions ?? MERCHANT_DEFAULTS.instructions ?? '').trim()
    };
}

function formatIbanDisplay(iban) {
    return String(iban || '').replace(/(.{4})/g, '$1 ').trim();
}

function generateDepositReference() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 10; attempt++) {
        let code = 'SRC-';
        for (let i = 0; i < 6; i++) {
            code += alphabet[crypto.randomInt(0, alphabet.length)];
        }
        const exists = db.prepare('SELECT id FROM payment_orders WHERE payment_reference = ?').get(code);
        if (!exists) return code;
    }
    return 'SRC-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

function computeAutoVipTier(currentTier, totalDepositedCents) {
    let bestIdx = VIP_ORDER.indexOf(currentTier);
    if (bestIdx === -1) bestIdx = 0;

    for (let i = VIP_ORDER.length - 1; i >= 0; i--) {
        const tierKey = VIP_ORDER[i];
        if (totalDepositedCents >= VIP_TIERS[tierKey].minDepositedCents) {
            if (i > bestIdx) bestIdx = i;
            break;
        }
    }
    return VIP_ORDER[bestIdx];
}

/**
 * Liquida uma ordem de depósito (Stripe, Sandbox ou Aprovação Manual Admin MB WAY/IBAN)
 * de forma 100% atómica e idempotente.
 */
function fulfillDepositOrder(orderUid, webhookEventId = null, reviewerAdminId = null, adminNote = null) {
    return withTransaction(() => {
        const order = db.prepare('SELECT * FROM payment_orders WHERE order_uid = ?').get(orderUid);
        if (!order) {
            throw new Error(`Ordem de pagamento ${orderUid} não encontrada.`);
        }
        if (order.status === 'completed') {
            const existingUser = db.prepare('SELECT * FROM users WHERE id = ?').get(order.user_id);
            return { alreadyCompleted: true, order, user: existingUser };
        }
        if (!['pending', 'awaiting_proof', 'pending_review'].includes(order.status)) {
            throw new Error(`Ordem ${orderUid} encontra-se num estado não processável (${order.status}).`);
        }

        const nowIso = new Date().toISOString();
        const user = db.prepare('SELECT * FROM users WHERE id = ?').get(order.user_id);
        if (!user) {
            throw new Error('Utilizador associado à ordem não existe.');
        }

        let newBalance = user.balance_cents + order.amount_cents;
        const newTotalDeposited = user.total_deposited_cents + order.amount_cents;
        const newVipTier = computeAutoVipTier(user.vip_tier, newTotalDeposited);

        db.prepare(`
            UPDATE payment_orders
            SET status = 'completed',
                webhook_event_id = COALESCE(?, webhook_event_id),
                reviewed_by = COALESCE(?, reviewed_by),
                reviewed_at = CASE WHEN ? IS NOT NULL THEN ? ELSE reviewed_at END,
                admin_note = COALESCE(?, admin_note),
                completed_at = ?
            WHERE id = ?
        `).run(
            webhookEventId,
            reviewerAdminId,
            reviewerAdminId,
            nowIso,
            adminNote,
            nowIso,
            order.id
        );

        const methodLabel = order.payment_method === 'bank_transfer'
            ? 'TRANSFERÊNCIA BANCÁRIA IBAN'
            : order.payment_method.toUpperCase();
        const refSuffix = order.payment_reference ? ` [${order.payment_reference}]` : '';

        recordLedgerEntry({
            userId: user.id,
            wallet: 'real',
            type: 'deposit',
            amountCents: order.amount_cents,
            balanceAfterCents: newBalance,
            referenceId: `dep_${order.order_uid}`,
            description: `Depósito Confirmado (${methodLabel})${refSuffix}`,
            metadata: {
                orderUid: order.order_uid,
                provider: order.provider,
                paymentReference: order.payment_reference || null
            }
        });

        let bonusCreditedCents = 0;
        let wageringAddedCents = 0;

        if (order.promo_code && PROMOTIONS[order.promo_code]) {
            const promo = PROMOTIONS[order.promo_code];
            const alreadyUsed = db.prepare('SELECT id FROM user_promotions WHERE user_id = ? AND promo_code = ?').get(
                user.id,
                promo.code
            );
            if (!alreadyUsed && promo.matchRate && order.amount_cents >= (promo.minDepositCents || 0)) {
                bonusCreditedCents = Math.min(promo.maxBonusCents, Math.round(order.amount_cents * promo.matchRate));
                wageringAddedCents = bonusCreditedCents * promo.wageringMultiplier;
                newBalance += bonusCreditedCents;

                db.prepare(`
                    INSERT INTO user_promotions (user_id, promo_code, bonus_cents, wagering_required_cents, claimed_at)
                    VALUES (?, ?, ?, ?, ?)
                `).run(user.id, promo.code, bonusCreditedCents, wageringAddedCents, nowIso);

                recordLedgerEntry({
                    userId: user.id,
                    wallet: 'real',
                    type: 'bonus',
                    amountCents: bonusCreditedCents,
                    balanceAfterCents: newBalance,
                    referenceId: `promo_${order.order_uid}_${promo.code}`,
                    description: `${promo.title} (${promo.code})`,
                    metadata: { promoCode: promo.code, wageringAddedCents }
                });
            }
        }

        db.prepare(`
            UPDATE users
            SET balance_cents = ?,
                total_deposited_cents = ?,
                vip_tier = ?,
                bonus_locked_cents = bonus_locked_cents + ?,
                wagering_remaining_cents = wagering_remaining_cents + ?,
                updated_at = ?
            WHERE id = ?
        `).run(
            newBalance,
            newTotalDeposited,
            newVipTier,
            bonusCreditedCents,
            wageringAddedCents,
            nowIso,
            user.id
        );

        logAudit({
            userId: user.id,
            eventType: 'DEPOSIT_COMPLETED',
            severity: 'info',
            details: {
                orderUid: order.order_uid,
                provider: order.provider,
                paymentReference: order.payment_reference || null,
                amountCents: order.amount_cents,
                bonusCreditedCents,
                newVipTier,
                reviewerAdminId
            }
        });

        const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
        const updatedOrder = db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(order.id);
        return { alreadyCompleted: false, order: updatedOrder, user: updatedUser, bonusCreditedCents };
    });
}

// Configuração pública da gateway / métodos de pagamento
router.get('/config', (req, res) => {
    const merchant = getMerchantPaymentSettings();
    const supportedMethods = PAYMENT_MODE === 'manual'
        ? [
            { id: 'mb_way', label: 'MB WAY Direto', configured: Boolean(merchant.mbwayPhone) },
            { id: 'bank_transfer', label: 'Transferência Bancária (IBAN)', configured: Boolean(merchant.iban) }
        ]
        : [
            { id: 'mb_way', label: 'MB WAY (Pagamento Instantâneo)', configured: true },
            { id: 'multibanco', label: 'Referência Multibanco', configured: true },
            { id: 'card', label: 'Cartão Visa / Mastercard', configured: true }
        ];

    return res.json({
        mode: PAYMENT_MODE,
        publishableKey: STRIPE_PUBLISHABLE_KEY || null,
        currency: 'EUR',
        minDepositEur: 10,
        maxDepositEur: 10000,
        minWithdrawalEur: 10,
        merchantConfigured: {
            enabled: merchant.enabled,
            mb_way: Boolean(merchant.mbwayPhone),
            bank_transfer: Boolean(merchant.iban)
        },
        supportedMethods,
        promotions: Object.values(PROMOTIONS)
    });
});

// Criar ordem de depósito (Manual MB WAY / Transferência IBAN, Stripe Checkout ou Sandbox)
router.post('/deposit/create', requireAuth, requireVerifiedEmail, requireNotSelfExcluded, async (req, res) => {
    try {
        const amountEur = Number(req.body?.amountEur);
        const paymentMethod = String(req.body?.paymentMethod || 'mb_way').toLowerCase();
        const promoCode = req.body?.promoCode ? String(req.body.promoCode).trim().toUpperCase() : null;

        if (!['card', 'mb_way', 'multibanco', 'bank_transfer'].includes(paymentMethod)) {
            return res.status(400).json({ error: 'Método de pagamento não suportado.' });
        }

        if (!Number.isFinite(amountEur) || amountEur < 10 || amountEur > 10000) {
            return res.status(400).json({ error: 'O valor de depósito deve situar-se entre €10.00 e €10.000.00.' });
        }

        const amountCents = Math.round(amountEur * 100);
        if (amountCents < 1000) {
            return res.status(400).json({ error: 'Depósito mínimo de €10.00.' });
        }

        if (promoCode) {
            const promo = PROMOTIONS[promoCode];
            if (!promo || !promo.matchRate) {
                return res.status(400).json({ error: 'Código promocional inválido para depósito.' });
            }
            if (amountCents < (promo.minDepositCents || 0)) {
                return res.status(400).json({
                    error: `O código ${promoCode} requer um depósito mínimo de €${(promo.minDepositCents / 100).toFixed(2)}.`
                });
            }
            const used = db.prepare('SELECT id FROM user_promotions WHERE user_id = ? AND promo_code = ?').get(
                req.user.id,
                promoCode
            );
            if (used) {
                return res.status(400).json({ error: `Já utilizou a promoção ${promoCode} anteriormente.` });
            }
        }

        // Controlo Jogo Responsável: limite diário de depósito
        const startOfDayUtc = new Date();
        startOfDayUtc.setUTCHours(0, 0, 0, 0);
        const todaySum = db.prepare(`
            SELECT COALESCE(SUM(amount_cents), 0) AS total
            FROM payment_orders
            WHERE user_id = ? AND status IN ('completed', 'pending_review') AND created_at >= ?
        `).get(req.user.id, startOfDayUtc.toISOString()).total;

        if (todaySum + amountCents > req.user.daily_deposit_limit_cents) {
            const remaining = Math.max(0, req.user.daily_deposit_limit_cents - todaySum);
            return res.status(400).json({
                error: `Este depósito excede o seu limite diário de Jogo Responsável (€${(req.user.daily_deposit_limit_cents / 100).toFixed(2)}). Disponível hoje: €${(remaining / 100).toFixed(2)}.`,
                code: 'DAILY_LIMIT_EXCEEDED'
            });
        }

        const clientIdemp = String(req.body?.idempotencyKey || crypto.randomUUID()).slice(0, 64);
        const idempotencyKey = `usr${req.user.id}_${clientIdemp}`;

        const existingOrder = db.prepare('SELECT * FROM payment_orders WHERE idempotency_key = ?').get(idempotencyKey);
        if (existingOrder) {
            return res.json({
                orderUid: existingOrder.order_uid,
                provider: existingOrder.provider,
                status: existingOrder.status,
                paymentReference: existingOrder.payment_reference,
                checkoutUrl: existingOrder.checkout_url
            });
        }

        const orderUid = 'ord_' + crypto.randomUUID().replace(/-/g, '');
        const nowIso = new Date().toISOString();

        // 1. MODO STRIPE CHECKOUT AUTOMÁTICO
        if (PAYMENT_MODE === 'stripe' && stripeClient) {
            const methodTypes = paymentMethod === 'mb_way'
                ? ['card', 'mb_way']
                : paymentMethod === 'multibanco'
                    ? ['card', 'multibanco']
                    : ['card'];

            const session = await stripeClient.checkout.sessions.create(
                {
                    mode: 'payment',
                    payment_method_types: methodTypes,
                    customer_email: req.user.email,
                    client_reference_id: orderUid,
                    metadata: {
                        orderUid,
                        userUid: req.user.uid,
                        promoCode: promoCode || ''
                    },
                    line_items: [
                        {
                            quantity: 1,
                            price_data: {
                                currency: 'eur',
                                unit_amount: amountCents,
                                product_data: {
                                    name: 'Depósito Carteira Real — Sobrosa Royal Casino',
                                    description: `Crédito na conta ${req.user.email}`
                                }
                            }
                        }
                    ],
                    success_url: `${APP_BASE_URL}/InformacoesJogador.html?deposit_order=${orderUid}&status=success`,
                    cancel_url: `${APP_BASE_URL}/InformacoesJogador.html?deposit_order=${orderUid}&status=cancelled`
                },
                { idempotencyKey }
            );

            db.prepare(`
                INSERT INTO payment_orders (
                    order_uid, user_id, provider, provider_session_id, payment_method,
                    amount_cents, promo_code, status, idempotency_key, checkout_url, created_at
                ) VALUES (?, ?, 'stripe', ?, ?, ?, ?, 'pending', ?, ?, ?)
            `).run(
                orderUid,
                req.user.id,
                session.id,
                paymentMethod,
                amountCents,
                promoCode,
                idempotencyKey,
                session.url,
                nowIso
            );
            markMutated();

            logAudit({
                userId: req.user.id,
                eventType: 'STRIPE_CHECKOUT_CREATED',
                severity: 'info',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: { orderUid, sessionId: session.id, amountCents, paymentMethod }
            });

            return res.status(201).json({
                orderUid,
                provider: 'stripe',
                status: 'pending',
                checkoutUrl: session.url
            });
        }

        // 2. MODO PAGAMENTO DIRETO P2P (MB WAY & TRANSFERÊNCIA BANCÁRIA IBAN COM APROVAÇÃO ADMIN)
        if (PAYMENT_MODE === 'manual') {
            if (!['mb_way', 'bank_transfer'].includes(paymentMethod)) {
                return res.status(400).json({ error: 'Selecione MB WAY ou Transferência Bancária (IBAN).' });
            }

            const merchant = getMerchantPaymentSettings();
            if (!merchant.enabled) {
                return res.status(503).json({ error: 'Os depósitos diretos estão temporariamente pausados pela administração.' });
            }

            if (paymentMethod === 'mb_way' && !merchant.mbwayPhone) {
                const msg = req.user.role === 'admin'
                    ? 'Configure primeiro o seu Nº Telemóvel MB WAY no Painel Admin (Admin.html) para aceitar pagamentos MB WAY.'
                    : 'O pagamento por MB WAY está a ser configurado pela administração. Utilize Transferência Bancária ou aguarde.';
                return res.status(503).json({ error: msg, code: 'MERCHANT_NOT_CONFIGURED' });
            }

            if (paymentMethod === 'bank_transfer' && !merchant.iban) {
                const msg = req.user.role === 'admin'
                    ? 'Configure primeiro o seu IBAN Bancário no Painel Admin (Admin.html) para aceitar Transferências.'
                    : 'A Transferência Bancária IBAN está a ser configurada pela administração. Utilize MB WAY ou aguarde.';
                return res.status(503).json({ error: msg, code: 'MERCHANT_NOT_CONFIGURED' });
            }

            // Anti-spam: máximo 3 pedidos manuais pendentes por jogador
            const openCount = db.prepare(`
                SELECT COUNT(*) AS cnt FROM payment_orders
                WHERE user_id = ? AND provider = 'manual' AND status = 'pending_review'
            `).get(req.user.id).cnt;

            if (openCount >= 3) {
                return res.status(429).json({
                    error: 'Já possui 3 depósitos em verificação pela tesouraria. Aguarde a aprovação antes de abrir outro.'
                });
            }

            const paymentReference = generateDepositReference();
            db.prepare(`
                INSERT INTO payment_orders (
                    order_uid, user_id, provider, payment_method, payment_reference,
                    amount_cents, promo_code, status, idempotency_key, created_at
                ) VALUES (?, ?, 'manual', ?, ?, ?, ?, 'awaiting_proof', ?, ?)
            `).run(
                orderUid,
                req.user.id,
                paymentMethod,
                paymentReference,
                amountCents,
                promoCode,
                idempotencyKey,
                nowIso
            );
            markMutated();

            logAudit({
                userId: req.user.id,
                eventType: 'MANUAL_DEPOSIT_INITIATED',
                severity: 'info',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: { orderUid, paymentReference, amountCents, paymentMethod, promoCode }
            });

            const destination = paymentMethod === 'mb_way'
                ? {
                    type: 'mb_way',
                    mbwayPhone: merchant.mbwayPhone,
                    accountHolder: merchant.accountHolder || 'Sobrosa Royal',
                    instructions: merchant.instructions
                }
                : {
                    type: 'bank_transfer',
                    iban: formatIbanDisplay(merchant.iban),
                    ibanRaw: merchant.iban,
                    accountHolder: merchant.accountHolder || 'Sobrosa Royal',
                    bankName: merchant.bankName || 'Transferência SEPA / Imediata',
                    instructions: merchant.instructions
                };

            return res.status(201).json({
                orderUid,
                provider: 'manual',
                status: 'awaiting_proof',
                paymentReference,
                amountEur: (amountCents / 100).toFixed(2),
                paymentMethod,
                destination
            });
        }

        // 3. MODO SANDBOX DE TESTES AUTOMATIZADOS (apenas quando PAYMENT_MODE === 'sandbox')
        if (PAYMENT_MODE !== 'sandbox') {
            return res.status(503).json({ error: 'Gateway de pagamentos não configurada.' });
        }

        const sandboxSessionId = 'sbx_' + crypto.randomUUID().replace(/-/g, '');
        db.prepare(`
            INSERT INTO payment_orders (
                order_uid, user_id, provider, provider_session_id, payment_method,
                amount_cents, promo_code, status, idempotency_key, checkout_url, created_at
            ) VALUES (?, ?, 'sandbox', ?, ?, ?, ?, 'pending', ?, ?, ?)
        `).run(
            orderUid,
            req.user.id,
            sandboxSessionId,
            paymentMethod,
            amountCents,
            promoCode,
            idempotencyKey,
            null,
            nowIso
        );
        markMutated();

        logAudit({
            userId: req.user.id,
            eventType: 'SANDBOX_ORDER_CREATED',
            severity: 'info',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent'],
            details: { orderUid, amountCents, paymentMethod, promoCode }
        });

        const paymentInstructions = paymentMethod === 'multibanco'
            ? { entity: '21312', reference: String(Math.floor(100000000 + Math.random() * 899999999)).replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3'), amountEur: (amountCents / 100).toFixed(2) }
            : paymentMethod === 'mb_way'
                ? { merchant: 'SOBROSA ROYAL PT', notice: 'Confirme a notificação na sua App MB WAY (Ambiente Sandbox).' }
                : { card3DS: 'Autenticação 3D Secure v2 pronta para aprovação (Ambiente Sandbox).' };

        return res.status(201).json({
            orderUid,
            provider: 'sandbox',
            status: 'pending',
            amountEur: (amountCents / 100).toFixed(2),
            paymentMethod,
            paymentInstructions
        });
    } catch (err) {
        console.error('[DEPOSIT CREATE ERROR]', err);
        return res.status(500).json({ error: 'Erro ao iniciar pagamento.' });
    }
});

// Submeter confirmação de envio pelo jogador (MB WAY Direto ou Transferência IBAN) -> fica pendente de aprovação Admin!
router.post('/manual/submit-proof', requireAuth, requireVerifiedEmail, (req, res) => {
    const orderUid = String(req.body?.orderUid || '').trim();
    const senderInfo = String(req.body?.senderInfo || '').trim().replace(/\s+/g, ' ');
    const proofReference = String(req.body?.proofReference || '').trim().replace(/\s+/g, ' ');

    if (!orderUid) {
        return res.status(400).json({ error: 'Identificador da ordem em falta.' });
    }
    if (senderInfo.length < 3 || senderInfo.length > 80 || /[<>]/.test(senderInfo)) {
        return res.status(400).json({
            error: 'Indique o nº de telemóvel MB WAY ou nome do titular bancário que enviou o pagamento (3 a 80 caracteres).'
        });
    }
    if (proofReference.length > 80 || /[<>]/.test(proofReference)) {
        return res.status(400).json({ error: 'Nota/ID de comprovativo inválido.' });
    }

    const order = db.prepare('SELECT * FROM payment_orders WHERE order_uid = ? AND user_id = ?').get(orderUid, req.user.id);
    if (!order || order.provider !== 'manual') {
        return res.status(404).json({ error: 'Pedido de depósito não encontrado.' });
    }
    if (order.status === 'completed') {
        return res.json({ message: 'Este depósito já foi aprovado e creditado!', status: 'completed' });
    }
    if (order.status === 'pending_review') {
        return res.json({
            message: 'O seu comprovativo já está em análise pela administração.',
            status: 'pending_review'
        });
    }
    if (order.status !== 'awaiting_proof') {
        return res.status(400).json({ error: `Esta ordem já não pode ser alterada (${order.status}).` });
    }

    const nowIso = new Date().toISOString();
    db.prepare(`
        UPDATE payment_orders
        SET status = 'pending_review',
            sender_info = ?,
            proof_reference = ?,
            proof_submitted_at = ?
        WHERE id = ?
    `).run(senderInfo, proofReference || null, nowIso, order.id);
    markMutated();

    logAudit({
        userId: req.user.id,
        eventType: 'MANUAL_DEPOSIT_PROOF_SUBMITTED',
        severity: 'info',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'],
        details: {
            orderUid: order.order_uid,
            paymentReference: order.payment_reference,
            amountCents: order.amount_cents,
            paymentMethod: order.payment_method,
            senderInfo
        }
    });

    return res.json({
        status: 'pending_review',
        paymentReference: order.payment_reference,
        message: `Notificação recebida (${order.payment_reference})! Assim que a transferência de €${(order.amount_cents / 100).toFixed(2)} for confirmada no Painel Admin, o saldo entra automaticamente na sua conta.`
    });
});

// Confirmar ordem Sandbox (apenas quando PAYMENT_MODE === 'sandbox')
router.post('/sandbox/confirm', requireAuth, requireVerifiedEmail, (req, res) => {
    if (PAYMENT_MODE !== 'sandbox') {
        return res.status(403).json({ error: 'Simulador Sandbox desativado quando pagamentos reais estão ativos.' });
    }
    const orderUid = String(req.body?.orderUid || '').trim();
    const order = db.prepare('SELECT * FROM payment_orders WHERE order_uid = ? AND user_id = ?').get(orderUid, req.user.id);
    if (!order || order.provider !== 'sandbox') {
        return res.status(404).json({ error: 'Ordem Sandbox não encontrada.' });
    }

    const result = fulfillDepositOrder(order.order_uid, `sbx_evt_${order.order_uid}`);
    return res.json({
        message: result.alreadyCompleted
            ? 'Este depósito já tinha sido creditado.'
            : `Depósito de €${(order.amount_cents / 100).toFixed(2)} confirmado e creditado com sucesso!`,
        bonusCreditedEur: result.bonusCreditedCents ? (result.bonusCreditedCents / 100).toFixed(2) : null,
        user: serializeUser(result.user, req.sessionRecord.csrfToken)
    });
});

// Reconciliação no regresso do Stripe Checkout
router.post('/verify-session', requireAuth, async (req, res) => {
    try {
        const orderUid = String(req.body?.orderUid || '').trim();
        const order = db.prepare('SELECT * FROM payment_orders WHERE order_uid = ? AND user_id = ?').get(orderUid, req.user.id);
        if (!order) {
            return res.status(404).json({ error: 'Ordem de pagamento não encontrada.' });
        }
        if (order.status === 'completed') {
            const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
            return res.json({ status: 'completed', user: serializeUser(fresh, req.sessionRecord.csrfToken) });
        }

        if (order.provider === 'stripe' && stripeClient && order.provider_session_id) {
            const session = await stripeClient.checkout.sessions.retrieve(order.provider_session_id);
            if (session.payment_status === 'paid') {
                const result = fulfillDepositOrder(order.order_uid, `reconcile_${session.id}`);
                return res.json({
                    status: 'completed',
                    user: serializeUser(result.user, req.sessionRecord.csrfToken)
                });
            }
        }
        return res.json({ status: order.status });
    } catch (err) {
        console.error('[VERIFY SESSION ERROR]', err);
        return res.status(500).json({ error: 'Erro ao verificar estado da sessão de pagamento.' });
    }
});

// Pedido de Levantamento SEPA / IBAN (exige Email Verificado, KYC, Wagering concluído e Step-Up 2FA!)
router.post('/withdraw', requireAuth, requireVerifiedEmail, (req, res) => {
    const amountEur = Number(req.body?.amountEur);
    const ibanInput = String(req.body?.iban || req.user.iban || '').toUpperCase().replace(/\s+/g, '');
    const accountHolder = String(req.body?.accountHolder || req.user.name || '').trim();

    if (!Number.isFinite(amountEur) || amountEur < 10) {
        return res.status(400).json({ error: 'O valor mínimo de levantamento é €10.00.' });
    }

    const amountCents = Math.round(amountEur * 100);
    const tier = VIP_TIERS[req.user.vip_tier] || VIP_TIERS.BRONZE;
    if (amountCents > tier.maxWithdrawalCents) {
        return res.status(400).json({
            error: `Limite máximo por levantamento para nível ${tier.name}: €${(tier.maxWithdrawalCents / 100).toFixed(2)}.`
        });
    }

    if (req.user.kyc_status !== 'verified') {
        return res.status(403).json({
            error: 'Valide primeiro os seus dados fiscais (NIF e IBAN) na secção KYC da conta antes de levantar.',
            code: 'KYC_REQUIRED'
        });
    }

    if (!req.user.totp_enabled && !req.user.email_2fa_enabled) {
        return res.status(403).json({
            error: 'Por motivos de cibersegurança, ative a Autenticação de 2 Fatores (2FA) antes de solicitar levantamentos.',
            code: '2FA_REQUIRED'
        });
    }

    if (req.user.totp_enabled) {
        const totpCode = String(req.body?.totpCode || '').trim();
        const secret = decryptSecret(req.user.totp_secret_enc);
        const check = verifyTotpCode(secret, totpCode, req.user.last_totp_step);
        if (!check.valid) {
            return res.status(401).json({
                error: 'Código 2FA da aplicação autenticadora obrigatório e válido para autorizar o levantamento.',
                code: 'STEP_UP_2FA_INVALID'
            });
        }
        db.prepare('UPDATE users SET last_totp_step = ? WHERE id = ?').run(check.step, req.user.id);
    }

    if (!isValidIBAN(ibanInput)) {
        return res.status(400).json({ error: 'IBAN de destino inválido (verificação ISO 13616 Mod-97 falhou).' });
    }
    if (accountHolder.length < 3 || /[<>]/.test(accountHolder)) {
        return res.status(400).json({ error: 'Nome do titular da conta inválido.' });
    }

    try {
        const result = withTransaction(() => {
            const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
            if (freshUser.wagering_remaining_cents > 0) {
                const err = new Error(
                    `Possui requisitos de aposta de bónus pendentes (€${(freshUser.wagering_remaining_cents / 100).toFixed(2)} restantes) antes de poder levantar.`
                );
                err.status = 400;
                throw err;
            }
            if (freshUser.balance_cents < amountCents) {
                const err = new Error('Saldo real insuficiente para este levantamento.');
                err.status = 400;
                throw err;
            }

            const newBalance = freshUser.balance_cents - amountCents;
            const withdrawalUid = 'wd_' + crypto.randomUUID().replace(/-/g, '');
            const nowIso = new Date().toISOString();

            db.prepare('UPDATE users SET balance_cents = ?, updated_at = ? WHERE id = ?').run(
                newBalance,
                nowIso,
                freshUser.id
            );

            db.prepare(`
                INSERT INTO withdrawals (withdrawal_uid, user_id, amount_cents, iban, account_holder, status, created_at)
                VALUES (?, ?, ?, ?, ?, 'pending', ?)
            `).run(withdrawalUid, freshUser.id, amountCents, ibanInput, accountHolder, nowIso);

            recordLedgerEntry({
                userId: freshUser.id,
                wallet: 'real',
                type: 'withdrawal_request',
                amountCents: -amountCents,
                balanceAfterCents: newBalance,
                referenceId: withdrawalUid,
                description: `Pedido de Levantamento SEPA (${ibanInput.slice(0, 4)}•••${ibanInput.slice(-4)})`,
                metadata: { withdrawalUid }
            });

            logAudit({
                userId: freshUser.id,
                eventType: 'WITHDRAWAL_REQUESTED',
                severity: 'info',
                ip: getClientIp(req),
                userAgent: req.headers['user-agent'],
                details: { withdrawalUid, amountCents }
            });

            const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(freshUser.id);
            return { withdrawalUid, user: updatedUser };
        });

        return res.status(201).json({
            message: 'Pedido de levantamento registado e em processamento financeiro.',
            withdrawalUid: result.withdrawalUid,
            user: serializeUser(result.user, req.sessionRecord.csrfToken)
        });
    } catch (err) {
        if (err.status) {
            return res.status(err.status).json({ error: err.message });
        }
        console.error('[WITHDRAW ERROR]', err);
        return res.status(500).json({ error: 'Erro interno ao processar levantamento.' });
    }
});

// Histórico financeiro (transações, depósitos submetidos e levantamentos)
router.get('/history', requireAuth, (req, res) => {
    const transactions = db.prepare(`
        SELECT tx_uid, wallet, type, amount_cents, balance_after_cents, description, created_at
        FROM transactions
        WHERE user_id = ?
        ORDER BY id DESC LIMIT 50
    `).all(req.user.id);

    const depositOrders = db.prepare(`
        SELECT order_uid, provider, payment_method, payment_reference, amount_cents,
               promo_code, status, admin_note, created_at, proof_submitted_at, completed_at
        FROM payment_orders
        WHERE user_id = ? AND status != 'awaiting_proof'
        ORDER BY id DESC LIMIT 20
    `).all(req.user.id);

    const withdrawals = db.prepare(`
        SELECT withdrawal_uid, amount_cents, iban, status, admin_note, created_at, reviewed_at
        FROM withdrawals
        WHERE user_id = ?
        ORDER BY id DESC LIMIT 20
    `).all(req.user.id).map((w) => ({
        ...w,
        iban: `${w.iban.slice(0, 4)}••••••••${w.iban.slice(-4)}`
    }));

    return res.json({ transactions, depositOrders, withdrawals });
});

router.post('/demo/reset', requireAuth, (req, res) => {
    const nowIso = new Date().toISOString();
    const updated = withTransaction(() => {
        db.prepare('UPDATE users SET demo_balance_cents = 100000, updated_at = ? WHERE id = ?').run(nowIso, req.user.id);
        recordLedgerEntry({
            userId: req.user.id,
            wallet: 'demo',
            type: 'demo_reset',
            amountCents: 100000,
            balanceAfterCents: 100000,
            description: 'Reposição de saldo da Carteira de Demonstração (€1.000,00)'
        });
        return db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    });

    return res.json({
        message: 'Saldo Demo reposto para €1.000,00 (isolado da carteira real).',
        user: serializeUser(updated, req.sessionRecord.csrfToken)
    });
});

// Handler dedicado ao Webhook Stripe (recebe Raw Body para validação HMAC-SHA256)
function stripeWebhookHandler(req, res) {
    if (!stripeClient || !STRIPE_WEBHOOK_SECRET) {
        return res.status(503).json({ error: 'Stripe Webhook não configurado.' });
    }
    const sig = req.headers['stripe-signature'];
    if (!sig) {
        return res.status(400).json({ error: 'Cabeçalho Stripe-Signature ausente.' });
    }

    let event;
    try {
        event = stripeClient.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
    } catch (err) {
        logAudit({
            eventType: 'STRIPE_WEBHOOK_SIGNATURE_INVALID',
            severity: 'critical',
            ip: getClientIp(req),
            details: { message: err.message }
        });
        return res.status(400).json({ error: 'Assinatura de webhook inválida.' });
    }

    try {
        if (
            event.type === 'checkout.session.completed' ||
            event.type === 'checkout.session.async_payment_succeeded'
        ) {
            const session = event.data.object;
            if (session.payment_status === 'paid') {
                const orderUid = session.metadata?.orderUid || session.client_reference_id;
                if (orderUid) {
                    fulfillDepositOrder(orderUid, event.id);
                }
            }
        } else if (event.type === 'checkout.session.async_payment_failed' || event.type === 'checkout.session.expired') {
            const session = event.data.object;
            const orderUid = session.metadata?.orderUid || session.client_reference_id;
            if (orderUid) {
                const newStatus = event.type.endsWith('expired') ? 'expired' : 'failed';
                db.prepare("UPDATE payment_orders SET status = ? WHERE order_uid = ? AND status = 'pending'").run(
                    newStatus,
                    orderUid
                );
            }
        }
        return res.json({ received: true });
    } catch (err) {
        console.error('[STRIPE WEBHOOK PROCESS ERROR]', err);
        return res.status(500).json({ error: 'Erro ao processar evento de webhook.' });
    }
}

module.exports = {
    router,
    stripeWebhookHandler,
    fulfillDepositOrder,
    getMerchantPaymentSettings
};
