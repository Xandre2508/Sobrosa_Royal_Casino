'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PROD = NODE_ENV === 'production';
const IS_VERCEL = Boolean(process.env.VERCEL);
const STRICT_PROD_SECRETS = process.env.STRICT_PROD_SECRETS === 'true' || (IS_PROD && !IS_VERCEL);

function resolveSecret(envName, minLength = 32) {
    const val = (process.env[envName] || '').trim();
    if (val && val.length >= minLength && !val.startsWith('SUBSTITUIR_')) {
        return val;
    }
    if (STRICT_PROD_SECRETS) {
        throw new Error(`[FATAL SECURITY] Variável ${envName} ausente ou insegura em ambiente de produção.`);
    }
    if (IS_VERCEL) {
        const seed = `${process.env.VERCEL_PROJECT_ID || 'sobrosa'}:${process.env.VERCEL_GIT_REPO_ID || 'royal'}:${envName}`;
        console.warn(`[VERCEL SECURITY NOTICE] Defina ${envName} nas Environment Variables do Vercel para segurança máxima em produção.`);
        return crypto.createHmac('sha256', 'sobrosa-vercel-fallback-key').update(seed).digest('hex');
    }
    return crypto.randomBytes(32).toString('hex');
}

const SESSION_SECRET = resolveSecret('SESSION_SECRET', 32);
const TOTP_RAW_KEY = resolveSecret('TOTP_ENCRYPTION_KEY', 32);
const TOTP_KEY_BUFFER = crypto.createHash('sha256').update(TOTP_RAW_KEY).digest();

const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || '').trim();
const STRIPE_PUBLISHABLE_KEY = (process.env.STRIPE_PUBLISHABLE_KEY || '').trim();
const STRIPE_WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();

const rawPaymentMode = (process.env.PAYMENT_MODE || 'auto').trim().toLowerCase();
let PAYMENT_MODE = 'manual';
if (rawPaymentMode === 'stripe' || (rawPaymentMode === 'auto' && STRIPE_SECRET_KEY)) {
    if (!STRIPE_SECRET_KEY) {
        throw new Error('[FATAL PAYMENT] PAYMENT_MODE=stripe requer STRIPE_SECRET_KEY configurada.');
    }
    PAYMENT_MODE = 'stripe';
} else if (rawPaymentMode === 'sandbox') {
    PAYMENT_MODE = 'sandbox';
} else {
    // Modo padrão sem Stripe: Recebimento Direto por MB WAY & Transferência Bancária (IBAN) com aprovação Admin
    PAYMENT_MODE = 'manual';
}

const MERCHANT_DEFAULTS = {
    enabled: true,
    mbwayPhone: (process.env.MERCHANT_MBWAY_PHONE || '').trim(),
    iban: (process.env.MERCHANT_IBAN || '').trim().toUpperCase().replace(/\s+/g, ''),
    accountHolder: (process.env.MERCHANT_ACCOUNT_HOLDER || '').trim(),
    bankName: (process.env.MERCHANT_BANK_NAME || '').trim(),
    instructions: (
        process.env.MERCHANT_INSTRUCTIONS ||
        'Coloque obrigatoriamente o Código de Referência na descrição do envio MB WAY ou Transferência Imadiata.'
    ).trim()
};

const CLOUD_STORAGE = {
    postgresUrl: (process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim(),
    redisUrl: (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim(),
    redisToken: (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim(),
    tursoUrl: (process.env.TURSO_DATABASE_URL || '').trim(),
    tursoToken: (process.env.TURSO_AUTH_TOKEN || '').trim()
};

const SMTP_HOST = (process.env.SMTP_HOST || '').trim();
const ALLOW_DEV_OUTBOX = !IS_PROD || (IS_VERCEL && !SMTP_HOST);

const vercelDomain = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL || '';
const defaultBaseUrl = vercelDomain ? `https://${vercelDomain}` : 'http://localhost:3000';

const defaultDbPath = IS_VERCEL
    ? path.join(os.tmpdir(), 'sobrosa_casino.sqlite')
    : path.resolve(__dirname, '..', 'data', 'sobrosa_casino.sqlite');

const VIP_TIERS = {
    BRONZE: {
        id: 'BRONZE',
        name: 'Bronze',
        minDepositedCents: 0,
        purchaseCostCents: 0,
        cashbackRate: 0.01,
        maxWithdrawalCents: 250000
    },
    PRATA: {
        id: 'PRATA',
        name: 'Prata',
        minDepositedCents: 500000,
        purchaseCostCents: 25000,
        cashbackRate: 0.03,
        maxWithdrawalCents: 1000000
    },
    OURO: {
        id: 'OURO',
        name: 'Ouro',
        minDepositedCents: 2500000,
        purchaseCostCents: 100000,
        cashbackRate: 0.07,
        maxWithdrawalCents: 5000000
    },
    DIAMANTE: {
        id: 'DIAMANTE',
        name: 'Diamante',
        minDepositedCents: 10000000,
        purchaseCostCents: 500000,
        cashbackRate: 0.15,
        maxWithdrawalCents: 25000000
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
    IS_VERCEL,
    ALLOW_DEV_OUTBOX,
    PORT: parseInt(process.env.PORT || '3000', 10),
    APP_BASE_URL: (process.env.APP_BASE_URL || defaultBaseUrl).replace(/\/+$/, ''),
    DB_PATH: process.env.DB_PATH || defaultDbPath,
    SESSION_SECRET,
    TOTP_KEY_BUFFER,
    SESSION_COOKIE_NAME: 'sobrosa_sid',
    SESSION_TTL_MS: 1000 * 60 * 60 * 24 * 7,
    ADMIN_EMAIL: (process.env.ADMIN_EMAIL || 'admin@sobrosaroyal.pt').trim().toLowerCase(),
    PAYMENT_MODE,
    MERCHANT_DEFAULTS,
    CLOUD_STORAGE,
    STRIPE_SECRET_KEY,
    STRIPE_PUBLISHABLE_KEY,
    STRIPE_WEBHOOK_SECRET,
    SMTP: {
        host: SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || '587', 10),
        secure: process.env.SMTP_SECURE === 'true',
        user: (process.env.SMTP_USER || '').trim(),
        pass: (process.env.SMTP_PASS || '').trim(),
        from: (process.env.SMTP_FROM || 'Sobrosa Royal Casino <no-reply@sobrosaroyal.pt>').trim()
    },
    VIP_TIERS,
    PROMOTIONS
};
