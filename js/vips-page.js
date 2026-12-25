// Controlador Clube VIP (Vips.html) — Estatuto em tempo real, Adesão com Saldo Real & Resgate de Cashback
(function () {
    'use strict';

    const TIER_ORDER = ['BRONZE', 'PRATA', 'OURO', 'DIAMANTE'];

    function renderVipState(state) {
        const summaryBox = document.getElementById('vipUserSummaryBox');
        const cashbackBtn = document.getElementById('claimVipCashbackBtn');

        document.querySelectorAll('[data-vip-upgrade]').forEach((btn) => {
            const targetTier = btn.dataset.vipUpgrade;
            if (!state.authenticated || !state.user) {
                btn.textContent = 'Entrar para Aderir';
                btn.disabled = false;
                return;
            }
            const userIdx = TIER_ORDER.indexOf(state.user.vipTier);
            const cardIdx = TIER_ORDER.indexOf(targetTier);
            if (cardIdx < userIdx) {
                btn.textContent = 'Nível Desbloqueado';
                btn.disabled = true;
            } else if (cardIdx === userIdx) {
                btn.textContent = 'O Seu Nível Atual';
                btn.disabled = true;
            } else {
                const cost = btn.dataset.vipCostEur;
                btn.textContent = `Subir Agora (€${cost})`;
                btn.disabled = false;
            }
        });

        if (!summaryBox) return;
        if (!state.authenticated || !state.user) {
            summaryBox.innerHTML = `
                <p style="color:#cbd5e1; margin-bottom:12px;">Inicie sessão para consultar o seu nível VIP e resgatar Cashback acumulado.</p>
                <button type="button" class="btn btn-gradient" data-open-overlay="loginOverlay">Entrar no Clube VIP</button>
            `;
            return;
        }

        const u = state.user;
        const cashbackEur = window.SobrosaAPI.formatEurFromCents(u.cashbackAvailableCents);
        const depositedEur = window.SobrosaAPI.formatEurFromCents(u.totalDepositedCents);

        summaryBox.innerHTML = `
            <div style="display:flex; flex-wrap:wrap; gap:20px; align-items:center; justify-content:space-between;">
                <div>
                    <span class="status-pill pill-ok">ESTATUTO ATUAL: <strong id="vipCurrentName"></strong></span>
                    <p style="color:#9ca3af; font-size:0.88rem; margin-top:6px;">
                        Total Depositado: <strong style="color:white;">€${depositedEur}</strong> • Cashback Disponível: <strong class="text-gold">€${cashbackEur}</strong>
                    </p>
                </div>
                <button type="button" class="btn btn-gold-sm" id="claimVipCashbackBtn" ${u.cashbackAvailableCents < 10 ? 'disabled style="opacity:0.5;cursor:not-allowed;"' : ''}>
                    <i class="fa-solid fa-coins"></i> Resgatar Cashback (€${cashbackEur})
                </button>
            </div>
        `;
        summaryBox.querySelector('#vipCurrentName').textContent = u.vipTier;
    }

    document.addEventListener('DOMContentLoaded', () => {
        const { onStateChange, apiFetch, showToast, state } = window.SobrosaAPI;
        onStateChange(renderVipState);

        document.getElementById('scrollMyVipBtn')?.addEventListener('click', () => {
            document.getElementById('vipTiersSection')?.scrollIntoView({ behavior: 'smooth' });
        });

        document.addEventListener('click', async (e) => {
            const upgBtn = e.target.closest('[data-vip-upgrade]');
            if (upgBtn) {
                if (!state.authenticated) {
                    window.SobrosaModals?.openLogin();
                    return;
                }
                const tier = upgBtn.dataset.vipUpgrade;
                upgBtn.disabled = true;
                try {
                    const res = await apiFetch('/api/vip/upgrade', {
                        method: 'POST',
                        body: { tier }
                    });
                    showToast(res.message, 'success');
                } catch (err) {
                    upgBtn.disabled = false;
                    showToast(err.message, 'error');
                    if (err.code === 'EMAIL_NOT_VERIFIED') window.SobrosaModals?.openVerifyEmail();
                }
                return;
            }

            if (e.target.closest('#claimVipCashbackBtn')) {
                const btn = e.target.closest('#claimVipCashbackBtn');
                btn.disabled = true;
                try {
                    const res = await apiFetch('/api/vip/claim-cashback', { method: 'POST' });
                    showToast(res.message, 'success');
                } catch (err) {
                    btn.disabled = false;
                    showToast(err.message, 'error');
                }
            }
        });
    });
})();
