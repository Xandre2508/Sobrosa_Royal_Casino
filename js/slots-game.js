// Golden Slots — 3x3 (5 Linhas de Pagamento) • Server-Authoritative & Provably Fair
(function () {
    'use strict';

    const SYMBOL_META = {
        DIAMOND: { icon: 'fa-solid fa-gem', color: '#38bdf8', label: 'Diamante (25x)' },
        CROWN: { icon: 'fa-solid fa-crown', color: '#fbbf24', label: 'Coroa (12x)' },
        SEVEN: { icon: 'fa-solid fa-7', color: '#ff8860', label: 'Sete (8x)' },
        BAR: { icon: 'fa-solid fa-coins', color: '#f59e0b', label: 'Ouro (5x)' },
        BELL: { icon: 'fa-solid fa-bell', color: '#a3e635', label: 'Sino (3x)' },
        CHERRY: { icon: 'fa-solid fa-heart', color: '#f43f5e', label: 'Rubi (2x)' }
    };

    const els = {
        balance: document.getElementById('userBalance'),
        walletToggle: document.getElementById('gameWalletToggle'),
        walletLabel: document.getElementById('gameWalletLabel'),
        depositBtn: document.getElementById('gameDepositBtn'),
        grid: document.getElementById('slotsGrid'),
        betInput: document.getElementById('slotsBetInput'),
        spinBtn: document.getElementById('spinSlotsBtn'),
        resultMsg: document.getElementById('slotsResultMsg'),
        pfHash: document.getElementById('pfHashText'),
        pfNonce: document.getElementById('pfNonceText')
    };

    let spinning = false;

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

    function renderGrid(symbols, highlightCells = new Set()) {
        if (!els.grid) return;
        els.grid.innerHTML = '';
        symbols.forEach((symId, idx) => {
            const meta = SYMBOL_META[symId] || SYMBOL_META.CHERRY;
            const cell = document.createElement('div');
            cell.className = `slot-cell ${highlightCells.has(idx) ? 'win-highlight' : ''}`;
            cell.innerHTML = `
                <i class="${meta.icon}" style="color:${meta.color};"></i>
                <span>${symId}</span>
            `;
            els.grid.appendChild(cell);
        });
    }

    async function spinReels() {
        if (spinning) return;
        const { state, apiFetch, showToast } = window.SobrosaAPI;
        if (!state.authenticated) {
            showToast('Inicie sessão para jogar Golden Slots.', 'error');
            window.SobrosaModals?.openLogin();
            return;
        }

        const betEur = parseFloat(els.betInput?.value || '0');
        if (!Number.isFinite(betEur) || betEur < 1 || betEur > 1000) {
            showToast('Aposta deve situar-se entre €1.00 e €1.000.00.', 'error');
            return;
        }

        spinning = true;
        els.spinBtn.disabled = true;
        if (els.resultMsg) {
            els.resultMsg.textContent = 'A girar rolos Provably Fair...';
            els.resultMsg.style.color = '#9ca3af';
        }

        document.querySelectorAll('.slot-cell').forEach((c) => {
            c.classList.remove('win-highlight');
            c.classList.add('spinning');
        });

        try {
            const [res] = await Promise.all([
                apiFetch('/api/games/slots/spin', {
                    method: 'POST',
                    body: { betEur, wallet: state.wallet }
                }),
                new Promise((r) => setTimeout(r, 420))
            ]);

            const highlightSet = new Set();
            (res.winningLines || []).forEach((line) => {
                line.cells.forEach((idx) => highlightSet.add(idx));
            });

            renderGrid(res.grid, highlightSet);

            if (res.payoutCents > 0) {
                const linesDesc = res.winningLines.map((l) => `${l.name} (${l.multiplier}x)`).join(' + ');
                els.resultMsg.textContent = `GANHOU €${res.payoutEur}! [${linesDesc}]`;
                els.resultMsg.style.color = '#4ade80';
                showToast(`Golden Slots: Ganhou €${res.payoutEur}!`, 'success');
            } else {
                els.resultMsg.textContent = 'Sem combinação premiada nesta rotação. Tente novamente!';
                els.resultMsg.style.color = '#9ca3af';
            }
        } catch (err) {
            document.querySelectorAll('.slot-cell').forEach((c) => c.classList.remove('spinning'));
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

        renderGrid(['CROWN', 'DIAMOND', 'CROWN', 'SEVEN', 'DIAMOND', 'SEVEN', 'BAR', 'BELL', 'CHERRY']);

        document.querySelectorAll('[data-slot-bet-mult]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (spinning) return;
                const mult = parseFloat(btn.dataset.slotBetMult);
                let val = (parseFloat(els.betInput.value) || 5) * mult;
                val = Math.min(1000, Math.max(1, val));
                els.betInput.value = val.toFixed(2);
            });
        });

        els.spinBtn?.addEventListener('click', spinReels);
        els.walletToggle?.addEventListener('click', () => {
            if (spinning) return;
            const { state, setWalletMode } = window.SobrosaAPI;
            setWalletMode(state.wallet === 'demo' ? 'real' : 'demo');
        });
        els.depositBtn?.addEventListener('click', () => window.SobrosaModals?.openDeposit());
    });
})();
