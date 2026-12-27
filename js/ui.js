// Injeção Segura de UI Global (Navbar, Modais Auth/2FA/Email/Depósito e Footer) — Zero inline onclick (CSP Strict)
(function () {
    'use strict';

    const currentPath = window.location.pathname.split('/').pop() || 'index.html';

    function navClass(target) {
        return decodeURIComponent(currentPath).toLowerCase() === target.toLowerCase() ? 'active' : '';
    }

    const navbarHTML = `
    <nav class="navbar" id="mainNavbar">
        <div class="container nav-content">
            <a href="index.html" class="logo-link">
                <div class="logo">
                    <img src="Imagens-Casino/SobrosaRoyalCasino.png" class="logo-img" alt="Sobrosa Royal Logo">
                    <div class="logo-text">
                        <h1>SOBROSA ROYAL</h1>
                        <span>Casino • Oficial</span>
                    </div>
                </div>
            </a>

            <div class="nav-links" id="mainNavLinks">
                <a href="index.html" class="${navClass('index.html')}">Início</a>
                <a href="Jogos.html" class="${navClass('Jogos.html')}">Jogos</a>
                <a href="PromoçõesCasino.html" class="${navClass('PromoçõesCasino.html')}">Promoções</a>
                <a href="Vips.html" class="${navClass('Vips.html')}">VIP</a>
                <a href="Sobre.html" class="${navClass('Sobre.html')}">Sobre</a>
                <a href="Admin.html" id="navAdminLink" class="${navClass('Admin.html')}" style="display:none; color: var(--gold); font-weight:700;">
                    <i class="fa-solid fa-shield-halved"></i> Admin
                </a>
            </div>

            <div class="nav-actions" id="navActionsBlock">
                <span class="nav-loading-pill">A validar sessão...</span>
            </div>
        </div>
    </nav>
    <div id="securityBannerSlot"></div>`;

    const modalsHTML = `
    <!-- 1. MODAL LOGIN -->
    <div class="overlay" id="loginOverlay" aria-hidden="true">
        <div class="login-card">
            <div class="modal-header-row">
                <h2><i class="fa-solid fa-right-to-bracket text-gold"></i> Entrar na Conta</h2>
                <button type="button" class="close-icon-btn" data-close-overlay="loginOverlay" aria-label="Fechar">&times;</button>
            </div>
            <form id="loginForm" class="login-form">
                <div class="form-group">
                    <label for="login-email">Email</label>
                    <input type="email" id="login-email" autocomplete="email" placeholder="jogador@exemplo.pt" required>
                </div>
                <div class="form-group">
                    <label for="login-password">Palavra-passe</label>
                    <input type="password" id="login-password" autocomplete="current-password" placeholder="••••••••" required>
                </div>
                <p id="loginErrorMsg" class="form-error-msg"></p>
                <div class="form-actions">
                    <button type="button" class="btn-cancel" data-switch-modal="registerOverlay">Criar Conta</button>
                    <button type="submit" class="btn-confirm" id="loginSubmitBtn">Entrar</button>
                </div>
            </form>
        </div>
    </div>

    <!-- 2. MODAL DESAFIO 2FA NO LOGIN -->
    <div class="overlay" id="twoFactorOverlay" aria-hidden="true">
        <div class="login-card">
            <div class="modal-header-row">
                <h2><i class="fa-solid fa-shield-halved text-gold"></i> Verificação 2FA</h2>
                <button type="button" class="close-icon-btn" data-close-overlay="twoFactorOverlay" aria-label="Fechar">&times;</button>
            </div>
            <p class="modal-subtitle" id="twoFactorSubtitle">
                Introduza o código de 6 dígitos da sua aplicação autenticadora para concluir o acesso.
            </p>
            <div class="method-tabs" id="twoFactorMethodTabs">
                <button type="button" class="method-tab active" data-2fa-method="totp">App Autenticadora</button>
                <button type="button" class="method-tab" data-2fa-method="backup">Código Recuperação</button>
                <button type="button" class="method-tab" data-2fa-method="email">Código Email</button>
            </div>
            <form id="twoFactorForm" class="login-form">
                <div class="form-group">
                    <label for="twoFactorCodeInput" id="twoFactorCodeLabel">Código de Segurança (6 dígitos)</label>
                    <input type="text" id="twoFactorCodeInput" autocomplete="one-time-code" placeholder="000000" maxlength="12" required>
                </div>
                <div id="twoFactorEmailActions" style="display:none; margin-bottom:12px;">
                    <button type="button" class="btn btn-outline btn-sm" id="sendLoginEmail2faBtn">
                        <i class="fa-solid fa-envelope"></i> Enviar código para o meu email
                    </button>
                    <button type="button" class="btn btn-outline btn-sm" id="preview2faOutboxBtn" style="margin-left:6px;">
                        <i class="fa-solid fa-inbox"></i> Ver Email (Dev)
                    </button>
                </div>
                <pre id="twoFactorDevOutbox" class="dev-outbox-box" style="display:none;"></pre>
                <p id="twoFactorErrorMsg" class="form-error-msg"></p>
                <div class="form-actions">
                    <button type="button" class="btn-cancel" data-close-overlay="twoFactorOverlay">Cancelar</button>
                    <button type="submit" class="btn-confirm">Confirmar Acesso</button>
                </div>
            </form>
        </div>
    </div>

    <!-- 3. MODAL REGISTO (+18 & POLÍTICA DE SENHA FORTE) -->
    <div class="overlay" id="registerOverlay" aria-hidden="true">
        <div class="login-card" style="max-width: 460px;">
            <div class="modal-header-row">
                <h2><i class="fa-solid fa-crown text-gold"></i> Criar Conta Real</h2>
                <button type="button" class="close-icon-btn" data-close-overlay="registerOverlay" aria-label="Fechar">&times;</button>
            </div>
            <form id="registerForm" class="login-form">
                <div class="form-group">
                    <label for="reg-name">Nome Completo</label>
                    <input type="text" id="reg-name" autocomplete="name" placeholder="Ex: João Silva" minlength="2" maxlength="80" required>
                </div>
                <div class="form-group">
                    <label for="reg-email">Endereço de Email</label>
                    <input type="email" id="reg-email" autocomplete="email" placeholder="jogador@exemplo.pt" required>
                </div>
                <div class="form-group">
                    <label for="reg-birthdate">Data de Nascimento (Obrigatório +18 anos)</label>
                    <input type="date" id="reg-birthdate" required>
                </div>
                <div class="form-group">
                    <label for="reg-password">Palavra-passe Forte (mín. 8 car., Maiúsc., Minúsc. e Número)</label>
                    <input type="password" id="reg-password" autocomplete="new-password" placeholder="Ex: Royal2026!" minlength="8" required>
                </div>
                <label class="checkbox-row">
                    <input type="checkbox" id="reg-terms" required>
                    <span>Confirmo ter <strong>18 ou mais anos</strong> e aceito os Termos e Política de Jogo Responsável.</span>
                </label>
                <p id="registerErrorMsg" class="form-error-msg"></p>
                <div class="form-actions">
                    <button type="button" class="btn-cancel" data-switch-modal="loginOverlay">Já tenho conta</button>
                    <button type="submit" class="btn-confirm" id="registerSubmitBtn">Criar Conta</button>
                </div>
            </form>
        </div>
    </div>

    <!-- 4. MODAL VERIFICAÇÃO DE EMAIL -->
    <div class="overlay" id="verifyEmailOverlay" aria-hidden="true">
        <div class="login-card" style="max-width: 460px;">
            <div class="modal-header-row">
                <h2><i class="fa-solid fa-envelope-circle-check text-gold"></i> Verificar Email</h2>
                <button type="button" class="close-icon-btn" data-close-overlay="verifyEmailOverlay" aria-label="Fechar">&times;</button>
            </div>
            <p class="modal-subtitle">
                Enviámos um código de 6 dígitos para o seu email. A verificação é obrigatória para depósitos, bónus e apostas a dinheiro real.
            </p>
            <form id="verifyEmailForm" class="login-form">
                <div class="form-group">
                    <label for="verifyEmailCodeInput">Código de Verificação (6 dígitos)</label>
                    <input type="text" id="verifyEmailCodeInput" placeholder="123456" maxlength="6" pattern="\\d{6}" required>
                </div>
                <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
                    <button type="button" class="btn btn-outline btn-sm" id="resendVerifyEmailBtn">
                        <i class="fa-solid fa-paper-plane"></i> Reenviar Código
                    </button>
                    <button type="button" class="btn btn-outline btn-sm" id="previewVerifyOutboxBtn">
                        <i class="fa-solid fa-inbox"></i> Ver Email Recebido (Ambiente Local)
                    </button>
                </div>
                <pre id="verifyDevOutbox" class="dev-outbox-box" style="display:none;"></pre>
                <p id="verifyEmailErrorMsg" class="form-error-msg"></p>
                <div class="form-actions">
                    <button type="button" class="btn-cancel" data-close-overlay="verifyEmailOverlay">Mais Tarde</button>
                    <button type="submit" class="btn-confirm">Verificar Agora</button>
                </div>
            </form>
        </div>
    </div>

    <!-- 5. MODAL CAIXA / DEPÓSITO SEGURO (STRIPE / MB WAY / MULTIBANCO) -->
    <div class="overlay" id="depositOverlay" aria-hidden="true">
        <div class="login-card" style="max-width: 500px;">
            <div class="modal-header-row">
                <h2><i class="fa-solid fa-wallet text-gold"></i> Depositar Saldo Real</h2>
                <button type="button" class="close-icon-btn" data-close-overlay="depositOverlay" aria-label="Fechar">&times;</button>
            </div>
            <p class="modal-subtitle" id="depositModeSubtitle">
                Pagamentos encriptados TLS/PCI-DSS em Euros (€). Crédito imediato após confirmação.
            </p>
            <form id="depositForm" class="login-form">
                <div class="form-group">
                    <label>Montante Rápido (€)</label>
                    <div class="quick-amounts-grid">
                        <button type="button" class="quick-amt-btn" data-deposit-amt="20">€20</button>
                        <button type="button" class="quick-amt-btn active" data-deposit-amt="50">€50</button>
                        <button type="button" class="quick-amt-btn" data-deposit-amt="100">€100</button>
                        <button type="button" class="quick-amt-btn" data-deposit-amt="250">€250</button>
                    </div>
                    <input type="number" id="depositAmountInput" value="50" min="10" max="10000" step="1" required>
                </div>

                <div class="form-group" id="depositFieldsStep1">
                    <label>Método de Pagamento</label>
                    <div class="payment-method-cards" id="depositMethodCards">
                        <label class="pay-method-option active" data-method-card="mb_way">
                            <input type="radio" name="depositMethod" value="mb_way" checked>
                            <i class="fa-solid fa-mobile-screen-button"></i>
                            <span>MB WAY</span>
                        </label>
                        <label class="pay-method-option" data-method-card="bank_transfer">
                            <input type="radio" name="depositMethod" value="bank_transfer">
                            <i class="fa-solid fa-building-columns"></i>
                            <span>Transferência IBAN</span>
                        </label>
                        <label class="pay-method-option" data-method-card="multibanco" style="display:none;">
                            <input type="radio" name="depositMethod" value="multibanco">
                            <i class="fa-solid fa-receipt"></i>
                            <span>Multibanco</span>
                        </label>
                        <label class="pay-method-option" data-method-card="card" style="display:none;">
                            <input type="radio" name="depositMethod" value="card">
                            <i class="fa-regular fa-credit-card"></i>
                            <span>Visa / MC</span>
                        </label>
                    </div>
                </div>

                <div class="form-group">
                    <label for="depositPromoSelect">Bónus Promocional (Opcional — Wagering 35x)</label>
                    <select id="depositPromoSelect" class="dark-select">
                        <option value="">Sem bónus (levantamento livre sem wagering)</option>
                        <option value="WELCOME100">WELCOME100 — 100% Extra até €200 (mín. €10)</option>
                        <option value="MEGA500">MEGA500 — 150% Extra até €500 (mín. €20)</option>
                    </select>
                </div>

                <div id="sandboxConfirmBox" class="sandbox-confirm-box" style="display:none;"></div>
                <p id="depositErrorMsg" class="form-error-msg"></p>

                <div class="form-actions" id="depositFormActions">
                    <button type="button" class="btn-cancel" data-close-overlay="depositOverlay">Fechar</button>
                    <button type="submit" class="btn-confirm" id="depositSubmitBtn">
                        <i class="fa-solid fa-lock"></i> Prosseguir Pagamento
                    </button>
                </div>
            </form>
        </div>
    </div>`;

    const footerHTML = `
    <footer class="footer" id="mainFooter">
        <div class="container">
            <div class="footer-grid">
                <div class="footer-col">
                    <h4 class="footer-title brand-title">SOBROSA ROYAL CASINO</h4>
                    <p class="footer-desc">
                        Plataforma equipada com RNG Criptográfico Provably Fair (HMAC-SHA256), Autenticação de 2 Fatores (TOTP), Verificação de Email e Jogo Responsável (+18).
                    </p>
                </div>
                <div class="footer-col">
                    <h4 class="footer-title">Jogos Oficiais</h4>
                    <ul class="footer-links">
                        <li><a href="Slots.html">Golden Slots</a></li>
                        <li><a href="Roleta.html">Roleta Royal</a></li>
                        <li><a href="MinasTerrestres.html">Minas Terrestres</a></li>
                        <li><a href="Crashgame.html">Space Crash</a></li>
                    </ul>
                </div>
                <div class="footer-col">
                    <h4 class="footer-title">Conta & Segurança</h4>
                    <ul class="footer-links">
                        <li><a href="InformacoesJogador.html">Perfil, KYC & 2FA</a></li>
                        <li><a href="PromoçõesCasino.html">Promoções & Bónus</a></li>
                        <li><a href="Vips.html">Clube VIP & Cashback</a></li>
                        <li><a href="Sobre.html">Sobre & Jogo Responsável</a></li>
                    </ul>
                </div>
                <div class="footer-col">
                    <h4 class="footer-title">Pagamentos Seguros</h4>
                    <div class="payment-icons" title="Cartão Visa, Mastercard, MB WAY e Multibanco via Stripe">
                        <i class="fa-brands fa-cc-visa"></i>
                        <i class="fa-brands fa-cc-mastercard"></i>
                        <i class="fa-brands fa-cc-stripe"></i>
                        <i class="fa-solid fa-building-columns"></i>
                    </div>
                    <p style="color:#64748b; font-size:0.78rem; margin-top:12px;">
                        <i class="fa-solid fa-ban" style="color:#ef4444;"></i> Proibido a menores de 18 anos. Jogue com moderação.
                    </p>
                </div>
            </div>
            <div class="footer-bottom">
                <p>&copy; 2026 Sobrosa Royal Casino — Segurança Auditada & Pagamentos Encriptados.</p>
            </div>
        </div>
    </footer>`;

    // Só injeta Navbar/Footer global se a página não tiver uma barra dedicada de jogo (.game-topbar)
    if (!document.querySelector('.game-topbar')) {
        document.body.insertAdjacentHTML('afterbegin', navbarHTML);
        if (!document.querySelector('footer.footer')) {
            document.body.insertAdjacentHTML('beforeend', footerHTML);
        }
    }
    document.body.insertAdjacentHTML('beforeend', modalsHTML);

    // Efeito subtil spotlight do rato
    const spotlight = document.createElement('div');
    spotlight.classList.add('luz-cursor');
    document.body.appendChild(spotlight);

    document.addEventListener('mousemove', (e) => {
        requestAnimationFrame(() => {
            spotlight.style.left = e.clientX + 'px';
            spotlight.style.top = e.clientY + 'px';
        });
    });
})();