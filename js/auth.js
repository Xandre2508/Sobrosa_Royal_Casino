// Controlador de Autenticação, Verificação de Email, 2FA e Caixa (100% Server-Authoritative, Zero XSS)
(function () {
    'use strict';

    let active2faChallengeToken = null;
    let active2faMethod = 'totp';
    let pendingSandboxOrderUid = null;

    function openOverlay(id) {
        document.querySelectorAll('.overlay.active').forEach((el) => {
            el.classList.remove('active');
            el.setAttribute('aria-hidden', 'true');
        });
        const target = document.getElementById(id);
        if (target) {
            target.classList.add('active');
            target.setAttribute('aria-hidden', 'false');
        }
    }

    function closeOverlay(id) {
        const target = document.getElementById(id);
        if (target) {
            target.classList.remove('active');
            target.setAttribute('aria-hidden', 'true');
        }
    }

    window.SobrosaModals = {
        openOverlay,
        closeOverlay,
        openLogin: () => openOverlay('loginOverlay'),
        openRegister: () => openOverlay('registerOverlay'),
        openVerifyEmail: () => openOverlay('verifyEmailOverlay'),
        openDeposit: (preselectedPromo = '') => {
            const { state } = window.SobrosaAPI;
            if (!state.authenticated) {
                window.SobrosaAPI.showToast('Inicie sessão ou crie conta para efetuar um depósito.', 'info');
                return openOverlay('loginOverlay');
            }
            if (!state.user.emailVerified) {
                window.SobrosaAPI.showToast('Verifique primeiro o seu email para desbloquear depósitos.', 'error');
                return openOverlay('verifyEmailOverlay');
            }
            const promoSel = document.getElementById('depositPromoSelect');
            if (promoSel && preselectedPromo) {
                promoSel.value = preselectedPromo;
            }
            const sbxBox = document.getElementById('sandboxConfirmBox');
            if (sbxBox) {
                sbxBox.style.display = 'none';
                sbxBox.innerHTML = '';
            }
            const errEl = document.getElementById('depositErrorMsg');
            if (errEl) errEl.textContent = '';

            const submitBtn = document.getElementById('depositSubmitBtn');
            if (submitBtn) {
                submitBtn.style.display = 'inline-flex';
                submitBtn.innerHTML = state.paymentMode === 'manual'
                    ? '<i class="fa-solid fa-qrcode"></i> Gerar Dados MB WAY / IBAN'
                    : '<i class="fa-solid fa-lock"></i> Prosseguir Pagamento';
            }
            pendingSandboxOrderUid = null;

            const isManual = state.paymentMode === 'manual';
            const cardsContainer = document.getElementById('depositMethodCards');
            if (cardsContainer) {
                cardsContainer.style.gridTemplateColumns = isManual ? 'repeat(2, 1fr)' : 'repeat(3, 1fr)';
            }
            const bankCard = document.querySelector('[data-method-card="bank_transfer"]');
            const mbCard = document.querySelector('[data-method-card="multibanco"]');
            const visaCard = document.querySelector('[data-method-card="card"]');
            if (bankCard) bankCard.style.display = isManual ? 'flex' : 'none';
            if (mbCard) mbCard.style.display = isManual ? 'none' : 'flex';
            if (visaCard) visaCard.style.display = isManual ? 'none' : 'flex';

            const mbwayRadio = document.querySelector('input[name="depositMethod"][value="mb_way"]');
            if (mbwayRadio) {
                mbwayRadio.checked = true;
                document.querySelectorAll('.pay-method-option').forEach((l) => l.classList.remove('active'));
                mbwayRadio.closest('.pay-method-option')?.classList.add('active');
            }

            const sub = document.getElementById('depositModeSubtitle');
            if (sub) {
                sub.textContent = state.paymentMode === 'stripe'
                    ? 'Checkout Oficial Stripe ativo (Cartão, MB WAY e Multibanco com encriptação PCI-DSS).'
                    : state.paymentMode === 'manual'
                        ? 'Envie o valor por MB WAY ou Transferência Bancária (IBAN) com a referência indicada. O saldo entra assim que o recebimento for confirmado!'
                        : 'Ambiente de Homologação Seguro (Sandbox ativo).';
            }
            openOverlay('depositOverlay');
        }
    };

    function renderNavbarState(state) {
        const navBlock = document.getElementById('navActionsBlock');
        const adminLink = document.getElementById('navAdminLink');
        const bannerSlot = document.getElementById('securityBannerSlot');

        if (adminLink) {
            adminLink.style.display = state.authenticated && state.user?.role === 'admin' ? 'inline-flex' : 'none';
        }

        if (!navBlock) return;

        if (!state.authenticated || !state.user) {
            navBlock.innerHTML = `
                <button type="button" class="btn btn-outline" data-open-overlay="loginOverlay">ENTRAR</button>
                <button type="button" class="btn btn-gradient" data-open-overlay="registerOverlay">REGISTAR</button>
            `;
            if (bannerSlot) bannerSlot.innerHTML = '';
            return;
        }

        const u = state.user;
        const isDemo = state.wallet === 'demo';
        const shownBalance = isDemo
            ? window.SobrosaAPI.formatEurFromCents(u.demoBalanceCents)
            : window.SobrosaAPI.formatEurFromCents(u.balanceCents);

        navBlock.innerHTML = `
            <div class="wallet-pill-group" title="Alternar entre Carteira Real e Modo Demo">
                <button type="button" class="wallet-mode-btn ${!isDemo ? 'active-real' : 'active-demo'}" id="navWalletToggleBtn">
                    <span class="wallet-badge">${isDemo ? 'DEMO' : 'REAL'}</span>
                    <span class="wallet-amount">€ <strong id="navBalanceValue"></strong></span>
                </button>
                <button type="button" class="btn btn-gold-sm" id="navDepositBtn">
                    <i class="fa-solid fa-plus"></i> Depositar
                </button>
            </div>
            <a href="InformacoesJogador.html" class="btn btn-outline nav-profile-btn" id="navProfileLink">
                <i class="fa-solid fa-user-shield text-gold"></i>
                <span id="navUserNameText"></span>
                <span class="vip-mini-tag" id="navVipTag"></span>
            </a>
            <button type="button" class="btn btn-outline nav-logout-btn" id="navLogoutBtn" title="Terminar Sessão">
                <i class="fa-solid fa-power-off"></i>
            </button>
        `;

        // Inserção 100% segura contra XSS via textContent!
        navBlock.querySelector('#navBalanceValue').textContent = shownBalance;
        navBlock.querySelector('#navUserNameText').textContent = u.name;
        navBlock.querySelector('#navVipTag').textContent = u.vipTier;

        // Banner contextual de segurança (Email não verificado ou recomendação 2FA)
        if (bannerSlot) {
            if (!u.emailVerified) {
                bannerSlot.innerHTML = `
                    <div class="security-top-banner banner-warn">
                        <div class="container banner-inner">
                            <span><i class="fa-solid fa-envelope-circle-check"></i> <strong>Verificação de Email Pendente:</strong> Confirme o seu email para desbloquear depósitos e jogos a dinheiro real.</span>
                            <button type="button" class="btn btn-gold-sm" data-open-overlay="verifyEmailOverlay">Inserir Código</button>
                        </div>
                    </div>`;
            } else if (!u.totpEnabled && !u.email2faEnabled) {
                bannerSlot.innerHTML = `
                    <div class="security-top-banner banner-info">
                        <div class="container banner-inner">
                            <span><i class="fa-solid fa-shield-halved"></i> <strong>Proteja a sua conta:</strong> Ative a Autenticação de 2 Fatores (2FA) no seu perfil e receba acesso à oferta exclusiva <strong>ROYAL25 (€25)</strong>.</span>
                            <a href="InformacoesJogador.html#security" class="btn btn-outline btn-sm">Ativar 2FA</a>
                        </div>
                    </div>`;
            } else {
                bannerSlot.innerHTML = '';
            }
        }
    }

    function set2faTab(method) {
        active2faMethod = method;
        document.querySelectorAll('[data-2fa-method]').forEach((btn) => {
            btn.classList.toggle('active', btn.getAttribute('data-2fa-method') === method);
        });
        const label = document.getElementById('twoFactorCodeLabel');
        const input = document.getElementById('twoFactorCodeInput');
        const emailBox = document.getElementById('twoFactorEmailActions');

        if (method === 'totp') {
            if (label) label.textContent = 'Código da App Autenticadora (6 dígitos)';
            if (input) input.placeholder = '000000';
            if (emailBox) emailBox.style.display = 'none';
        } else if (method === 'backup') {
            if (label) label.textContent = 'Código de Recuperação Único (XXXX-XXXX)';
            if (input) input.placeholder = 'A1B2-C3D4';
            if (emailBox) emailBox.style.display = 'none';
        } else {
            if (label) label.textContent = 'Código de 6 dígitos enviado por Email';
            if (input) input.placeholder = '000000';
            if (emailBox) emailBox.style.display = 'block';
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        const { apiFetch, showToast, onStateChange, refreshSession, setWalletMode, state } = window.SobrosaAPI;

        // Data máxima de nascimento (+18 anos) no formulário de registo
        const dobInput = document.getElementById('reg-birthdate');
        if (dobInput) {
            const maxDate = new Date();
            maxDate.setFullYear(maxDate.getFullYear() - 18);
            dobInput.max = maxDate.toISOString().split('T')[0];
        }

        onStateChange(renderNavbarState);
        refreshSession();

        // Delegação global de cliques (zero inline onclick — compatível com CSP estrita)
        document.addEventListener('click', async (e) => {
            const openBtn = e.target.closest('[data-open-overlay]');
            if (openBtn) {
                e.preventDefault();
                openOverlay(openBtn.getAttribute('data-open-overlay'));
                return;
            }

            const closeBtn = e.target.closest('[data-close-overlay]');
            if (closeBtn) {
                e.preventDefault();
                closeOverlay(closeBtn.getAttribute('data-close-overlay'));
                return;
            }

            const switchBtn = e.target.closest('[data-switch-modal]');
            if (switchBtn) {
                e.preventDefault();
                openOverlay(switchBtn.getAttribute('data-switch-modal'));
                return;
            }

            if (e.target.classList.contains('overlay') && e.target.classList.contains('active')) {
                closeOverlay(e.target.id);
                return;
            }

            if (e.target.closest('#navWalletToggleBtn')) {
                const next = state.wallet === 'demo' ? 'real' : 'demo';
                setWalletMode(next);
                showToast(
                    next === 'demo'
                        ? 'Modo Demonstração ativado (apostas com créditos virtuais isolados).'
                        : 'Carteira a Dinheiro Real ativada.',
                    'info'
                );
                return;
            }

            if (e.target.closest('#navDepositBtn') || e.target.closest('[data-open-deposit]')) {
                e.preventDefault();
                const promo = e.target.closest('[data-open-deposit]')?.getAttribute('data-open-deposit') || '';
                window.SobrosaModals.openDeposit(promo);
                return;
            }

            if (e.target.closest('#navLogoutBtn')) {
                e.preventDefault();
                try {
                    await apiFetch('/api/auth/logout', { method: 'POST' });
                    window.SobrosaAPI.updateUserState(null);
                    showToast('Sessão encerrada com segurança.', 'success');
                    if (window.location.pathname.includes('Admin.html')) {
                        window.location.href = 'index.html';
                    }
                } catch (err) {
                    showToast(err.message, 'error');
                }
                return;
            }

            const tabBtn = e.target.closest('[data-2fa-method]');
            if (tabBtn) {
                set2faTab(tabBtn.getAttribute('data-2fa-method'));
                return;
            }

            const amtBtn = e.target.closest('[data-deposit-amt]');
            if (amtBtn) {
                document.querySelectorAll('.quick-amt-btn').forEach((b) => b.classList.remove('active'));
                amtBtn.classList.add('active');
                const inp = document.getElementById('depositAmountInput');
                if (inp) inp.value = amtBtn.getAttribute('data-deposit-amt');
                return;
            }

            const copyBtn = e.target.closest('[data-copy-text]');
            if (copyBtn) {
                const textToCopy = copyBtn.getAttribute('data-copy-text') || '';
                if (textToCopy && navigator.clipboard) {
                    await navigator.clipboard.writeText(textToCopy);
                    showToast(`Copiado: ${textToCopy}`, 'success');
                }
                return;
            }

            if (e.target.closest('#submitManualProofBtn') && pendingSandboxOrderUid) {
                const btn = e.target.closest('#submitManualProofBtn');
                const senderInput = document.getElementById('manualSenderInput');
                const proofInput = document.getElementById('manualProofInput');
                const errEl = document.getElementById('depositErrorMsg');
                if (errEl) errEl.textContent = '';

                const senderInfo = (senderInput?.value || '').trim();
                const proofReference = (proofInput?.value || '').trim();
                if (senderInfo.length < 3) {
                    if (errEl) errEl.textContent = 'Indique o nº telemóvel MB WAY ou nome do titular que enviou a transferência.';
                    senderInput?.focus();
                    return;
                }

                btn.disabled = true;
                try {
                    const res = await apiFetch('/api/payments/manual/submit-proof', {
                        method: 'POST',
                        body: {
                            orderUid: pendingSandboxOrderUid,
                            senderInfo,
                            proofReference
                        }
                    });
                    setWalletMode('real');
                    showToast(res.message, 'success');
                    const sbxBox = document.getElementById('sandboxConfirmBox');
                    if (sbxBox) {
                        sbxBox.innerHTML = `
                            <div style="text-align:center; padding:8px 0;">
                                <i class="fa-solid fa-clock text-gold" style="font-size:2rem; margin-bottom:8px;"></i>
                                <h4 style="color:#4ade80; margin-bottom:6px;">Pedido em Verificação (${window.SobrosaAPI.escapeHtml(res.paymentReference)})</h4>
                                <p style="color:#cbd5e1; font-size:0.86rem; margin-bottom:12px;">
                                    Assim que o administrador confirmar a entrada do valor no MB WAY / Banco, o saldo real fica imediatamente disponível.
                                </p>
                                <a href="InformacoesJogador.html#wallet" class="btn btn-outline btn-sm">Ver Estado na Minha Carteira</a>
                            </div>
                        `;
                    }
                    pendingSandboxOrderUid = null;
                    document.dispatchEvent(new CustomEvent('sobrosa:wallet-updated'));
                } catch (err) {
                    if (errEl) errEl.textContent = err.message;
                    else showToast(err.message, 'error');
                    btn.disabled = false;
                }
                return;
            }

            if (e.target.closest('#confirmSandboxPayBtn') && pendingSandboxOrderUid) {
                const btn = e.target.closest('#confirmSandboxPayBtn');
                btn.disabled = true;
                try {
                    const res = await apiFetch('/api/payments/sandbox/confirm', {
                        method: 'POST',
                        body: { orderUid: pendingSandboxOrderUid }
                    });
                    setWalletMode('real');
                    showToast(res.message, 'success');
                    closeOverlay('depositOverlay');
                    document.dispatchEvent(new CustomEvent('sobrosa:wallet-updated'));
                } catch (err) {
                    showToast(err.message, 'error');
                } finally {
                    btn.disabled = false;
                }
            }
        });

        // Seleção visual de métodos de pagamento
        document.getElementById('depositMethodCards')?.addEventListener('change', (e) => {
            if (e.target.name === 'depositMethod') {
                document.querySelectorAll('.pay-method-option').forEach((lbl) => lbl.classList.remove('active'));
                e.target.closest('.pay-method-option')?.classList.add('active');
            }
        });

        // Submissão Login
        document.getElementById('loginForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const errEl = document.getElementById('loginErrorMsg');
            if (errEl) errEl.textContent = '';
            const email = document.getElementById('login-email').value;
            const password = document.getElementById('login-password').value;

            try {
                const res = await apiFetch('/api/auth/login', {
                    method: 'POST',
                    body: { email, password }
                });

                if (res.requires2FA) {
                    active2faChallengeToken = res.challengeToken;
                    const totpTab = document.querySelector('[data-2fa-method="totp"]');
                    const backupTab = document.querySelector('[data-2fa-method="backup"]');
                    const emailTab = document.querySelector('[data-2fa-method="email"]');

                    if (totpTab) totpTab.style.display = res.methods.totp ? 'inline-block' : 'none';
                    if (backupTab) backupTab.style.display = res.methods.backup ? 'inline-block' : 'none';
                    if (emailTab) emailTab.style.display = res.methods.email ? 'inline-block' : 'none';

                    set2faTab(res.methods.totp ? 'totp' : 'email');
                    const outbox = document.getElementById('twoFactorDevOutbox');
                    if (outbox) outbox.style.display = 'none';
                    openOverlay('twoFactorOverlay');
                    return;
                }

                closeOverlay('loginOverlay');
                showToast(`Bem-vindo de volta, ${res.user.name}!`, 'success');
                if (!res.user.emailVerified) {
                    openOverlay('verifyEmailOverlay');
                }
            } catch (err) {
                if (errEl) errEl.textContent = err.message;
            }
        });

        // Submissão 2FA Login
        document.getElementById('twoFactorForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const errEl = document.getElementById('twoFactorErrorMsg');
            if (errEl) errEl.textContent = '';
            const code = document.getElementById('twoFactorCodeInput').value;

            try {
                const res = await apiFetch('/api/auth/2fa/verify-login', {
                    method: 'POST',
                    body: {
                        challengeToken: active2faChallengeToken,
                        code,
                        method: active2faMethod
                    }
                });
                active2faChallengeToken = null;
                document.getElementById('twoFactorCodeInput').value = '';
                closeOverlay('twoFactorOverlay');
                showToast(res.message, 'success');
            } catch (err) {
                if (errEl) errEl.textContent = err.message;
            }
        });

        document.getElementById('sendLoginEmail2faBtn')?.addEventListener('click', async () => {
            if (!active2faChallengeToken) return;
            try {
                const res = await apiFetch('/api/auth/2fa/send-email-code', {
                    method: 'POST',
                    body: { challengeToken: active2faChallengeToken }
                });
                showToast(res.message, 'success');
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        document.getElementById('preview2faOutboxBtn')?.addEventListener('click', async () => {
            if (!active2faChallengeToken) return;
            const box = document.getElementById('twoFactorDevOutbox');
            try {
                const res = await apiFetch(`/api/auth/dev-outbox?challengeToken=${encodeURIComponent(active2faChallengeToken)}`);
                if (box) {
                    box.style.display = 'block';
                    box.textContent = res.emails?.[0]?.text_body || 'Nenhum email na caixa local. Clique primeiro em "Enviar código".';
                }
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Submissão Registo
        document.getElementById('registerForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const errEl = document.getElementById('registerErrorMsg');
            if (errEl) errEl.textContent = '';

            try {
                const res = await apiFetch('/api/auth/register', {
                    method: 'POST',
                    body: {
                        name: document.getElementById('reg-name').value,
                        email: document.getElementById('reg-email').value,
                        birthDate: document.getElementById('reg-birthdate').value,
                        password: document.getElementById('reg-password').value,
                        acceptedTerms: document.getElementById('reg-terms').checked
                    }
                });
                showToast(res.message, 'success');
                openOverlay('verifyEmailOverlay');
            } catch (err) {
                if (errEl) errEl.textContent = err.message;
            }
        });

        // Submissão Verificação de Email
        document.getElementById('verifyEmailForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const errEl = document.getElementById('verifyEmailErrorMsg');
            if (errEl) errEl.textContent = '';
            try {
                const code = document.getElementById('verifyEmailCodeInput').value;
                const res = await apiFetch('/api/auth/verify-email', {
                    method: 'POST',
                    body: { code }
                });
                closeOverlay('verifyEmailOverlay');
                showToast(res.message, 'success');
                document.dispatchEvent(new CustomEvent('sobrosa:wallet-updated'));
            } catch (err) {
                if (errEl) errEl.textContent = err.message;
            }
        });

        document.getElementById('resendVerifyEmailBtn')?.addEventListener('click', async () => {
            try {
                const res = await apiFetch('/api/auth/resend-verification', { method: 'POST' });
                showToast(res.message, 'success');
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        document.getElementById('previewVerifyOutboxBtn')?.addEventListener('click', async () => {
            const box = document.getElementById('verifyDevOutbox');
            try {
                const res = await apiFetch('/api/auth/dev-outbox');
                if (box) {
                    box.style.display = 'block';
                    box.textContent = res.emails?.[0]?.text_body || 'Sem emails recentes.';
                }
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Submissão Depósito
        document.getElementById('depositForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const errEl = document.getElementById('depositErrorMsg');
            if (errEl) errEl.textContent = '';

            const amountEur = Number(document.getElementById('depositAmountInput').value);
            const methodEl = document.querySelector('input[name="depositMethod"]:checked');
            const paymentMethod = methodEl ? methodEl.value : 'mb_way';
            const promoCode = document.getElementById('depositPromoSelect').value || null;

            try {
                const res = await apiFetch('/api/payments/deposit/create', {
                    method: 'POST',
                    body: {
                        amountEur,
                        paymentMethod,
                        promoCode,
                        idempotencyKey: `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
                    }
                });

                if (res.provider === 'stripe' && res.checkoutUrl) {
                    window.location.href = res.checkoutUrl;
                    return;
                }

                pendingSandboxOrderUid = res.orderUid;
                const sbxBox = document.getElementById('sandboxConfirmBox');
                const submitBtn = document.getElementById('depositSubmitBtn');
                if (submitBtn) submitBtn.style.display = 'none';

                // Fluxo Real Direto (MB WAY ou Transferência Bancária IBAN com aprovação Admin)
                if (res.provider === 'manual' && res.destination) {
                    const esc = window.SobrosaAPI.escapeHtml;
                    const dest = res.destination;
                    const destRows = dest.type === 'mb_way'
                        ? `
                            <div>
                                <span>Enviar MB WAY para:</span>
                                <strong>${esc(dest.mbwayPhone)} <button type="button" class="btn btn-outline btn-sm" style="padding:2px 8px; margin-left:6px;" data-copy-text="${esc(dest.mbwayPhone)}">Copiar</button></strong>
                            </div>
                            <div><span>Titular:</span> <strong>${esc(dest.accountHolder)}</strong></div>
                        `
                        : `
                            <div style="flex-direction:column; gap:4px;">
                                <span>IBAN Destino (${esc(dest.bankName)}):</span>
                                <strong style="font-family:monospace; font-size:0.85rem; word-break:break-all;">
                                    ${esc(dest.iban)}
                                    <button type="button" class="btn btn-outline btn-sm" style="padding:2px 8px; margin-left:6px;" data-copy-text="${esc(dest.ibanRaw)}">Copiar</button>
                                </strong>
                            </div>
                            <div><span>Titular:</span> <strong>${esc(dest.accountHolder)}</strong></div>
                        `;

                    if (sbxBox) {
                        sbxBox.style.display = 'block';
                        sbxBox.innerHTML = `
                            <h4 style="color:var(--gold); margin-bottom:6px;">
                                <i class="fa-solid fa-money-bill-transfer"></i> Dados para Pagamento (€${esc(res.amountEur)})
                            </h4>
                            <p style="font-size:0.8rem; color:#cbd5e1; margin-bottom:8px;">${esc(dest.instructions || '')}</p>
                            <div class="mb-ref-grid">
                                ${destRows}
                                <div><span>Montante Exato:</span> <strong class="text-gold">€${esc(res.amountEur)}</strong></div>
                                <div>
                                    <span>Descrição / Referência:</span>
                                    <strong style="color:#4ade80; font-family:monospace;">
                                        ${esc(res.paymentReference)}
                                        <button type="button" class="btn btn-outline btn-sm" style="padding:2px 8px; margin-left:6px;" data-copy-text="${esc(res.paymentReference)}">Copiar</button>
                                    </strong>
                                </div>
                            </div>
                            <div class="form-group" style="margin-top:12px; margin-bottom:10px;">
                                <label for="manualSenderInput">O seu Nº MB WAY ou Nome do Titular que enviou *</label>
                                <input type="text" id="manualSenderInput" placeholder="${dest.type === 'mb_way' ? 'Ex: 912 345 678 (João Silva)' : 'Ex: João Manuel Silva'}">
                            </div>
                            <div class="form-group" style="margin-bottom:12px;">
                                <label for="manualProofInput">Hora ou Nº Operação / Comprovativo (Opcional)</label>
                                <input type="text" id="manualProofInput" placeholder="Ex: Enviado às 21:45 / ID SIBS">
                            </div>
                            <button type="button" class="btn btn-primary" id="submitManualProofBtn" style="width:100%; justify-content:center;">
                                <i class="fa-solid fa-paper-plane"></i> Já Enviei €${esc(res.amountEur)} — Confirmar Envio
                            </button>
                        `;
                    }
                    return;
                }

                // Apresentar detalhes Sandbox (apenas em ambiente de testes automatizados)
                let detailHtml = '';
                if (res.paymentMethod === 'multibanco' && res.paymentInstructions) {
                    detailHtml = `
                        <div class="mb-ref-grid">
                            <div><span>Entidade:</span> <strong>${window.SobrosaAPI.escapeHtml(res.paymentInstructions.entity)}</strong></div>
                            <div><span>Referência:</span> <strong>${window.SobrosaAPI.escapeHtml(res.paymentInstructions.reference)}</strong></div>
                            <div><span>Montante:</span> <strong>€${window.SobrosaAPI.escapeHtml(res.paymentInstructions.amountEur)}</strong></div>
                        </div>`;
                } else if (res.paymentInstructions?.notice) {
                    detailHtml = `<p>${window.SobrosaAPI.escapeHtml(res.paymentInstructions.notice)}</p>`;
                } else if (res.paymentInstructions?.card3DS) {
                    detailHtml = `<p>${window.SobrosaAPI.escapeHtml(res.paymentInstructions.card3DS)}</p>`;
                }

                if (sbxBox) {
                    sbxBox.style.display = 'block';
                    sbxBox.innerHTML = `
                        <h4><i class="fa-solid fa-shield-check text-gold"></i> Ordem #${window.SobrosaAPI.escapeHtml(res.orderUid.slice(0, 12))} Criada</h4>
                        ${detailHtml}
                        <button type="button" class="btn btn-primary" id="confirmSandboxPayBtn" style="width:100%; justify-content:center; margin-top:12px;">
                            <i class="fa-solid fa-check-double"></i> Simular Liquidação Bancária (€${window.SobrosaAPI.escapeHtml(res.amountEur)})
                        </button>
                    `;
                }
            } catch (err) {
                if (errEl) errEl.textContent = err.message;
            }
        });
    });
})();