// Roleta Royal — Roleta Europeia (0–36, RTP 97.30%) • Server-Authoritative & Provably Fair
(function () {
    'use strict';

    const RED_NUMBERS = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);

    const els = {
        balance: document.getElementById('userBalance'),
        walletToggle: document.getElementById('gameWalletToggle'),
        walletLabel: document.getElementById('gameWalletLabel'),
        depositBtn: document.getElementById('gameDepositBtn'),
        numbersGrid: document.getElementById('rouletteNumbersGrid'),
        wheelCircle: document.getElementById('wheelResultCircle'),
        totalBetText: document.getElementById('rouletteTotalBet'),
        spinBtn: document.getElementById('spinRouletteBtn'),
        clearBtn: document.getElementById('clearRouletteBtn'),
        msg: document.getElementById('rouletteMessage'),
        recentBar: document.getElementById('rouletteRecentBar'),
        pfHash: document.getElementById('pfHashText'),
        pfNonce: document.getElementById('pfNonceText')
    };

    let selectedChipEur = 5;
    let spinning = false;
    // Map chaveAposta -> { type, number, amountEur }
    const placedBets = new Map();

    function syncWalletHeader() {
        const { state, formatEurFromCents, getActiveBalanceCents } = window.SobrosaAPI;
        if (!state.loaded) return;
        if (!state.authenticated) {
            if (els.balance) els.balance.textContent = '0,00';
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

    function buildRouletteBoard() {
        if (!els.numbersGrid) return;
        els.numbersGrid.innerHTML = '';

        // Casa Zero (0)
        const zeroEl = document.createElement('div');
        zeroEl.className = 'rl-cell rl-zero';
        zeroEl.dataset.betKey = 'straight:0';
        zeroEl.dataset.betType = 'straight';
        zeroEl.dataset.betNumber = '0';
        zeroEl.textContent = '0';
        els.numbersGrid.appendChild(zeroEl);

        // 3 linhas horizontais da mesa europeia (3,6..36 | 2,5..35 | 1,4..34)
        const rows = [3, 2, 1];
        for (const startRow of rows) {
            for (let col = 0; col < 12; col++) {
                const num = startRow + col * 3;
                const isRed = RED_NUMBERS.has(num);
                const cell = document.createElement('div');
                cell.className = `rl-cell ${isRed ? 'rl-red' : 'rl-black'}`;
                cell.dataset.betKey = `straight:${num}`;
                cell.dataset.betType = 'straight';
                cell.dataset.betNumber = String(num);
                cell.textContent = String(num);
                els.numbersGrid.appendChild(cell);
            }
        }
    }

    function updateBoardBadges() {
        document.querySelectorAll('.rl-chip-badge').forEach((b) => b.remove());
        let total = 0;
        for (const [key, bet] of placedBets.entries()) {
            total += bet.amountEur;
            const target = document.querySelector(`[data-bet-key="${key}"]`);
            if (target) {
                const badge = document.createElement('span');
                badge.className = 'rl-chip-badge';
                badge.textContent = `€${bet.amountEur}`;
                target.appendChild(badge);
            }
        }
        if (els.totalBetText) {
            els.totalBetText.textContent = `€${total.toFixed(2)}`;
        }
    }

    function placeChipOnTarget(el) {
        if (spinning) return;
        const key = el.dataset.betKey;
        const type = el.dataset.betType;
        const number = el.dataset.betNumber !== undefined ? parseInt(el.dataset.betNumber, 10) : null;

        let currentTotal = 0;
        for (const b of placedBets.values()) currentTotal += b.amountEur;
        if (currentTotal + selectedChipEur > 1000) {
            window.SobrosaAPI.showToast('Limite máximo total na mesa é €1.000.00.', 'error');
            return;
        }

        const existing = placedBets.get(key);
        if (existing) {
            existing.amountEur += selectedChipEur;
        } else {
            placedBets.set(key, { type, number, amountEur: selectedChipEur });
        }
        updateBoardBadges();
    }

    function addRecentNumberPill(num, color) {
        if (!els.recentBar) return;
        const pill = document.createElement('span');
        const cls = color === 'green' ? 'pill-green' : color === 'red' ? 'pill-red' : 'pill-gold';
        pill.className = `history-pill ${cls}`;
        pill.textContent = String(num);
        els.recentBar.prepend(pill);
        while (els.recentBar.children.length > 10) {
            els.recentBar.lastElementChild.remove();
        }
    }

    async function spinWheel() {
        if (spinning) return;
        const { state, apiFetch, showToast } = window.SobrosaAPI;
        if (!state.authenticated) {
            showToast('Inicie sessão para jogar na Roleta Royal.', 'error');
            window.SobrosaModals?.openLogin();
            return;
        }
        if (placedBets.size === 0) {
            showToast('Coloque pelo menos uma ficha na mesa antes de girar a roleta.', 'error');
            return;
        }

        spinning = true;
        els.spinBtn.disabled = true;
        if (els.msg) {
            els.msg.textContent = 'A bola está a girar na roda europeia...';
            els.msg.style.color = '#fbbf24';
        }

        // Animação visual rápida na roda
        const animTimer = setInterval(() => {
            if (els.wheelCircle) {
                const randN = Math.floor(Math.random() * 37);
                els.wheelCircle.textContent = String(randN);
            }
        }, 65);

        try {
            const betsPayload = Array.from(placedBets.values());
            const [res] = await Promise.all([
                apiFetch('/api/games/roulette/spin', {
                    method: 'POST',
                    body: {
                        wallet: state.wallet,
                        bets: betsPayload
                    }
                }),
                new Promise((r) => setTimeout(r, 550))
            ]);

            clearInterval(animTimer);

            if (els.wheelCircle) {
                els.wheelCircle.textContent = String(res.winningNumber);
                els.wheelCircle.className = `wheel-result-circle wheel-${res.winningColor}`;
            }

            addRecentNumberPill(res.winningNumber, res.winningColor);

            const colorPt = res.winningColor === 'red' ? 'Vermelho' : res.winningColor === 'black' ? 'Preto' : 'Verde';
            if (res.payoutCents > 0) {
                els.msg.textContent = `Saiu ${res.winningNumber} (${colorPt}) — GANHOU €${res.payoutEur}!`;
                els.msg.style.color = '#4ade80';
                showToast(`Roleta Royal: Nº ${res.winningNumber} — Ganhou €${res.payoutEur}!`, 'success');
            } else {
                els.msg.textContent = `Saiu ${res.winningNumber} (${colorPt}) — Sem retorno nesta ronda.`;
                els.msg.style.color = '#9ca3af';
            }
        } catch (err) {
            clearInterval(animTimer);
            showToast(err.message, 'error');
            if (err.code === 'EMAIL_NOT_VERIFIED') {
                window.SobrosaModals?.openVerifyEmail();
            }
        } finally {
            spinning = false;
            els.spinBtn.disabled = false;
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        window.SobrosaAPI.onStateChange(syncWalletHeader);
        buildRouletteBoard();

        document.querySelectorAll('.chip-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('.chip-btn').forEach((b) => b.classList.remove('active'));
                btn.classList.add('active');
                selectedChipEur = parseInt(btn.dataset.chipVal, 10);
            });
        });

        document.getElementById('rouletteBettingArea')?.addEventListener('click', (e) => {
            const target = e.target.closest('[data-bet-key]');
            if (target) placeChipOnTarget(target);
        });

        els.clearBtn?.addEventListener('click', () => {
            if (spinning) return;
            placedBets.clear();
            updateBoardBadges();
        });

        els.spinBtn?.addEventListener('click', spinWheel);
        els.walletToggle?.addEventListener('click', () => {
            if (spinning) return;
            const { state, setWalletMode } = window.SobrosaAPI;
            setWalletMode(state.wallet === 'demo' ? 'real' : 'demo');
        });
        els.depositBtn?.addEventListener('click', () => window.SobrosaModals?.openDeposit());
    });
})();
