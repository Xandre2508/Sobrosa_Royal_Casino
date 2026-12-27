// Controlador do Painel de Administração, Tesouraria MB WAY/IBAN & SIEM de Cibersegurança (Admin.html)
(function () {
    'use strict';

    let formHydrated = false;

    async function loadAdminDashboard() {
        const { apiFetch, formatEurFromCents, showToast } = window.SobrosaAPI;
        const guard = document.getElementById('adminAccessDenied');
        const content = document.getElementById('adminMainShell');

        try {
            const res = await apiFetch('/api/admin/overview');
            if (guard) guard.style.display = 'none';
            if (content) content.style.display = 'block';

            const m = res.metrics;
            document.getElementById('admTotalUsers').textContent = String(m.total_users || 0);
            document.getElementById('admVerifiedUsers').textContent = `${m.verified_users || 0} email / ${m.mfa_users || 0} com 2FA`;
            document.getElementById('admTotalDeposits').textContent = `€ ${formatEurFromCents(m.total_deposits_cents)}`;
            document.getElementById('admHouseGgr').textContent = `€ ${formatEurFromCents(m.houseGgrCents)}`;

            // Estado Cloud Storage
            const cloudBadge = document.getElementById('admCloudDbBadge');
            const cloudNotice = document.getElementById('admCloudStorageNotice');
            if (cloudBadge && res.cloudStorage) {
                if (res.cloudStorage.connected) {
                    cloudBadge.className = 'status-pill pill-ok';
                    cloudBadge.textContent = `Cloud DB Ativa (${res.cloudStorage.provider.toUpperCase()})`;
                    if (cloudNotice) cloudNotice.style.display = 'none';
                } else if (res.cloudStorage.isVercel) {
                    cloudBadge.className = 'status-pill pill-pending';
                    cloudBadge.textContent = 'BD Efêmera (/tmp) — Ligue Vercel Storage';
                    if (cloudNotice) cloudNotice.style.display = 'block';
                } else {
                    cloudBadge.className = 'status-pill pill-ok';
                    cloudBadge.textContent = 'SQLite Persistente Local';
                    if (cloudNotice) cloudNotice.style.display = 'none';
                }
            }

            // Preencher formulário de configuração MB WAY / IBAN
            if (res.paymentSettings && !formHydrated) {
                const ps = res.paymentSettings;
                document.getElementById('admMbwayInput').value = ps.mbwayPhone || '';
                document.getElementById('admIbanInput').value = ps.iban || '';
                document.getElementById('admHolderInput').value = ps.accountHolder || '';
                document.getElementById('admBankInput').value = ps.bankName || '';
                document.getElementById('admInstructionsInput').value = ps.instructions || '';
                document.getElementById('admPaymentsEnabledCheck').checked = ps.enabled !== false;
                formHydrated = true;
            }

            // 1. Depósitos MB WAY / Transferência Pendentes
            const depCountBadge = document.getElementById('admPendingDepositsCount');
            const pendingDeps = res.pendingDeposits || [];
            if (depCountBadge) {
                depCountBadge.textContent = `${pendingDeps.length} Pendente(s)`;
                depCountBadge.className = `status-pill ${pendingDeps.length > 0 ? 'pill-pending' : 'pill-ok'}`;
            }

            const depBody = document.getElementById('admPendingDepositsBody');
            if (depBody) {
                depBody.innerHTML = '';
                if (!pendingDeps.length) {
                    depBody.innerHTML = '<tr><td colspan="6" style="color:#64748b;">Sem depósitos MB WAY ou Transferência pendentes de aprovação.</td></tr>';
                } else {
                    pendingDeps.forEach((d) => {
                        const tr = document.createElement('tr');
                        const methodLabel = d.payment_method === 'bank_transfer' ? 'TRANSFERÊNCIA IBAN' : 'MB WAY';
                        const hasProof = d.status === 'pending_review';
                        tr.innerHTML = `
                            <td>${new Date(d.proof_submitted_at || d.created_at).toLocaleString('pt-PT')}</td>
                            <td style="font-family:monospace; font-weight:800; color:var(--gold);" class="d-ref"></td>
                            <td class="d-user"></td>
                            <td class="d-sender"></td>
                            <td class="d-amt" style="font-weight:800; color:#4ade80;"></td>
                            <td>
                                <span class="status-pill ${hasProof ? 'pill-ok' : 'pill-pending'}" style="margin-bottom:6px; display:inline-block;">
                                    ${hasProof ? 'COMPROVATIVO ENVIADO' : 'AGUARDA ENVIO'}
                                </span><br>
                                <button type="button" class="btn btn-gold-sm" data-dep-action="approve" data-dep-uid="${d.order_uid}">
                                    Confirmar & Creditar
                                </button>
                                <button type="button" class="btn btn-outline btn-sm" data-dep-action="reject" data-dep-uid="${d.order_uid}" style="margin-left:6px; color:#f87171;">
                                    Rejeitar
                                </button>
                            </td>
                        `;
                        tr.querySelector('.d-ref').textContent = d.payment_reference || d.order_uid.slice(0, 12);
                        tr.querySelector('.d-user').textContent = `${d.user_name} (${d.user_email})`;
                        const senderDetail = d.sender_info
                            ? `${methodLabel} — De: ${d.sender_info}${d.proof_reference ? ' [' + d.proof_reference + ']' : ''}`
                            : `${methodLabel} (ainda não clicou em Confirmar Envio)`;
                        tr.querySelector('.d-sender').textContent = senderDetail;
                        tr.querySelector('.d-amt').textContent = `€${formatEurFromCents(d.amount_cents)}${d.promo_code ? ' + ' + d.promo_code : ''}`;
                        depBody.appendChild(tr);
                    });
                }
            }

            // 2. Levantamentos SEPA Pendentes
            const wdBody = document.getElementById('admPendingWithdrawalsBody');
            wdBody.innerHTML = '';
            if (!res.pendingWithdrawals?.length) {
                wdBody.innerHTML = '<tr><td colspan="6" style="color:#64748b;">Sem levantamentos pendentes de aprovação.</td></tr>';
            } else {
                res.pendingWithdrawals.forEach((w) => {
                    const tr = document.createElement('tr');
                    tr.innerHTML = `
                        <td>${new Date(w.created_at).toLocaleString('pt-PT')}</td>
                        <td class="c-email"></td>
                        <td class="c-iban" style="font-family:monospace;"></td>
                        <td style="font-weight:700; color:var(--gold);">€${formatEurFromCents(w.amount_cents)}</td>
                        <td><span class="status-pill pill-ok">${w.kyc_status}</span></td>
                        <td>
                            <button type="button" class="btn btn-gold-sm" data-wd-action="approve" data-wd-uid="${w.withdrawal_uid}">Aprovar</button>
                            <button type="button" class="btn btn-outline btn-sm" data-wd-action="reject" data-wd-uid="${w.withdrawal_uid}" style="margin-left:6px; color:#f87171;">Rejeitar</button>
                        </td>
                    `;
                    tr.querySelector('.c-email').textContent = `${w.account_holder} (${w.user_email})`;
                    tr.querySelector('.c-iban').textContent = w.iban;
                    wdBody.appendChild(tr);
                });
            }

            // 3. Utilizadores registados
            const usrBody = document.getElementById('admUsersTableBody');
            usrBody.innerHTML = '';
            (res.recentUsers || []).forEach((u) => {
                const tr = document.createElement('tr');
                tr.innerHTML = `
                    <td class="u-name"></td>
                    <td class="u-email"></td>
                    <td>${u.vip_tier}</td>
                    <td>${u.email_verified ? '✅' : '⏳'}</td>
                    <td>${u.totp_enabled || u.email_2fa_enabled ? '🛡️ 2FA' : '—'}</td>
                    <td>€${formatEurFromCents(u.balance_cents)}</td>
                `;
                tr.querySelector('.u-name').textContent = `${u.name} (${u.role})`;
                tr.querySelector('.u-email').textContent = u.email;
                usrBody.appendChild(tr);
            });

            // 4. Registos SIEM / Audit Logs
            const audBody = document.getElementById('admAuditLogsBody');
            audBody.innerHTML = '';
            (res.recentAudits || []).forEach((a) => {
                const tr = document.createElement('tr');
                const sevCls = a.severity === 'critical' ? 'pill-danger' : a.severity === 'warn' ? 'pill-pending' : 'pill-ok';
                tr.innerHTML = `
                    <td>${new Date(a.created_at).toLocaleString('pt-PT')}</td>
                    <td><span class="status-pill ${sevCls}">${a.severity.toUpperCase()}</span></td>
                    <td style="font-weight:700;" class="a-evt"></td>
                    <td class="a-usr"></td>
                    <td style="font-family:monospace; font-size:0.76rem;" class="a-ip"></td>
                `;
                tr.querySelector('.a-evt').textContent = a.event_type;
                tr.querySelector('.a-usr').textContent = a.user_email || 'Anónimo';
                tr.querySelector('.a-ip').textContent = a.ip_address || '-';
                audBody.appendChild(tr);
            });
        } catch (err) {
            if (guard) guard.style.display = 'block';
            if (content) content.style.display = 'none';
            if (err.status && err.status !== 401 && err.status !== 403) {
                showToast(err.message, 'error');
            }
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        const { onStateChange, apiFetch, showToast } = window.SobrosaAPI;

        onStateChange((st) => {
            if (st.loaded) loadAdminDashboard();
        });

        document.getElementById('refreshAdminBtn')?.addEventListener('click', loadAdminDashboard);

        // Guardar dados MB WAY e IBAN do proprietário
        document.getElementById('adminPaymentSettingsForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await apiFetch('/api/admin/payment-settings', {
                    method: 'POST',
                    body: {
                        enabled: document.getElementById('admPaymentsEnabledCheck').checked,
                        mbwayPhone: document.getElementById('admMbwayInput').value,
                        iban: document.getElementById('admIbanInput').value,
                        accountHolder: document.getElementById('admHolderInput').value,
                        bankName: document.getElementById('admBankInput').value,
                        instructions: document.getElementById('admInstructionsInput').value
                    }
                });
                showToast(res.message, 'success');
                loadAdminDashboard();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        // Aprovar / Rejeitar Depósitos e Levantamentos
        document.addEventListener('click', async (e) => {
            const depBtn = e.target.closest('[data-dep-action]');
            if (depBtn) {
                const orderUid = depBtn.dataset.depUid;
                const action = depBtn.dataset.depAction;
                depBtn.disabled = true;
                try {
                    const res = await apiFetch(`/api/admin/deposits/${encodeURIComponent(orderUid)}/review`, {
                        method: 'POST',
                        body: {
                            action,
                            note: action === 'approve'
                                ? 'Pagamento MB WAY / Transferência verificado e confirmado'
                                : 'Transferência não rececionada'
                        }
                    });
                    showToast(res.message, 'success');
                    loadAdminDashboard();
                } catch (err) {
                    depBtn.disabled = false;
                    showToast(err.message, 'error');
                }
                return;
            }

            const wdBtn = e.target.closest('[data-wd-action]');
            if (wdBtn) {
                const uid = wdBtn.dataset.wdUid;
                const action = wdBtn.dataset.wdAction;
                wdBtn.disabled = true;
                try {
                    const res = await apiFetch(`/api/admin/withdrawals/${encodeURIComponent(uid)}/review`, {
                        method: 'POST',
                        body: { action, note: action === 'approve' ? 'SEPA autorizado' : 'Recusado pela tesouraria' }
                    });
                    showToast(res.message, 'success');
                    loadAdminDashboard();
                } catch (err) {
                    wdBtn.disabled = false;
                    showToast(err.message, 'error');
                }
            }
        });
    });
})();
