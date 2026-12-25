// Controlador de Promoções & Bónus (PromoçõesCasino.html)
(function () {
    'use strict';

    async function refreshPromoStates() {
        try {
            const res = await window.SobrosaAPI.apiFetch('/api/promotions');
            const claimedMap = new Map();
            (res.promotions || []).forEach((p) => claimedMap.set(p.code, p.claimed));

            document.querySelectorAll('[data-claim-promo]').forEach((btn) => {
                const code = btn.dataset.claimPromo;
                if (claimedMap.get(code)) {
                    btn.textContent = 'Já Reivindicado';
                    btn.disabled = true;
                }
            });
        } catch (_) {
            // Ignorar erro silenciosamente para visitantes
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        const { state, apiFetch, showToast, onStateChange } = window.SobrosaAPI;

        onStateChange(() => refreshPromoStates());

        document.addEventListener('click', async (e) => {
            const claimBtn = e.target.closest('[data-claim-promo]');
            if (!claimBtn) return;

            if (!state.authenticated) {
                showToast('Inicie sessão ou crie conta para ativar promoções.', 'info');
                window.SobrosaModals?.openLogin();
                return;
            }
            if (!state.user.emailVerified) {
                showToast('Verifique o seu email antes de ativar bónus.', 'error');
                window.SobrosaModals?.openVerifyEmail();
                return;
            }

            const code = claimBtn.dataset.claimPromo;
            // Bónus de depósito abrem diretamente a Caixa com a promoção selecionada
            if (code === 'WELCOME100' || code === 'MEGA500') {
                window.SobrosaModals?.openDeposit(code);
                return;
            }

            claimBtn.disabled = true;
            try {
                const res = await apiFetch('/api/promotions/claim', {
                    method: 'POST',
                    body: { promoCode: code }
                });
                showToast(res.message, 'success');
                await refreshPromoStates();
            } catch (err) {
                claimBtn.disabled = false;
                showToast(err.message, 'error');
                if (err.code === '2FA_REQUIRED') {
                    setTimeout(() => {
                        window.location.href = 'InformacoesJogador.html#security';
                    }, 1200);
                }
            }
        });
    });
})();
