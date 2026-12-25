'use strict';

const crypto = require('node:crypto');
const express = require('express');
const Stripe = require('stripe');
const {
    APP_BASE_URL,
    PAYMENT_MODE,
    STRIPE_SECRET_KEY,
    STRIPE_PUBLISHABLE_KEY,
    STRIPE_WEBHOOK_SECRET,
    VIP_TIERS,
    PROMOTIONS,
    IS_PROD
} = require('../config');
const { db, withTransaction, logAudit, recordLedgerEntry } = require('../db');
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
 * Liquida uma ordem de depósito de forma 100% atómica e idempotente.
 * Mesmo que o webhook Stripe e o retorno do browser cheguem em simultâneo,
 * apenas a primeira execução credita o saldo (protegido por BEGIN IMMEDIATE + UNIQUE reference_id).
 */
function fulfillDepositOrder(orderUid, webhookEventId = null) {
    return withTransaction(() => {
        const order = db.prepare('SELECT * FROM payment_orders WHERE order_uid = ?').get(orderUid);
        if (!order) {
            throw new Error(`Ordem de pagamento ${orderUid} não encontrada.`);
        }
        if (order.status === 'completed') {
            const existingUser = db.prepare('SELECT * FROM users WHERE id = ?').get(order.user_id);
            return { alreadyCompleted: true, order, user: existingUser };
        }
        if (order.status !== 'pending') {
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
            SET status = 'completed', webhook_event_id = COALESCE(?, webhook_event_id), completed_at = ?
            WHERE id = ?
        `).run(webhookEventId, nowIso, order.id);

        recordLedgerEntry({
            userId: user.id,
            wallet: 'real',
            type: 'deposit',
            amountCents: order.amount_cents,
            balanceAfterCents: newBalance,
            referenceId: `dep_${order.order_uid}`,
            description: `Depósito (${order.payment_method.toUpperCase()}) via ${order.provider.toUpperCase()}`,
            metadata: { orderUid: order.order_uid, providerSessionId: order.provider_session_id }
        });

        let bonusCreditedCents = 0;
        let wageringAddedCents = 0;

        // Aplicar código promocional de depósito se elegível e ainda não utilizado pelo jogador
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
                amountCents: order.amount_cents,
                bonusCreditedCents,
                newVipTier
            }
        });

        const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
        const updatedOrder = db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(order.id);
        return { alreadyCompleted: false, order: updatedOrder, user: updatedUser, bonusCreditedCents };
    });
}

// Configuração pública da gateway
router.get('/config', (req, res) => {
    return res.json({
        mode: PAYMENT_MODE,
        publishableKey: STRIPE_PUBLISHABLE_KEY || null,
        currency: 'EUR',
        minDepositEur: 10,
        maxDepositEur: 10000,
        minWithdrawalEur: 10,
        supportedMethods: [
            { id: 'card', label: 'Cartão Visa / Mastercard / Apple Pay' },
            { id: 'mb_way', label: 'MB WAY (Pagamento Instantâneo)' },
            { id: 'multibanco', label: 'Referência Multibanco' }
        ],
        promotions: Object.values(PROMOTIONS)
    });
});

// Criar sessão de depósito (Stripe Checkout Real ou Sandbox Seguro)
router.post('/deposit/create', requireAuth, requireVerifiedEmail, requireNotSelfExcluded, async (req, res) => {
    try {
        const amountEur = Number(req.body?.amountEur);
        const paymentMethod = String(req.body?.paymentMethod || 'card').toLowerCase();
        const promoCode = req.body?.promoCode ? String(req.body.promoCode).trim().toUpperCase() : null;

        if (!['card', 'mb_way', 'multibanco'].includes(paymentMethod)) {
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
            WHERE user_id = ? AND status = 'completed' AND completed_at >= ?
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
                checkoutUrl: existingOrder.checkout_url
            });
        }

        const orderUid = 'ord_' + crypto.randomUUID().replace(/-/g, '');
        const nowIso = new Date().toISOString();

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

        // Modo Sandbox de Desenvolvimento/Homologação (ativo apenas quando PAYMENT_MODE === 'sandbox')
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

        logAudit({
            userId: req.user.id,
            eventType: 'SANDBOX_ORDER_CREATED',
            severity: 'info',
            ip: getClientIp(req),
            userAgent: req.headers['user-agent'],
            details: { orderUid, amountCents, paymentMethod, promoCode }
        });

        // Gerar dados simulados realistas para MB WAY / Multibanco / Cartão no modal de checkout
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

// Confirmar ordem Sandbox (apenas quando PAYMENT_MODE === 'sandbox' e para o próprio titular)
router.post('/sandbox/confirm', requireAuth, requireVerifiedEmail, (req, res) => {
    if (PAYMENT_MODE !== 'sandbox') {
        return res.status(403).json({ error: 'Simulador Sandbox desativado em modo Stripe Live.' });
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

    // Se TOTP estiver ativo, exigir código 2FA em tempo real (step-up authentication)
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

// Histórico financeiro e recarga de carteira Demo isolada
router.get('/history', requireAuth, (req, res) => {
    const transactions = db.prepare(`
        SELECT tx_uid, wallet, type, amount_cents, balance_after_cents, description, created_at
        FROM transactions
        WHERE user_id = ?
        ORDER BY id DESC LIMIT 50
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

    return res.json({ transactions, withdrawals });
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
    fulfillDepositOrder
};
