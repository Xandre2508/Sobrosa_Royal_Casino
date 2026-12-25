// Space Crash — 100% Server-Authoritative & Provably Fair (Zero lógica RNG no cliente)
(function () {
    'use strict';

    const els = {
        balance: document.getElementById('userBalance'),
        walletToggle: document.getElementById('gameWalletToggle'),
        walletLabel: document.getElementById('gameWalletLabel'),
        depositBtn: document.getElementById('gameDepositBtn'),
        multiplier: document.getElementById('multiplier'),
        rocket: document.getElementById('rocket'),
        btn: document.getElementById('actionBtn'),
        input: document.getElementById('betAmount'),
        status: document.getElementById('statusMessage'),
        history: document.getElementById('historyBar'),
        winnings: document.getElementById('winningsDisplay'),
        pfHash: document.getElementById('pfHashText'),
        pfNonce: document.getElementById('pfNonceText')
    };

    let activeRoundUid = null;
    let startedAtLocalMs = 0;
    let animFrameId = null;
    let tickTimerId = null;
    let isRunning = false;
    let isCashingOut = false;
    let currentBetEur = 10;

    function crashMultiplierAtMs(elapsedMs) {
        if (elapsedMs <= 0) return 1.00;
        return Math.min(1000.00, Math.floor(Math.pow(Math.E, 0.00011 * elapsedMs) * 100) / 100);
    }

    function syncHeaderWallet() {
        const { state, formatEurFromCents, getActiveBalanceCents } = window.SobrosaAPI;
        if (!state.loaded) return;

        if (!state.authenticated) {
            if (els.balance) els.balance.textContent = '0,00';
            if (els.status) els.status.textContent = 'Inicie sessão para jogar Space Crash.';
            return;
        }

        const isDemo = state.wallet === 'demo';
        if (els.balance) els.balance.textContent = formatEurFromCents(getActiveBalanceCents());
        if (els.walletLabel) {
            els.walletLabel.textContent = isDemo ? 'MODO DEMO' : 'SALDO REAL';
            els.walletLabel.className = `wallet-badge ${isDemo ? 'pill-pending' : 'pill-ok'}`;
        }
        if (els.pfHash && state.user?.provablyFair) {
            els.pfHash.textContent = state.user.provablyFair.serverSeedHash.slice(0, 20) + '…';
            els.pfNonce.textContent = String(state.user.provablyFair.nonce);
        }
    }

    function addHistoryPill(multValue, won) {
        if (!els.history) return;
        const pill = document.createElement('span');
        const cls = multValue >= 5 ? 'pill-gold' : won ? 'pill-green' : 'pill-red';
        pill.className = `history-pill ${cls}`;
        pill.textContent = `${Number(multValue).toFixed(2)}x`;
        els.history.prepend(pill);
        while (els.history.children.length > 8) {
            els.history.lastElementChild.remove();
        }
    }

    function stopTimers() {
        if (animFrameId) cancelAnimationFrame(animFrameId);
        if (tickTimerId) clearInterval(tickTimerId);
        animFrameId = null;
        tickTimerId = null;
    }

    function renderLoop() {
        if (!isRunning) return;
        const elapsed = Date.now() - startedAtLocalMs;
        const mult = crashMultiplierAtMs(elapsed);
        if (els.multiplier) els.multiplier.textContent = `${mult.toFixed(2)}x`;
        if (els.btn && !isCashingOut) {
            els.btn.textContent = `RETIRAR (€${(currentBetEur * mult).toFixed(2)})`;
        }
        animFrameId = requestAnimationFrame(renderLoop);
    }

    function finishCrashUI(crashPoint) {
        stopTimers();
        isRunning = false;
        activeRoundUid = null;
        els.rocket?.classList.remove('flying');
        if (els.multiplier) {
            els.multiplier.style.color = '#ef4444';
            els.multiplier.textContent = `CRASH @ ${Number(crashPoint).toFixed(2)}x`;
        }
        if (els.status) els.status.textContent = `O foguetão explodiu a ${Number(crashPoint).toFixed(2)}x.`;
        addHistoryPill(crashPoint, false);

        if (els.btn) {
            els.btn.disabled = true;
            els.btn.className = 'btn btn-waiting';
            els.btn.textContent = 'AGUARDE...';
        }

        setTimeout(() => {
            if (els.btn) {
                els.btn.disabled = false;
                els.btn.className = 'btn btn-bet';
                els.btn.textContent = 'APOSTAR';
            }
            if (els.multiplier) {
                els.multiplier.style.color = 'white';
                els.multiplier.textContent = '1.00x';
            }
            if (els.winnings) els.winnings.textContent = '';
            if (els.status) els.status.textContent = 'Pronto para novo lançamento!';
        }, 1800);
    }

    function finishCashoutUI(cashoutMult, payoutEur, crashPoint) {
        stopTimers();
        isRunning = false;
        activeRoundUid = null;
        els.rocket?.classList.remove('flying');
        if (els.multiplier) {
            els.multiplier.style.color = '#4ade80';
            els.multiplier.textContent = `${Number(cashoutMult).toFixed(2)}x`;
        }
        if (els.winnings) els.winnings.textContent = `+ €${payoutEur}`;
        if (els.status) {
            els.status.textContent = `Retirado com sucesso a ${Number(cashoutMult).toFixed(2)}x! (Explodiria a ${Number(crashPoint).toFixed(2)}x)`;
        }
        addHistoryPill(cashoutMult, true);

        if (els.btn) {
            els.btn.disabled = false;
            els.btn.className = 'btn btn-bet';
            els.btn.textContent = 'NOVA APOSTA';
        }
    }

    async function pollServerTick() {
        if (!isRunning || !activeRoundUid || isCashingOut) return;
        try {
            const res = await window.SobrosaAPI.apiFetch(`/api/games/crash/tick?roundUid=${encodeURIComponent(activeRoundUid)}`);
            if (res.status === 'crashed') {
                finishCrashUI(res.crashPoint);
            }
        } catch (err) {
            console.error('[Crash Tick Error]', err);
        }
    }

    function beginFlight(roundUid, serverElapsedMs, betEur) {
        activeRoundUid = roundUid;
        currentBetEur = betEur;
        startedAtLocalMs = Date.now() - Math.max(0, serverElapsedMs);
        isRunning = true;
        isCashingOut = false;

        if (els.winnings) els.winnings.textContent = '';
        if (els.multiplier) els.multiplier.style.color = 'white';
        els.rocket?.classList.add('flying');
        if (els.status) els.status.textContent = 'Em voo espacial... retire antes da explosão!';
        if (els.btn) {
            els.btn.disabled = false;
            els.btn.className = 'btn btn-cashout';
            els.btn.textContent = 'RETIRAR';
        }

        stopTimers();
        animFrameId = requestAnimationFrame(renderLoop);
        tickTimerId = setInterval(pollServerTick, 350);
    }

    async function startGame() {
        const { state, apiFetch, showToast } = window.SobrosaAPI;
        if (!state.authenticated) {
            showToast('Efetue login para jogar Space Crash.', 'error');
            window.SobrosaModals?.openLogin();
            return;
        }

        const betEur = parseFloat(els.input?.value || '0');
        if (!Number.isFinite(betEur) || betEur < 1 || betEur > 1000) {
            showToast('A aposta deve situar-se entre €1.00 e €1.000.00.', 'error');
            return;
        }

        try {
            els.btn.disabled = true;
            const res = await apiFetch('/api/games/crash/start', {
                method: 'POST',
                body: {
                    betEur,
                    wallet: state.wallet
                }
            });

            if (res.status === 'crashed') {
                finishCrashUI(res.crashPoint);
                return;
            }

            const serverElapsed = (res.serverNowMs || res.startedAtMs) - res.startedAtMs;
            beginFlight(res.roundUid, serverElapsed, betEur);
        } catch (err) {
            els.btn.disabled = false;
            showToast(err.message, 'error');
            if (err.code === 'EMAIL_NOT_VERIFIED') {
                window.SobrosaModals?.openVerifyEmail();
            }
        }
    }

    async function cashOut() {
        if (!isRunning || !activeRoundUid || isCashingOut) return;
        isCashingOut = true;
        try {
            const res = await window.SobrosaAPI.apiFetch('/api/games/crash/cashout', {
                method: 'POST',
                body: { roundUid: activeRoundUid }
            });
            if (res.status === 'crashed') {
                window.SobrosaAPI.showToast(res.message, 'error');
                finishCrashUI(res.crashPoint);
            } else {
                window.SobrosaAPI.showToast(`Ganhou €${res.payoutEur} no Space Crash!`, 'success');
                finishCashoutUI(res.cashoutMultiplier, res.payoutEur, res.crashPoint);
            }
        } catch (err) {
            isCashingOut = false;
            window.SobrosaAPI.showToast(err.message, 'error');
        }
    }

    document.addEventListener('DOMContentLoaded', async () => {
        const { onStateChange, state, setWalletMode, apiFetch, showToast } = window.SobrosaAPI;

        onStateChange(syncHeaderWallet);

        document.querySelectorAll('[data-bet-factor]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (isRunning) return;
                const factor = parseFloat(btn.getAttribute('data-bet-factor'));
                let val = (parseFloat(els.input.value) || 10) * factor;
                val = Math.min(1000, Math.max(1, val));
                els.input.value = val.toFixed(2);
            });
        });

        els.walletToggle?.addEventListener('click', () => {
            if (isRunning) {
                showToast('Não pode mudar de carteira durante um voo ativo.', 'error');
                return;
            }
            setWalletMode(state.wallet === 'demo' ? 'real' : 'demo');
        });

        els.depositBtn?.addEventListener('click', () => {
            window.SobrosaModals?.openDeposit();
        });

        els.btn?.addEventListener('click', () => {
            if (!isRunning) startGame();
            else cashOut();
        });

        // Verificar ronda ativa ou histórico recente ao entrar na página
        setTimeout(async () => {
            if (!window.SobrosaAPI.state.authenticated) return;
            try {
                const res = await apiFetch('/api/games/crash/active');
                if (res.recentHistory && els.history) {
                    els.history.innerHTML = '';
                    [...res.recentHistory].reverse().forEach((h) => {
                        addHistoryPill(h.multiplier_x100 / 100, h.status === 'cashed_out');
                    });
                }
                if (res.activeRound) {
                    const r = res.activeRound;
                    if (els.input) els.input.value = r.betEur;
                    const elapsed = r.serverNowMs - r.startedAtMs;
                    beginFlight(r.roundUid, elapsed, parseFloat(r.betEur));
                }
            } catch (e) {
                console.error(e);
            }
        }, 250);
    });
})();
