'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Configurar base de dados temporária isolada antes de carregar o servidor
const tmpDbPath = path.join(os.tmpdir(), `sobrosa_test_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
process.env.NODE_ENV = 'test';
process.env.DB_PATH = tmpDbPath;
process.env.SESSION_SECRET = 'a'.repeat(64);
process.env.TOTP_ENCRYPTION_KEY = 'b'.repeat(64);
process.env.ADMIN_EMAIL = 'admin@sobrosaroyal.pt';
process.env.PAYMENT_MODE = 'sandbox';

const { startServer } = require('../server/index');
const { generateTotpCode, sha256Hex } = require('../server/crypto-utils');

class TestClient {
    constructor(baseUrl) {
        this.baseUrl = baseUrl;
        this.cookies = new Map();
        this.csrfToken = '';
    }

    get cookieHeader() {
        return Array.from(this.cookies.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
    }

    async request(urlPath, { method = 'GET', body = undefined, headers = {}, skipCsrf = false } = {}) {
        const reqHeaders = { Accept: 'application/json', ...headers };
        const ch = this.cookieHeader;
        if (ch) reqHeaders.Cookie = ch;
        if (body !== undefined) reqHeaders['Content-Type'] = 'application/json';
        if (!skipCsrf && !['GET', 'HEAD'].includes(method) && this.csrfToken) {
            reqHeaders['X-CSRF-Token'] = this.csrfToken;
        }

        const res = await fetch(`${this.baseUrl}${urlPath}`, {
            method,
            headers: reqHeaders,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            redirect: 'manual'
        });

        const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
        for (const c of setCookie) {
            const pair = c.split(';')[0];
            const eqIdx = pair.indexOf('=');
            if (eqIdx > 0) {
                const name = pair.slice(0, eqIdx);
                const val = pair.slice(eqIdx + 1);
                if (!val) this.cookies.delete(name);
                else this.cookies.set(name, val);
            }
        }

        let data = null;
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('application/json')) {
            data = await res.json();
            if (data?.user?.csrfToken) {
                this.csrfToken = data.user.csrfToken;
            }
        } else {
            data = await res.text();
        }
        return { status: res.status, headers: res.headers, data };
    }
}

let server;
let baseUrl;

test.before(async () => {
    server = await startServer(0);
    const port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
});

test.after(async () => {
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    for (const ext of ['', '-wal', '-shm']) {
        try {
            fs.unlinkSync(tmpDbPath + ext);
        } catch (_) {
            // Ignorar
        }
    }
});

test('1. Cabeçalhos de Cibersegurança HTTP (CSP, Anti-Clickjacking) e Proteção de Ficheiros Sensíveis', async () => {
    const client = new TestClient(baseUrl);
    const home = await client.request('/');
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('x-frame-options'), 'DENY');
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
    assert.match(home.headers.get('content-security-policy') || '', /script-src 'self'/);

    // Nenhum ficheiro interno do servidor, .env ou package.json pode ser descarregável
    for (const secretPath of ['/.env', '/package.json', '/server/index.js', '/OqueFalta.txt']) {
        const probe = await client.request(secretPath);
        assert.notEqual(
            typeof probe.data === 'string' && probe.data.includes('SESSION_SECRET'),
            true,
            `Fuga detetada em ${secretPath}`
        );
        assert.notEqual(
            typeof probe.data === 'string' && probe.data.includes('"dependencies"'),
            true,
            `package.json exposto em ${secretPath}`
        );
    }
});

test('2. Registo Seguro: Bloqueio <18 anos, Bloqueio XSS, Política de Senha e Saldo Real Inicial €0.00', async () => {
    const client = new TestClient(baseUrl);

    // Menor de 18 anos bloqueado
    const minor = await client.request('/api/auth/register', {
        method: 'POST',
        body: {
            name: 'Menor Teste',
            email: 'menor@teste.pt',
            birthDate: '2015-05-01',
            password: 'Password123!',
            acceptedTerms: true
        }
    });
    assert.equal(minor.status, 400);

    // Payload XSS no nome bloqueado
    const xss = await client.request('/api/auth/register', {
        method: 'POST',
        body: {
            name: '<img src=x onerror=alert(1)>',
            email: 'xss@teste.pt',
            birthDate: '1998-04-12',
            password: 'Password123!',
            acceptedTerms: true
        }
    });
    assert.equal(xss.status, 400);

    // Registo adulto válido
    const ok = await client.request('/api/auth/register', {
        method: 'POST',
        body: {
            name: 'Alexandre Jogador',
            email: 'jogador@sobrosaroyal.pt',
            birthDate: '1999-08-25',
            password: 'RoyalPassword2026',
            acceptedTerms: true
        }
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.data.user.balanceCents, 0, 'Saldo real inicial tem de ser €0.00 (sem oferta indevida de €1000)');
    assert.equal(ok.data.user.demoBalanceCents, 100000);
    assert.equal(ok.data.user.emailVerified, false);
});

test('3. Proteção Anti-CSRF, Verificação de Email Obrigatória e Fluxo Completo 2FA (TOTP + Anti-Replay + Backup Codes)', async () => {
    const player = new TestClient(baseUrl);
    const loginRes = await player.request('/api/auth/login', {
        method: 'POST',
        body: { email: 'jogador@sobrosaroyal.pt', password: 'RoyalPassword2026' }
    });
    assert.equal(loginRes.status, 200);

    // Pedido mutável sem X-CSRF-Token deve ser bloqueado com 403
    const csrfAttack = await player.request('/api/payments/demo/reset', {
        method: 'POST',
        skipCsrf: true
    });
    assert.equal(csrfAttack.status, 403);

    // Conta não verificada não pode iniciar depósitos nem apostas a dinheiro real
    const blockedDep = await player.request('/api/payments/deposit/create', {
        method: 'POST',
        body: { amountEur: 50, paymentMethod: 'mb_way' }
    });
    assert.equal(blockedDep.status, 403);
    assert.equal(blockedDep.data.code, 'EMAIL_NOT_VERIFIED');

    // Extrair código real de 6 dígitos da caixa local e verificar email
    const outbox = await player.request('/api/auth/dev-outbox');
    assert.equal(outbox.status, 200);
    const match = outbox.data.emails[0].text_body.match(/(\d{6})/);
    assert.ok(match, 'Código de 6 dígitos deve constar no email de verificação');

    const verifyRes = await player.request('/api/auth/verify-email', {
        method: 'POST',
        body: { code: match[1] }
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.data.user.emailVerified, true);

    // Configurar 2FA TOTP (QR Code gerado localmente)
    const setup2fa = await player.request('/api/auth/2fa/totp/setup', { method: 'POST' });
    assert.equal(setup2fa.status, 200);
    assert.match(setup2fa.data.qrCodeDataUrl, /^data:image\/png;base64,/);
    const manualKey = setup2fa.data.manualKey;

    const nowMs = Date.now();
    const totpCode1 = generateTotpCode(manualKey, nowMs);
    const activate2fa = await player.request('/api/auth/2fa/totp/activate', {
        method: 'POST',
        body: { code: totpCode1 }
    });
    assert.equal(activate2fa.status, 200);
    assert.equal(activate2fa.data.backupCodes.length, 8);
    const firstBackupCode = activate2fa.data.backupCodes[0];

    // Logout e novo Login: não pode criar sessão sem passar desafio 2FA!
    await player.request('/api/auth/logout', { method: 'POST' });
    const challengeLogin = await player.request('/api/auth/login', {
        method: 'POST',
        body: { email: 'jogador@sobrosaroyal.pt', password: 'RoyalPassword2026' }
    });
    assert.equal(challengeLogin.status, 200);
    assert.equal(challengeLogin.data.requires2FA, true);
    assert.ok(challengeLogin.data.challengeToken);

    const meBefore2fa = await player.request('/api/auth/me');
    assert.equal(meBefore2fa.data.authenticated, false);

    // Anti-Replay TOTP: tentar reutilizar exatamente o mesmo código do mesmo passo de 30s deve falhar!
    const replayAttempt = await player.request('/api/auth/2fa/verify-login', {
        method: 'POST',
        body: {
            challengeToken: challengeLogin.data.challengeToken,
            code: totpCode1,
            method: 'totp'
        }
    });
    assert.equal(replayAttempt.status, 401);

    // Login com código de recuperação de uso único (Backup Code) deve funcionar 1 vez
    const backupLogin = await player.request('/api/auth/2fa/verify-login', {
        method: 'POST',
        body: {
            challengeToken: challengeLogin.data.challengeToken,
            code: firstBackupCode,
            method: 'backup'
        }
    });
    assert.equal(backupLogin.status, 200);
    assert.equal(backupLogin.data.user.backupCodesRemaining, 7);
});

test('4. Bloqueio Anti-Brute-Force de Conta após 5 Tentativas Falhadas', async () => {
    const client = new TestClient(baseUrl);
    await client.request('/api/auth/register', {
        method: 'POST',
        body: {
            name: 'Alvo BruteForce',
            email: 'lockout@sobrosaroyal.pt',
            birthDate: '1995-01-15',
            password: 'ValidPassword123',
            acceptedTerms: true
        }
    });
    await client.request('/api/auth/logout', { method: 'POST' });

    for (let i = 0; i < 5; i++) {
        const fail = await client.request('/api/auth/login', {
            method: 'POST',
            body: { email: 'lockout@sobrosaroyal.pt', password: 'WrongPassword999' }
        });
        assert.equal(fail.status, 401);
    }

    // 6ª tentativa (mesmo com a senha correta!) tem de devolver 423 ACCOUNT_LOCKED
    const locked = await client.request('/api/auth/login', {
        method: 'POST',
        body: { email: 'lockout@sobrosaroyal.pt', password: 'ValidPassword123' }
    });
    assert.equal(locked.status, 423);
    assert.equal(locked.data.code, 'ACCOUNT_LOCKED');
});

test('5. Pagamentos Idempotentes, KYC (NIF Mod-11 / IBAN Mod-97), Jogos Server-Authoritative & Levantamentos Admin', async () => {
    // Criar e verificar utilizador para testes financeiros e de jogo
    const player = new TestClient(baseUrl);
    await player.request('/api/auth/register', {
        method: 'POST',
        body: {
            name: 'Pedro VIP',
            email: 'pedro@sobrosaroyal.pt',
            birthDate: '1996-06-20',
            password: 'PedroPassword2026',
            acceptedTerms: true
        }
    });
    const outbox = await player.request('/api/auth/dev-outbox');
    const code = outbox.data.emails[0].text_body.match(/(\d{6})/)[1];
    await player.request('/api/auth/verify-email', { method: 'POST', body: { code } });

    // Ativar Email 2FA para desbloquear levantamentos e bónus
    await player.request('/api/auth/2fa/email/toggle', {
        method: 'POST',
        body: { enabled: true, password: 'PedroPassword2026' }
    });

    // Depósito Sandbox €500 via MB WAY + Teste de Idempotência
    const depOrder = await player.request('/api/payments/deposit/create', {
        method: 'POST',
        body: { amountEur: 500, paymentMethod: 'mb_way', idempotencyKey: 'idem_test_1' }
    });
    assert.equal(depOrder.status, 201);

    const confirm1 = await player.request('/api/payments/sandbox/confirm', {
        method: 'POST',
        body: { orderUid: depOrder.data.orderUid }
    });
    assert.equal(confirm1.status, 200);
    assert.equal(confirm1.data.user.balanceCents, 50000);

    // Confirmar segunda vez a mesma ordem NÃO pode duplicar saldo!
    const confirm2 = await player.request('/api/payments/sandbox/confirm', {
        method: 'POST',
        body: { orderUid: depOrder.data.orderUid }
    });
    assert.equal(confirm2.status, 200);
    assert.equal(confirm2.data.user.balanceCents, 50000);

    // Regressão de Exploit de Aposta Negativa (-500€) em todos os jogos!
    for (const [ep, payload] of [
        ['/api/games/crash/start', { betEur: -500, wallet: 'real' }],
        ['/api/games/mines/start', { betEur: -500, gridSize: 5, minesCount: 3, wallet: 'real' }],
        ['/api/games/slots/spin', { betEur: -500, wallet: 'real' }],
        ['/api/games/roulette/spin', { bets: [{ type: 'red', amountEur: -500 }], wallet: 'real' }]
    ]) {
        const neg = await player.request(ep, { method: 'POST', body: payload });
        assert.equal(neg.status, 400, `Aposta negativa devia falhar em ${ep}`);
    }
    const checkBal = await player.request('/api/auth/me');
    assert.equal(checkBal.data.user.balanceCents, 50000, 'Saldo intacto após tentativas de aposta negativa');

    // Jogo 1: Space Crash (não pode vazar crashPoint enquanto ativo)
    const crashStart = await player.request('/api/games/crash/start', {
        method: 'POST',
        body: { betEur: 10, wallet: 'real' }
    });
    assert.equal(crashStart.status, 200);
    if (crashStart.data.status === 'active') {
        assert.equal(crashStart.data.crashPoint, undefined, 'crashPoint NUNCA pode ser enviado ao cliente durante o voo!');
        const cashout = await player.request('/api/games/crash/cashout', {
            method: 'POST',
            body: { roundUid: crashStart.data.roundUid }
        });
        assert.equal(cashout.status, 200);
    }

    // Jogo 2: Minas Terrestres (não pode vazar board nem permitir cashout com 0 células!)
    const minesStart = await player.request('/api/games/mines/start', {
        method: 'POST',
        body: { betEur: 10, gridSize: 5, minesCount: 1, wallet: 'real' }
    });
    assert.equal(minesStart.status, 200);
    assert.equal(minesStart.data.board, undefined, 'Tabuleiro de minas NUNCA pode ser enviado antes do fim do jogo!');

    const zeroCashout = await player.request('/api/games/mines/cashout', {
        method: 'POST',
        body: { roundUid: minesStart.data.roundUid }
    });
    assert.equal(zeroCashout.status, 400, 'Cashout com 0 células reveladas tem de ser bloqueado');

    const reveal = await player.request('/api/games/mines/reveal', {
        method: 'POST',
        body: { roundUid: minesStart.data.roundUid, tileIndex: 0 }
    });
    assert.equal(reveal.status, 200);
    if (reveal.data.status === 'active') {
        const mc = await player.request('/api/games/mines/cashout', {
            method: 'POST',
            body: { roundUid: minesStart.data.roundUid }
        });
        assert.equal(mc.status, 200);
    }

    // Jogo 3: Golden Slots
    const slotsRes = await player.request('/api/games/slots/spin', {
        method: 'POST',
        body: { betEur: 5, wallet: 'real' }
    });
    assert.equal(slotsRes.status, 200);
    assert.equal(slotsRes.data.grid.length, 9);

    // Jogo 4: Roleta Royal
    const rouletteRes = await player.request('/api/games/roulette/spin', {
        method: 'POST',
        body: {
            wallet: 'real',
            bets: [
                { type: 'red', amountEur: 5 },
                { type: 'straight', number: 17, amountEur: 2 }
            ]
        }
    });
    assert.equal(rouletteRes.status, 200);
    assert.ok(rouletteRes.data.winningNumber >= 0 && rouletteRes.data.winningNumber <= 36);

    // Verificação Provably Fair: semente ativa oculta no histórico até rotação; após rotação SHA-256 bate certo!
    const histBefore = await player.request('/api/games/history');
    assert.equal(histBefore.data.rounds[0].serverSeed, null);
    const prevHash = histBefore.data.rounds[0].serverSeedHash;

    const rotate = await player.request('/api/games/provably-fair/rotate', {
        method: 'POST',
        body: { clientSeed: 'minha_seed_auditavel_2026' }
    });
    assert.equal(rotate.status, 200);
    assert.equal(sha256Hex(rotate.data.revealedPreviousSeed.serverSeed), prevHash);

    // Upgrade VIP Prata (€250) com saldo real
    const vipUp = await player.request('/api/vip/upgrade', {
        method: 'POST',
        body: { tier: 'PRATA' }
    });
    assert.equal(vipUp.status, 200);
    assert.equal(vipUp.data.user.vipTier, 'PRATA');

    // Validação KYC (NIF Português Mod-11 válido: 501442600 e IBAN PT50 válido)
    const badKyc = await player.request('/api/auth/kyc', {
        method: 'POST',
        body: { nif: '123456780', phone: '+351912345678', iban: 'PT50000201231234567890154' }
    });
    assert.equal(badKyc.status, 400);

    const goodKyc = await player.request('/api/auth/kyc', {
        method: 'POST',
        body: { nif: '501442600', phone: '+351912345678', iban: 'PT50000201231234567890154' }
    });
    assert.equal(goodKyc.status, 200);
    assert.equal(goodKyc.data.user.kycStatus, 'verified');

    // Pedido de Levantamento SEPA €50
    const wdReq = await player.request('/api/payments/withdraw', {
        method: 'POST',
        body: { amountEur: 50 }
    });
    assert.equal(wdReq.status, 201);
    const withdrawalUid = wdReq.data.withdrawalUid;

    // Jogador comum NÃO pode aceder ao painel Admin (403 RBAC)
    const forbiddenAdmin = await player.request('/api/admin/overview');
    assert.equal(forbiddenAdmin.status, 403);

    // Registar Administrador Oficial (admin@sobrosaroyal.pt) e aprovar levantamento SEPA
    const admin = new TestClient(baseUrl);
    const admReg = await admin.request('/api/auth/register', {
        method: 'POST',
        body: {
            name: 'Admin Sobrosa',
            email: 'admin@sobrosaroyal.pt',
            birthDate: '1990-01-01',
            password: 'AdminRoyalPassword2026',
            acceptedTerms: true
        }
    });
    assert.equal(admReg.status, 201);
    assert.equal(admReg.data.user.role, 'admin');

    const overview = await admin.request('/api/admin/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.data.pendingWithdrawals.length, 1);

    const approve = await admin.request(`/api/admin/withdrawals/${withdrawalUid}/review`, {
        method: 'POST',
        body: { action: 'approve', note: 'Transferência SEPA aprovada' }
    });
    assert.equal(approve.status, 200);
});


test('6. Regressão Vercel Serverless (@vercel/node req.cookies getter + Cold-Start Rehydration AES-256-GCM)', async () => {
    process.env.ENABLE_VSTATE_TEST = '1';
    const http = require('node:http');
    const vercelHandler = require('../api/index');
    const { db } = require('../server/db');

    // Simular exatamente o wrapper @vercel/node que pré-define um getter req.cookies
    const vercelSrv = http.createServer((req, res) => {
        Object.defineProperty(req, 'cookies', {
            get: () => ({}),
            configurable: true
        });
        return vercelHandler(req, res);
    });

    await new Promise((resolve) => vercelSrv.listen(0, '127.0.0.1', resolve));
    const vUrl = `http://127.0.0.1:${vercelSrv.address().port}`;

    try {
        const vClient = new TestClient(vUrl);
        const reg = await vClient.request('/api/auth/register', {
            method: 'POST',
            body: {
                name: 'Vercel Player',
                email: 'vercel@sobrosaroyal.pt',
                birthDate: '1994-03-10',
                password: 'VercelPassword2026',
                acceptedTerms: true
            }
        });
        assert.equal(reg.status, 201, 'Registo no wrapper @vercel/node tem de devolver 201');
        assert.ok(vClient.cookies.has('sobrosa_sid'), 'Cookie assinado sobrosa_sid emitido');
        assert.ok(vClient.cookies.has('sobrosa_vstate'), 'Snapshot encriptado AES-256-GCM sobrosa_vstate emitido');

        // Simular cold-start de nova instância Serverless (apagando o utilizador do /tmp SQLite)
        db.prepare('DELETE FROM users WHERE email = ?').run('vercel@sobrosaroyal.pt');
        assert.equal(db.prepare('SELECT id FROM users WHERE email = ?').get('vercel@sobrosaroyal.pt'), undefined);

        // Pedido seguinte (/api/auth/me) deve rehidratar transparentemente a conta e sessão!
        const meAfterColdStart = await vClient.request('/api/auth/me');
        assert.equal(meAfterColdStart.status, 200);
        assert.equal(meAfterColdStart.data.authenticated, true);
        assert.equal(meAfterColdStart.data.user.email, 'vercel@sobrosaroyal.pt');

        // Logout -> Cold-Start -> Novo Login também deve funcionar!
        await vClient.request('/api/auth/logout', { method: 'POST' });
        db.prepare('DELETE FROM users WHERE email = ?').run('vercel@sobrosaroyal.pt');

        const loginAfterColdStart = await vClient.request('/api/auth/login', {
            method: 'POST',
            body: {
                email: 'vercel@sobrosaroyal.pt',
                password: 'VercelPassword2026'
            }
        });
        assert.equal(loginAfterColdStart.status, 200);
        assert.equal(loginAfterColdStart.data.user.email, 'vercel@sobrosaroyal.pt');

        // Adulteração de 1 byte no cookie sobrosa_vstate tem de ser rejeitada pelo Auth Tag AES-256-GCM!
        db.prepare('DELETE FROM users WHERE email = ?').run('vercel@sobrosaroyal.pt');
        const origVstate = vClient.cookies.get('sobrosa_vstate');
        const tampered = origVstate.slice(0, -4) + (origVstate.endsWith('AAAA') ? 'BBBB' : 'AAAA');
        vClient.cookies.set('sobrosa_vstate', tampered);

        const tamperedMe = await vClient.request('/api/auth/me');
        assert.equal(tamperedMe.data.authenticated, false, 'Cookie adulterado rejeitado criptograficamente');
    } finally {
        process.env.ENABLE_VSTATE_TEST = '0';
        await new Promise((resolve) => vercelSrv.close(resolve));
    }
});
