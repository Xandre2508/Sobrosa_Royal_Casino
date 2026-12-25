'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

const ALLOWED_HTML = [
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
];

const ALLOWED_DIRS = ['css', 'js', 'Imagens-Casino'];

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

for (const page of ALLOWED_HTML) {
    const src = path.join(ROOT, page);
    if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(DIST, page));
    }
}

for (const dir of ALLOWED_DIRS) {
    const srcDir = path.join(ROOT, dir);
    if (fs.existsSync(srcDir)) {
        fs.cpSync(srcDir, path.join(DIST, dir), { recursive: true });
    }
}

const logoPath = path.join(ROOT, 'Imagens-Casino', 'SobrosaRoyalCasino.png');
if (fs.existsSync(logoPath)) {
    fs.copyFileSync(logoPath, path.join(DIST, 'favicon.ico'));
}

console.log(`[vercel-build] Diretório público isolado gerado com sucesso em dist/ (${ALLOWED_HTML.length} páginas).`);
