// Centro de Conta, KYC, Carteira/Levantamentos SEPA, Cibersegurança 2FA (QR TOTP), Histórico & Jogo Responsável
(function () {
    'use strict';

    function switchTab(tabId) {
        document.querySelectorAll('.acc-tab-btn').forEach((b) => {
            b.classList.toggle('active', b.dataset.accTab === tabId);
        });
        document.querySelectorAll('.acc-panel').forEach((p) => {
            p.classList.toggle('active', p.id === `panel-${tabId}`);
        });
    }

    function renderAccountOverview(state) {
        const guestBox = document.getElementById('accountGuestGuard');
        const mainContent = document.getElementById('accountAuthenticatedShell');

        if (!state.loaded) return;

        if (!state.authenticated || !state.user) {
            if (guestBox) guestBox.style.display = 'block';
            if (mainContent) mainContent.style.display = 'none';
            return;
        }

        if (guestBox) guestBox.style.display = 'none';
        if (mainContent) mainContent.style.display = 'block';

        const u = state.user;
        const { formatEurFromCents } = window.SobrosaAPI;

        const setTxt = (id, val) => {
            const el = document.getElementById(id);
            if (el) el.textContent = val;
        };

        setTxt('accUserName', u.name);
        setTxt('accUserEmail', u.email);
        setTxt('accVipTier', u.vipTier);
        setTxt('accRealBalance', `€ ${formatEurFromCents(u.balanceCents)}`);
        setTxt('accDemoBalance', `€ ${formatEurFromCents(u.demoBalanceCents)}`);
        setTxt('accTotalDeposited', `€ ${formatEurFromCents(u.totalDepositedCents)}`);
        setTxt('accWageringRemaining', `€ ${formatEurFromCents(u.wageringRemainingCents)}`);

        setTxt('profileBirthDate', u.birthDate);
        setTxt('profileCreatedAt', new Date(u.createdAt).toLocaleDateString('pt-PT'));
        setTxt('profileMaskedNif', u.nif || 'Não submetido');
        setTxt('profileMaskedIban', u.iban || 'Não submetido');

        // Estado Email
        const emailBadge = document.getElementById('accEmailStatusPill');
        const verifyBtn = document.getElementById('accOpenVerifyEmailBtn');
        if (emailBadge) {
            emailBadge.className = `status-pill ${u.emailVerified ? 'pill-ok' : 'pill-pending'}`;
            emailBadge.textContent = u.emailVerified ? 'Email Verificado' : 'Email Não Verificado';
        }
        if (verifyBtn) verifyBtn.style.display = u.emailVerified ? 'none' : 'inline-flex';

        // Estado KYC
        const kycBadge = document.getElementById('accKycStatusPill');
        if (kycBadge) {
            kycBadge.className = `status-pill ${u.kycStatus === 'verified' ? 'pill-ok' : 'pill-pending'}`;
            kycBadge.textContent = u.kycStatus === 'verified' ? 'KYC Validado (NIF + IBAN)' : 'KYC Pendente';
        }

        // Estado 2FA
        const totpBadge = document.getElementById('accTotpStatusPill');
        const totpStartBox = document.getElementById('totpSetupActionArea');
        const totpDisableBox = document.getElementById('totpDisableForm');
        if (totpBadge) {
            totpBadge.className = `status-pill ${u.totpEnabled ? 'pill-ok' : 'pill-danger'}`;
            totpBadge.textContent = u.totpEnabled
                ? `2FA App Ativo (${u.backupCodesRemaining} códigos backup)`
                : '2FA App Inativo';
        }
        if (totpStartBox) totpStartBox.style.display = u.totpEnabled ? 'none' : 'block';
        if (totpDisableBox) totpDisableBox.style.display = u.totpEnabled ? 'block' : 'none';

        const email2faBadge = document.getElementById('accEmail2faStatusPill');
        const email2faToggleBtn = document.getElementById('toggleEmail2faBtn');
        if (email2faBadge) {
            email2faBadge.className = `status-pill ${u.email2faEnabled ? 'pill-ok' : 'pill-pending'}`;
            email2faBadge.textContent = u.email2faEnabled ? '2FA Email Ativo' : '2FA Email Inativo';
        }
        if (email2faToggleBtn) {
            email2faToggleBtn.textContent = u.email2faEnabled ? 'Desativar 2FA por Email' : 'Ativar 2FA por Email';
        }

        // Campo 2FA no Levantamento e na alteração de senha
        const wdTotpGroup = document.getElementById('withdrawTotpGroup');
        if (wdTotpGroup) wdTotpGroup.style.display = u.totpEnabled ? 'block' : 'none';
        const pwTotpGroup = document.getElementById('pwChangeTotpGroup');
        if (pwTotpGroup) pwTotpGroup.style.display = u.totpEnabled ? 'block' : 'none';

        // Jogo Responsável
        const limitInput = document.getElementById('rgDailyLimitInput');
        if (limitInput && !limitInput.dataset.edited) {
            limitInput.value = String(Math.round(u.dailyDepositLimitCents / 100));
        }
        const rgStatus = document.getElementById('rgExclusionStatus');
        if (rgStatus) {
            rgStatus.textContent = u.selfExcludedUntil
                ? `Autoexclusão ativa até: ${u.selfExcludedUntil === 'PERMANENT' ? 'Permanente' : new Date(u.selfExcludedUntil).toLocaleString('pt-PT')}`
                : 'Conta ativa sem restrições de autoexclusão.';
        }

        // Provably Fair
        if (u.provablyFair) {
            setTxt('accPfServerHash', u.provablyFair.serverSeedHash);
            setTxt('accPfNonce', String(u.provablyFair.nonce));
            const csInput = document.getElementById('pfClientSeedInput');
            if (csInput && !csInput.dataset.edited) csInput.value = u.provablyFair.clientSeed;
        }
    }

    async function loadFinancialHistory() {
        const { state, apiFetch, formatEurFromCents } = window.SobrosaAPI;
        if (!state.authenticated) return;
        try {
            const res = await apiFetch('/api/payments/history');
            const txBody = document.getElementById('txHistoryTableBody');
            if (txBody) {
                txBody.innerHTML = '';
                if (!res.transactions?.length) {
                    txBody.innerHTML = '<tr><td colspan="5" style="color:#64748b;">Sem movimentos registados.</td></tr>';
                } else {
                    res.transactions.forEach((tx) => {
                        const tr = document.createElement('tr');
                        const sign = tx.amount_cents >= 0 ? '+' : '-';
                        const color = tx.amount_cents >= 0 ? '#34d399' : '#f87171';
                        tr.innerHTML = `
                            <td>${new Date(tx.created_at).toLocaleString('pt-PT')}</td>
                            <td><span class="status-pill ${tx.wallet === 'real' ? 'pill-ok' : 'pill-pending'}">${tx.wallet.toUpperCase()}</span></td>
                            <td class="tx-desc"></td>
                            <td style="color:${color}; font-weight:700;">${sign} €${formatEurFromCents(Math.abs(tx.amount_cents))}</td>
                            <td>€${formatEurFromCents(tx.balance_after_cents)}</td>
                        `;
                        tr.querySelector('.tx-desc').textContent = tx.description;
                        txBody.appendChild(tr);
                    });
                }
            }

            const depBody = document.getElementById('depOrdersHistoryTableBody');
            if (depBody) {
                depBody.innerHTML = '';
                if (!res.depositOrders?.length) {
                    depBody.innerHTML = '<tr><td colspan="5" style="color:#64748b;">Nenhum pedido de depósito submetido.</td></tr>';
                } else {
                    res.depositOrders.forEach((d) => {
                        const tr = document.createElement('tr');
                        const pillCls = d.status === 'completed' ? 'pill-ok' : d.status === 'rejected' ? 'pill-danger' : 'pill-pending';
                        const statusLabel = d.status === 'completed'
                            ? 'APROVADO & CREDITADO'
                            : d.status === 'pending_review'
                                ? 'EM VERIFICAÇÃO ADMIN'
                                : d.status.toUpperCase();
                        const methodLabel = d.payment_method === 'bank_transfer' ? 'TRANSFERÊNCIA IBAN' : d.payment_method.toUpperCase();
                        tr.innerHTML = `
                            <td>${new Date(d.created_at).toLocaleString('pt-PT')}</td>
                            <td style="font-family:monospace; font-weight:700; color:var(--gold);" class="d-ref"></td>
                            <td class="d-meth"></td>
                            <td style="font-weight:700;">€${formatEurFromCents(d.amount_cents)}</td>
                            <td><span class="status-pill ${pillCls}">${statusLabel}</span></td>
                        `;
                        tr.querySelector('.d-ref').textContent = d.payment_reference || d.order_uid.slice(0, 12);
                        tr.querySelector('.d-meth').textContent = methodLabel;
                        depBody.appendChild(tr);
                    });
                }
            }

            const wdBody = document.getElementById('wdHistoryTableBody');
            if (wdBody) {
                wdBody.innerHTML = '';
                if (!res.withdrawals?.length) {
                    wdBody.innerHTML = '<tr><td colspan="4" style="color:#64748b;">Nenhum pedido de levantamento efetuado.</td></tr>';
                } else {
                    res.withdrawals.forEach((w) => {
                        const tr = document.createElement('tr');
                        const pillCls = w.status === 'approved' ? 'pill-ok' : w.status === 'rejected' ? 'pill-danger' : 'pill-pending';
                        tr.innerHTML = `
                            <td>${new Date(w.created_at).toLocaleString('pt-PT')}</td>
                            <td class="wd-iban"></td>
                            <td style="font-weight:700;">€${formatEurFromCents(w.amount_cents)}</td>
                            <td><span class="status-pill ${pillCls}">${w.status.toUpperCase()}</span></td>
                        `;
                        tr.querySelector('.wd-iban').textContent = w.iban;
                        wdBody.appendChild(tr);
                    });
                }
            }
        } catch (err) {
            console.error('[Load History Error]', err);
        }
    }

    async function loadGamesHistory() {
        const { state, apiFetch, formatEurFromCents } = window.SobrosaAPI;
        if (!state.authenticated) return;
        try {
            const res = await apiFetch('/api/games/history');
            const body = document.getElementById('betsHistoryTableBody');
            if (!body) return;
            body.innerHTML = '';
            if (!res.rounds?.length) {
                body.innerHTML = '<tr><td colspan="6" style="color:#64748b;">Ainda não realizou apostas.</td></tr>';
                return;
            }
            res.rounds.forEach((r) => {
                const tr = document.createElement('tr');
                const won = r.payoutCents > 0;
                tr.innerHTML = `
                    <td>${new Date(r.createdAt).toLocaleString('pt-PT')}</td>
                    <td style="text-transform:uppercase; font-weight:700;">${r.game} <small style="color:#94a3b8;">(${r.wallet})</small></td>
                    <td>€${formatEurFromCents(r.betCents)}</td>
                    <td>${r.multiplier}x</td>
                    <td style="color:${won ? '#34d399' : '#94a3b8'}; font-weight:700;">€${formatEurFromCents(r.payoutCents)}</td>
                    <td style="font-family:monospace; font-size:0.75rem;" class="pf-cell"></td>
                `;
                tr.querySelector('.pf-cell').textContent = r.serverSeed
                    ? `Seed: ${r.serverSeed.slice(0, 14)}… (#${r.nonce})`
                    : `Hash: ${r.serverSeedHash.slice(0, 14)}… (#${r.nonce})`;
                body.appendChild(tr);
            });
        } catch (err) {
            console.error('[Load Bets Error]', err);
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        const { onStateChange, apiFetch, showToast, state } = window.SobrosaAPI;

        if (window.location.hash === '#security') switchTab('security');
        else if (window.location.hash === '#wallet') switchTab('wallet');

        const params = new URLSearchParams(window.location.search);
        if (params.get('verified') === '1') {
            showToast('Endereço de email confirmado com sucesso!', 'success');
        } else if (params.get('verify_error')) {
            showToast('O link de verificação expirou. Solicite um novo código.', 'error');
        }

        onStateChange(async (st) => {
            renderAccountOverview(st);
            if (st.authenticated) {
                loadFinancialHistory();
                loadGamesHistory();

                // Reconciliação automática de retorno do Stripe Checkout
                const depOrder = params.get('deposit_order');
                if (depOrder && params.get('status') === 'success' && !window.__reconciledStripeOrder) {
                    window.__reconciledStripeOrder = true;
                    try {
                        const r = await apiFetch('/api/payments/verify-session', {
                            method: 'POST',
                            body: { orderUid: depOrder }
                        });
                        if (r.status === 'completed') {
                            showToast('Depósito Stripe confirmado e creditado na sua carteira!', 'success');
                            loadFinancialHistory();
                        }
                    } catch (_) {
                        // Ignorar
                    }
                }
            }
        });

        document.addEventListener('sobrosa:wallet-updated', () => {
            loadFinancialHistory();
        });

        document.querySelectorAll('.acc-tab-btn').forEach((btn) => {
            btn.addEventListener('click', () => switchTab(btn.dataset.accTab));
        });

        document.getElementById('accOpenVerifyEmailBtn')?.addEventListener('click', () => {
            window.SobrosaModals?.openVerifyEmail();
        });

        document.getElementById('resetDemoWalletBtn')?.addEventListener('click', async () => {
            try {
                const res = await apiFetch('/api/payments/demo/reset', { method: 'POST' });
                showToast(res.message, 'success');
                loadFinancialHistory();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Submissão KYC (NIF Mod-11 & IBAN Mod-97)
        document.getElementById('kycForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await apiFetch('/api/auth/kyc', {
                    method: 'POST',
                    body: {
                        nif: document.getElementById('kycNifInput').value,
                        phone: document.getElementById('kycPhoneInput').value,
                        iban: document.getElementById('kycIbanInput').value
                    }
                });
                showToast(res.message, 'success');
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Submissão Levantamento SEPA
        document.getElementById('withdrawForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await apiFetch('/api/payments/withdraw', {
                    method: 'POST',
                    body: {
                        amountEur: Number(document.getElementById('withdrawAmountInput').value),
                        iban: document.getElementById('withdrawIbanInput').value || undefined,
                        accountHolder: document.getElementById('withdrawHolderInput').value || undefined,
                        totpCode: document.getElementById('withdrawTotpInput').value || undefined
                    }
                });
                showToast(res.message, 'success');
                document.getElementById('withdrawForm').reset();
                loadFinancialHistory();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // 2FA TOTP Setup (Gerar QR Code Local)
        document.getElementById('startTotpSetupBtn')?.addEventListener('click', async () => {
            try {
                const res = await apiFetch('/api/auth/2fa/totp/setup', { method: 'POST' });
                const area = document.getElementById('totpQrDisplayArea');
                if (area) {
                    area.style.display = 'block';
                    document.getElementById('totpQrImg').src = res.qrCodeDataUrl;
                    document.getElementById('totpManualSecret').textContent = res.manualKey;
                }
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Ativar 2FA TOTP + Receber 8 Códigos Backup
        document.getElementById('activateTotpForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const code = document.getElementById('activateTotpCodeInput').value;
                const res = await apiFetch('/api/auth/2fa/totp/activate', {
                    method: 'POST',
                    body: { code }
                });
                showToast(res.message, 'success');
                document.getElementById('totpQrDisplayArea').style.display = 'none';

                const backupBox = document.getElementById('backupCodesResultBox');
                const grid = document.getElementById('backupCodesGrid');
                if (backupBox && grid) {
                    grid.innerHTML = '';
                    res.backupCodes.forEach((c) => {
                        const div = document.createElement('div');
                        div.textContent = c;
                        grid.appendChild(div);
                    });
                    backupBox.style.display = 'block';
                }
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Desativar 2FA TOTP
        document.getElementById('totpDisableForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await apiFetch('/api/auth/2fa/totp/disable', {
                    method: 'POST',
                    body: {
                        password: document.getElementById('disableTotpPassInput').value,
                        code: document.getElementById('disableTotpCodeInput').value
                    }
                });
                showToast(res.message, 'info');
                document.getElementById('totpDisableForm').reset();
                document.getElementById('backupCodesResultBox').style.display = 'none';
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Toggle 2FA por Email
        document.getElementById('email2faForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const enable = !state.user?.email2faEnabled;
                const res = await apiFetch('/api/auth/2fa/email/toggle', {
                    method: 'POST',
                    body: {
                        enabled: enable,
                        password: document.getElementById('email2faPassInput').value
                    }
                });
                showToast(res.message, 'success');
                document.getElementById('email2faPassInput').value = '';
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Alterar Palavra-passe
        document.getElementById('passwordChangeForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await apiFetch('/api/auth/password/change', {
                    method: 'POST',
                    body: {
                        currentPassword: document.getElementById('curPassInput').value,
                        newPassword: document.getElementById('newPassInput').value,
                        totpCode: document.getElementById('pwTotpCodeInput').value || undefined
                    }
                });
                showToast(res.message, 'success');
                document.getElementById('passwordChangeForm').reset();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Terminar todas as sessões
        document.getElementById('logoutAllSessionsBtn')?.addEventListener('click', async () => {
            try {
                const res = await apiFetch('/api/auth/logout-all', { method: 'POST' });
                window.SobrosaAPI.updateUserState(null);
                showToast(res.message, 'success');
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Rodar Semente Provably Fair
        document.getElementById('rotatePfSeedForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const clientSeed = document.getElementById('pfClientSeedInput').value;
                const res = await apiFetch('/api/games/provably-fair/rotate', {
                    method: 'POST',
                    body: { clientSeed }
                });
                showToast(res.message, 'success');
                const revealBox = document.getElementById('pfRevealedBox');
                if (revealBox && res.revealedPreviousSeed) {
                    revealBox.style.display = 'block';
                    revealBox.textContent =
                        `Semente Anterior Revelada:\nServer Seed: ${res.revealedPreviousSeed.serverSeed}\n` +
                        `SHA-256 Hash: ${res.revealedPreviousSeed.serverSeedHash}\n` +
                        `Client Seed: ${res.revealedPreviousSeed.clientSeed} (Nonces: ${res.revealedPreviousSeed.finalNonce})`;
                }
                loadGamesHistory();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Jogo Responsável
        document.getElementById('rgLimitsForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const dailyDepositLimitEur = Number(document.getElementById('rgDailyLimitInput').value);
                const selfExcludePeriod = document.getElementById('rgSelfExcludeSelect').value || undefined;
                const res = await apiFetch('/api/auth/responsible-gaming', {
                    method: 'POST',
                    body: { dailyDepositLimitEur, selfExcludePeriod }
                });
                showToast(res.message, 'success');
            } catch (err) {
                showToast(err.message, 'error');
            }
        });
    });
})();
