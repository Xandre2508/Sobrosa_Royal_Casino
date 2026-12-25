'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PROD = NODE_ENV === 'production';

function resolveSecret(envName, minLength = 32) {
    const val = (process.env[envName] || '').trim();
    if (val && val.length >= minLength && !val.startsWith('SUBSTITUIR_')) {
        return val;
    }
    if (IS_PROD) {
        throw new Error(`[FATAL SECURITY] Variável ${envName} ausente ou insegura em ambiente de produção.`);
    }
    // Em desenvolvimento/teste geramos um segredo efémero criptograficamente seguro caso não exista
    return crypto.randomBytes(32).toString('hex');
}

const SESSION_SECRET = resolveSecret('SESSION_SECRET', 32);
const TOTP_RAW_KEY = resolveSecret('TOTP_ENCRYPTION_KEY', 32);
// Derivamos uma chave exata de 32 bytes (256 bits) via SHA-256 para AES-256-GCM
const TOTP_KEY_BUFFER = crypto.createHash('sha256').update(TOTP_RAW_KEY).digest();

const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || '').trim();
const STRIPE_PUBLISHABLE_KEY = (process.env.STRIPE_PUBLISHABLE_KEY || '').trim();
const STRIPE_WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();

const rawPaymentMode = (process.env.PAYMENT_MODE || 'auto').trim().toLowerCase();
let PAYMENT_MODE = 'sandbox';
if (rawPaymentMode === 'stripe' || (rawPaymentMode === 'auto' && STRIPE_SECRET_KEY)) {
    if (!STRIPE_SECRET_KEY) {
        throw new Error('[FATAL PAYMENT] PAYMENT_MODE=stripe requer STRIPE_SECRET_KEY configurada.');
    }
    PAYMENT_MODE = 'stripe';
} else if (IS_PROD && !STRIPE_SECRET_KEY) {
    throw new Error('[FATAL PAYMENT] Produção requer STRIPE_SECRET_KEY válida; modo sandbox bloqueado em produção.');
}

const VIP_TIERS = {
    BRONZE: {
        id: 'BRONZE',
        name: 'Bronze',
        minDepositedCents: 0,
        purchaseCostCents: 0,
        cashbackRate: 0.01,
        maxWithdrawalCents: 250000 // €2,500
    },
    PRATA: {
        id: 'PRATA',
        name: 'Prata',
        minDepositedCents: 500000, // €5,000 acumulados em depósitos/volume ou compra direta VIP
        purchaseCostCents: 25000,  // €250 upgrade imediato com saldo real
        cashbackRate: 0.03,
        maxWithdrawalCents: 1000000 // €10,000
    },
    OURO: {
        id: 'OURO',
        name: 'Ouro',
        minDepositedCents: 2500000, // €25,000
        purchaseCostCents: 100000,  // €1,000 upgrade imediato
        cashbackRate: 0.07,
        maxWithdrawalCents: 5000000 // €50,000
    },
    DIAMANTE: {
        id: 'DIAMANTE',
        name: 'Diamante',
        minDepositedCents: 10000000, // €100,000
        purchaseCostCents: 500000,   // €5,000 upgrade exclusivo
        cashbackRate: 0.15,
        maxWithdrawalCents: 25000000 // €250,000
    }
};

const PROMOTIONS = {
    WELCOME100: {
        code: 'WELCOME100',
        title: 'Bónus de Boas-vindas 100%',
        description: '100% extra no depósito até €200 (wagering 35x).',
        matchRate: 1.0,
        maxBonusCents: 20000,
        minDepositCents: 1000,
        wageringMultiplier: 35
    },
    MEGA500: {
        code: 'MEGA500',
        title: 'Mega Pack Inicial 150%',
        description: '150% extra no depósito até €500 (wagering 35x).',
        matchRate: 1.5,
        maxBonusCents: 50000,
        minDepositCents: 2000,
        wageringMultiplier: 35
    },
    ROYAL25: {
        code: 'ROYAL25',
        title: 'Bónus Conta Verificada + 2FA',
        description: '€25.00 de bónus promocional para contas com Email Verificado e 2FA ativo (wagering 35x).',
        fixedBonusCents: 2500,
        requires2FA: true,
        wageringMultiplier: 35
    }
};

module.exports = {
    NODE_ENV,
    IS_PROD,
    PORT: parseInt(process.env.PORT || '3000', 10),
    APP_BASE_URL: (process.env.APP_BASE_URL || 'http://localhost:3000').replace(/\/+$/, ''),
    DB_PATH: process.env.DB_PATH || path.resolve(__dirname, '..', 'data', 'sobrosa_casino.sqlite'),
    SESSION_SECRET,
    TOTP_KEY_BUFFER,
    SESSION_COOKIE_NAME: 'sobrosa_sid',
    SESSION_TTL_MS: 1000 * 60 * 60 * 24 * 7, // 7 dias
    ADMIN_EMAIL: (process.env.ADMIN_EMAIL || 'admin@sobrosaroyal.pt').trim().toLowerCase(),
    PAYMENT_MODE,
    STRIPE_SECRET_KEY,
    STRIPE_PUBLISHABLE_KEY,
    STRIPE_WEBHOOK_SECRET,
    SMTP: {
        host: (process.env.SMTP_HOST || '').trim(),
        port: parseInt(process.env.SMTP_PORT || '587', 10),
        secure: process.env.SMTP_SECURE === 'true',
        user: (process.env.SMTP_USER || '').trim(),
        pass: (process.env.SMTP_PASS || '').trim(),
        from: (process.env.SMTP_FROM || 'Sobrosa Royal Casino <no-reply@sobrosaroyal.pt>').trim()
    },
    VIP_TIERS,
    PROMOTIONS
};
