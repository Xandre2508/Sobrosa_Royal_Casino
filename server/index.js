'use strict';

const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const { PORT, SESSION_SECRET, IS_PROD } = require('./config');
const { attachSession, requireCsrf, apiRateLimiter } = require('./middleware');
const { router: authRouter } = require('./routes/auth');
const { router: paymentsRouter, stripeWebhookHandler } = require('./routes/payments');
const { router: gamesRouter } = require('./routes/games');
const { router: vipsPromosAdminRouter } = require('./routes/vips-promos-admin');

const app = express();
const ROOT_DIR = path.resolve(__dirname, '..');

app.disable('x-powered-by');
app.set('trust proxy', 1);

// 1. Cabeçalhos de Cibersegurança HTTP (OWASP A05 - Helmet + CSP + Anti-Clickjacking)
app.use(
    helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'", 'https://js.stripe.com'],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://cdnjs.cloudflare.com', 'https://fonts.googleapis.com'],
                fontSrc: ["'self'", 'https://cdnjs.cloudflare.com', 'https://fonts.gstatic.com', 'data:'],
                imgSrc: ["'self'", 'data:', 'https://*.stripe.com'],
                connectSrc: ["'self'", 'https://api.stripe.com'],
                frameSrc: ["'self'", 'https://js.stripe.com', 'https://checkout.stripe.com'],
                frameAncestors: ["'none'"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'", 'https://checkout.stripe.com']
            }
        },
        frameguard: { action: 'deny' },
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
        hsts: IS_PROD ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false
    })
);

// 2. Endpoint Webhook Stripe ANTES do express.json() para preservar Raw Body na validação HMAC
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json', limit: '256kb' }), stripeWebhookHandler);

// 3. Parsers Seguros com Limite Estrito de Payload (anti-DoS)
app.use(express.json({ limit: '64kb' }));
app.use(express.urlencoded({ extended: false, limit: '64kb' }));

// CRÍTICO VERCEL SERVERLESS: @vercel/node injeta um getter req.cookies antes do Express,
// o que fazia cookie-parser fazer "if (req.cookies) return next()" sem definir req.secret nem req.signedCookies!
app.use((req, _res, next) => {
    if (req.cookies && !req.signedCookies) {
        try {
            delete req.cookies;
        } catch (_) {
            // Ignorar se não configurável
        }
        if (req.cookies) {
            Object.defineProperty(req, 'cookies', {
                value: undefined,
                writable: true,
                configurable: true
            });
        }
    }
    next();
});
app.use(cookieParser(SESSION_SECRET));

const { cloudSyncMiddleware } = require('./cloud-sync');
const { vercelStateSyncMiddleware } = require('./vercel-state');

// 4. Sincronização Cloud Multi-Jogador + Sessão + Rate Limit + Proteção CSRF em toda a API
app.use('/api', apiRateLimiter, cloudSyncMiddleware, vercelStateSyncMiddleware, attachSession, requireCsrf);

// Healthcheck operacional
app.get('/api/health', (req, res) => {
    res.json({
        status: 'operational',
        service: 'Sobrosa Royal Casino API',
        timestamp: new Date().toISOString()
    });
});

// 5. Rotas da API
app.use('/api/auth', authRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/games', gamesRouter);
app.use('/api', vipsPromosAdminRouter);

// 404 para rotas API inexistentes
app.use('/api/*', (req, res) => {
    res.status(404).json({ error: 'Endpoint de API não encontrado.' });
});

// 6. Servir APENAS Diretórios e Páginas Públicas Autorizadas (Impede acesso a /server, /data, /.env, /package.json!)
app.get('/favicon.ico', (req, res) => {
    res.sendFile(path.join(ROOT_DIR, 'Imagens-Casino', 'SobrosaRoyalCasino.png'));
});
app.use('/css', express.static(path.join(ROOT_DIR, 'css'), { maxAge: '1h' }));
app.use('/js', express.static(path.join(ROOT_DIR, 'js'), { maxAge: '1h' }));
app.use('/Imagens-Casino', express.static(path.join(ROOT_DIR, 'Imagens-Casino'), { maxAge: '1d' }));

const ALLOWED_HTML_PAGES = new Set([
    'index.html',
    'Jogos.html',
    'Crashgame.html',
    'MinasTerrestres.html',
    'Slots.html',
    'Roleta.html',
    'PromoçõesCasino.html',
    'Vips.html',
    'Sobre.html',
    'InformacoesJogador.html',
    'Admin.html'
]);

app.get('/', (req, res) => {
    res.sendFile(path.join(ROOT_DIR, 'index.html'));
});

// Alias amigáveis e correção de links legados (ex.: VIP.html / jogo.html encontrados na auditoria)
app.get('/VIP.html', (req, res) => res.redirect(301, '/Vips.html'));
app.get('/jogo.html', (req, res) => res.redirect(301, '/Jogos.html'));

app.get('/:page', (req, res, next) => {
    let decoded;
    try {
        decoded = decodeURIComponent(req.params.page);
    } catch (_) {
        return res.status(400).send('URL inválido.');
    }
    if (ALLOWED_HTML_PAGES.has(decoded)) {
        return res.sendFile(path.join(ROOT_DIR, decoded));
    }
    return next();
});

app.use((req, res) => {
    res.status(404).sendFile(path.join(ROOT_DIR, 'index.html'));
});

// Tratamento global de erros sem fuga de stack traces em produção (OWASP A05)
app.use((err, req, res, _next) => {
    if (err?.type === 'entity.parse.failed') {
        return res.status(400).json({ error: 'Payload JSON malformado.' });
    }
    console.error('[UNHANDLED SERVER ERROR]', err);
    return res.status(500).json({ error: 'Erro interno do servidor.' });
});

function startServer(port = PORT) {
    return new Promise((resolve) => {
        const server = app.listen(port, () => {
            const actualPort = server.address().port;
            console.log(`Sobrosa Royal Casino operacional em http://localhost:${actualPort}`);
            resolve(server);
        });
    });
}

if (require.main === module) {
    startServer();
}

module.exports = { app, startServer };
