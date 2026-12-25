// Controlador do Painel de Administração & SIEM de Cibersegurança (Admin.html)
(function () {
    'use strict';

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

            // Levantamentos pendentes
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

            // Utilizadores registados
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

            // Registos SIEM / Audit Logs de Cibersegurança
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

        document.addEventListener('click', async (e) => {
            const btn = e.target.closest('[data-wd-action]');
            if (!btn) return;
            const uid = btn.dataset.wdUid;
            const action = btn.dataset.wdAction;
            btn.disabled = true;
            try {
                const res = await apiFetch(`/api/admin/withdrawals/${encodeURIComponent(uid)}/review`, {
                    method: 'POST',
                    body: { action, note: action === 'approve' ? 'SEPA autorizado' : 'Recusado pela tesouraria' }
                });
                showToast(res.message, 'success');
                loadAdminDashboard();
            } catch (err) {
                btn.disabled = false;
                showToast(err.message, 'error');
            }
        });
    });
})();
