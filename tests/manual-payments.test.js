'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDbPath = path.join(os.tmpdir(), `sobrosa_manual_pay_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
process.env.NODE_ENV = 'test';
process.env.DB_PATH = tmpDbPath;
process.env.SESSION_SECRET = 'c'.repeat(64);
process.env.TOTP_ENCRYPTION_KEY = 'd'.repeat(64);
process.env.ADMIN_EMAIL = 'admin@sobrosaroyal.pt';
process.env.PAYMENT_MODE = 'manual';

const { startServer } = require('../server/index');

class Client {
    constructor(baseUrl) {
        this.baseUrl = baseUrl;
        this.cookies = new Map();
        this.csrf = '';
    }

    async req(urlPath, { method = 'GET', body } = {}) {
        const headers = { Accept: 'application/json' };
        if (this.cookies.size) {
            headers.Cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
        }
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (method !== 'GET' && this.csrf) headers['X-CSRF-Token'] = this.csrf;

        const r = await fetch(`${this.baseUrl}${urlPath}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined
        });

        for (const c of r.headers.getSetCookie ? r.headers.getSetCookie() : []) {
            const [nv] = c.split(';');
            const eq = nv.indexOf('=');
            if (eq > 0) {
                const k = nv.slice(0, eq);
                const v = nv.slice(eq + 1);
                if (!v) this.cookies.delete(k);
                else this.cookies.set(k, v);
            }
        }
        const data = await r.json();
        if (data?.user?.csrfToken) this.csrf = data.user.csrfToken;
        return { status: r.status, data };
    }
}

let server;
let baseUrl;

test.before(async () => {
    server = await startServer(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    for (const ext of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(tmpDbPath + ext); } catch (_) {}
    }
});

test('Fluxo Completo Pagamento Direto (MB WAY & Transferência IBAN + Config Admin + Anti-Fraude + Aprovação/Rejeição)', async () => {
    const admin = new Client(baseUrl);
    const player = new Client(baseUrl);

    // 1. Registar e verificar Admin e Jogador
    const admReg = await admin.req('/api/auth/register', {
        method: 'POST',
        body: {
            name: 'Proprietário Casino',
            email: 'admin@sobrosaroyal.pt',
            birthDate: '1990-01-01',
            password: 'AdminPassword2026',
            acceptedTerms: true
        }
    });
    assert.equal(admReg.status, 201);
    assert.equal(admReg.data.user.role, 'admin');

    await player.req('/api/auth/register', {
        method: 'POST',
        body: {
            name: 'Jogador MBWAY',
            email: 'mbway@jogador.pt',
            birthDate: '1998-06-10',
            password: 'PlayerPassword2026',
            acceptedTerms: true
        }
    });
    const outbox = await player.req('/api/auth/dev-outbox');
    const code = outbox.data.emails[0].text_body.match(/(\d{6})/)[1];
    await player.req('/api/auth/verify-email', { method: 'POST', body: { code } });

    // 2. Antes do Admin configurar o seu Nº MB WAY / IBAN, o depósito devolve 503 MERCHANT_NOT_CONFIGURED
    const unconf = await player.req('/api/payments/deposit/create', {
        method: 'POST',
        body: { amountEur: 50, paymentMethod: 'mb_way' }
    });
    assert.equal(unconf.status, 503);
    assert.equal(unconf.data.code, 'MERCHANT_NOT_CONFIGURED');

    // 3. Jogador comum NÃO pode alterar dados MB WAY / IBAN do casino (403 RBAC)
    const hackSettings = await player.req('/api/admin/payment-settings', {
        method: 'POST',
        body: { mbwayPhone: '+351999999999', accountHolder: 'Hacker' }
    });
    assert.equal(hackSettings.status, 403);

    // 4. Admin configura Nº MB WAY e IBAN válido (Mod-97)
    const badIban = await admin.req('/api/admin/payment-settings', {
        method: 'POST',
        body: {
            mbwayPhone: '+351 912 345 678',
            iban: 'PT50000000000000000000000',
            accountHolder: 'Alexandre Almeida'
        }
    });
    assert.equal(badIban.status, 400, 'IBAN inválido tem de ser rejeitado');

    const saveSettings = await admin.req('/api/admin/payment-settings', {
        method: 'POST',
        body: {
            enabled: true,
            mbwayPhone: '+351 912 345 678',
            iban: 'PT50000201231234567890154',
            accountHolder: 'Alexandre Almeida',
            bankName: 'ActivoBank'
        }
    });
    assert.equal(saveSettings.status, 200);

    // 5. Jogador cria ordem MB WAY de €50 com bónus WELCOME100 (100% extra = +€50)
    const mbOrder = await player.req('/api/payments/deposit/create', {
        method: 'POST',
        body: { amountEur: 50, paymentMethod: 'mb_way', promoCode: 'WELCOME100' }
    });
    assert.equal(mbOrder.status, 201);
    assert.equal(mbOrder.data.provider, 'manual');
    assert.match(mbOrder.data.paymentReference, /^SRC-[A-Z0-9]{6,}$/);
    assert.equal(mbOrder.data.destination.mbwayPhone, '+351 912 345 678');

    // Simulador Sandbox está bloqueado em modo manual!
    const fakeSbx = await player.req('/api/payments/sandbox/confirm', {
        method: 'POST',
        body: { orderUid: mbOrder.data.orderUid }
    });
    assert.equal(fakeSbx.status, 403);

    // Jogador envia confirmação do remetente MB WAY -> saldo ainda tem de ser €0.00!
    const submitProof = await player.req('/api/payments/manual/submit-proof', {
        method: 'POST',
        body: {
            orderUid: mbOrder.data.orderUid,
            senderInfo: '918 765 432 (Jogador MBWAY)',
            proofReference: 'Enviado 22:15'
        }
    });
    assert.equal(submitProof.status, 200);
    assert.equal(submitProof.data.status, 'pending_review');

    const meBeforeApprove = await player.req('/api/auth/me');
    assert.equal(meBeforeApprove.data.user.balanceCents, 0, 'Saldo permanece €0.00 até aprovação do Admin!');

    // Jogador NÃO pode aprovar o próprio depósito!
    const selfApprove = await player.req(`/api/admin/deposits/${mbOrder.data.orderUid}/review`, {
        method: 'POST',
        body: { action: 'approve' }
    });
    assert.equal(selfApprove.status, 403);

    // 6. Admin consulta fila pendente e aprova o depósito MB WAY -> credita €50 + €50 bónus = €100.00!
    const admOverview = await admin.req('/api/admin/overview');
    assert.equal(admOverview.status, 200);
    assert.equal(admOverview.data.pendingDeposits.length, 1);
    assert.equal(admOverview.data.pendingDeposits[0].payment_reference, mbOrder.data.paymentReference);

    const approveRes = await admin.req(`/api/admin/deposits/${mbOrder.data.orderUid}/review`, {
        method: 'POST',
        body: { action: 'approve', note: 'Confirmado na App MB WAY' }
    });
    assert.equal(approveRes.status, 200);

    const meAfterApprove = await player.req('/api/auth/me');
    assert.equal(meAfterApprove.data.user.balanceCents, 10000, 'Creditado €50 depósito + €50 WELCOME100 = €100.00');

    // 7. Teste de Transferência Bancária IBAN seguida de Rejeição pelo Admin (sem crédito indevido)
    const ibanOrder = await player.req('/api/payments/deposit/create', {
        method: 'POST',
        body: { amountEur: 100, paymentMethod: 'bank_transfer' }
    });
    assert.equal(ibanOrder.status, 201);
    assert.equal(ibanOrder.data.destination.ibanRaw, 'PT50000201231234567890154');

    await player.req('/api/payments/manual/submit-proof', {
        method: 'POST',
        body: { orderUid: ibanOrder.data.orderUid, senderInfo: 'Transferência Falsa' }
    });

    const rejectRes = await admin.req(`/api/admin/deposits/${ibanOrder.data.orderUid}/review`, {
        method: 'POST',
        body: { action: 'reject', note: 'Não entrou na conta bancária' }
    });
    assert.equal(rejectRes.status, 200);

    const meAfterReject = await player.req('/api/auth/me');
    assert.equal(meAfterReject.data.user.balanceCents, 10000, 'Saldo inalterado após rejeição de depósito falso');
});
