// Minas Terrestres — 100% Server-Authoritative & Provably Fair (Tabuleiro secreto no servidor)
(function () {
    'use strict';

    const els = {
        balance: document.getElementById('userBalance'),
        walletToggle: document.getElementById('gameWalletToggle'),
        walletLabel: document.getElementById('gameWalletLabel'),
        depositBtn: document.getElementById('gameDepositBtn'),
        grid: document.getElementById('minesGrid'),
        actionBtn: document.getElementById('actionButton'),
        msg: document.getElementById('gameMessage'),
        betInput: document.getElementById('betAmount'),
        mult: document.getElementById('currentMultiplier'),
        profit: document.getElementById('nextProfit'),
        pfHash: document.getElementById('pfHashText'),
        pfNonce: document.getElementById('pfNonceText')
    };

    let activeRoundUid = null;
    let gameActive = false;
    let gridSize = 5;
    let totalTiles = 25;
    let minesCount = 3;
    let revealedCount = 0;
    let busyTile = false;

    function syncWalletHeader() {
        const { state, formatEurFromCents, getActiveBalanceCents } = window.SobrosaAPI;
        if (!state.loaded) return;
        if (!state.authenticated) {
            if (els.balance) els.balance.textContent = '0,00';
            if (els.msg) {
                els.msg.textContent = 'Inicie sessão para jogar Minas Terrestres.';
                els.msg.style.color = '#fbbf24';
            }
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

    function setControlsDisabled(disabled) {
        if (els.betInput) els.betInput.disabled = disabled;
        document.querySelectorAll('.mine-btn, .size-btn, [data-bet-mult]').forEach((b) => {
            b.disabled = disabled;
            b.style.opacity = disabled ? '0.5' : '1';
            b.style.cursor = disabled ? 'not-allowed' : 'pointer';
        });
    }

    function buildGridDOM(revealedIndices = []) {
        if (!els.grid) return;
        els.grid.style.gridTemplateColumns = `repeat(${gridSize}, 1fr)`;
        els.grid.innerHTML = '';
        const revSet = new Set(revealedIndices);

        for (let i = 0; i < totalTiles; i++) {
            const tile = document.createElement('div');
            tile.className = 'tile';
            if (gridSize === 7) tile.style.fontSize = '1.15rem';
            tile.dataset.tileIdx = String(i);

            if (revSet.has(i)) {
                tile.classList.add('revealed', 'gem');
                tile.innerHTML = '<i class="fa-regular fa-gem"></i>';
            }
            els.grid.appendChild(tile);
        }
    }

    function revealFinalBoard(board, explodedIdx = -1) {
        if (!els.grid || !Array.isArray(board)) return;
        for (let i = 0; i < board.length; i++) {
            const cell = els.grid.children[i];
            if (!cell) continue;
            cell.classList.add('revealed');
            if (board[i] === 1) {
                if (i === explodedIdx) {
                    cell.classList.add('bomb', 'exploded');
                    cell.innerHTML = '<i class="fa-solid fa-bomb"></i>';
                } else {
                    cell.classList.add('bomb');
                    cell.innerHTML = '<i class="fa-solid fa-bomb" style="opacity:0.65"></i>';
                }
            } else if (!cell.classList.contains('gem')) {
                cell.style.opacity = '0.32';
                cell.innerHTML = '<i class="fa-regular fa-gem"></i>';
            }
        }
    }

    function setGridSize(size) {
        if (gameActive) return;
        gridSize = size;
        totalTiles = size * size;
        document.querySelectorAll('.size-btn').forEach((btn) => {
            btn.classList.toggle('active', parseInt(btn.dataset.size, 10) === size);
        });
        if (minesCount >= totalTiles) {
            setMinesCount(1);
        }
        buildGridDOM();
    }

    function setMinesCount(count) {
        if (gameActive || count >= totalTiles) return;
        minesCount = count;
        document.querySelectorAll('.mine-btn').forEach((btn) => {
            btn.classList.toggle('active', parseInt(btn.dataset.mines, 10) === count);
        });
    }

    async function startNewGame() {
        const { state, apiFetch, showToast } = window.SobrosaAPI;
        if (!state.authenticated) {
            showToast('Efetue login para jogar Minas Terrestres.', 'error');
            window.SobrosaModals?.openLogin();
            return;
        }

        const betEur = parseFloat(els.betInput?.value || '0');
        if (!Number.isFinite(betEur) || betEur < 1 || betEur > 1000) {
            showToast('A aposta deve situar-se entre €1.00 e €1.000.00.', 'error');
            return;
        }

        try {
            els.actionBtn.disabled = true;
            const res = await apiFetch('/api/games/mines/start', {
                method: 'POST',
                body: {
                    betEur,
                    gridSize,
                    minesCount,
                    wallet: state.wallet
                }
            });

            activeRoundUid = res.roundUid;
            gameActive = true;
            revealedCount = 0;

            setControlsDisabled(true);
            buildGridDOM();

            if (els.msg) els.msg.textContent = 'Selecione uma célula segura para revelar uma gema!';
            if (els.msg) els.msg.style.color = '#9ca3af';
            if (els.mult) els.mult.textContent = '1.00x';
            if (els.profit) els.profit.textContent = `€${res.nextPayoutEur}`;

            els.actionBtn.disabled = true; // Só ativa levantamento após pelo menos 1 gema revelada!
            els.actionBtn.className = 'btn btn-cashout btn-large';
            els.actionBtn.textContent = 'ESCOLHA 1 CÉLULA...';
        } catch (err) {
            els.actionBtn.disabled = false;
            showToast(err.message, 'error');
            if (err.code === 'EMAIL_NOT_VERIFIED') {
                window.SobrosaModals?.openVerifyEmail();
            }
        }
    }

    async function handleTileClick(idx, tileEl) {
        if (!gameActive || !activeRoundUid || busyTile) return;
        if (tileEl.classList.contains('revealed')) return;

        busyTile = true;
        try {
            const res = await window.SobrosaAPI.apiFetch('/api/games/mines/reveal', {
                method: 'POST',
                body: {
                    roundUid: activeRoundUid,
                    tileIndex: idx
                }
            });

            if (res.outcome === 'bomb') {
                gameActive = false;
                activeRoundUid = null;
                revealFinalBoard(res.board, idx);
                if (els.msg) {
                    els.msg.textContent = 'BOOM! Atingiu uma mina terrestre!';
                    els.msg.style.color = '#ef4444';
                }
                resetButtonsAfterRound();
                return;
            }

            tileEl.classList.add('revealed', 'gem');
            tileEl.innerHTML = '<i class="fa-regular fa-gem"></i>';
            revealedCount++;

            if (els.mult) els.mult.textContent = `${Number(res.currentMultiplier).toFixed(2)}x`;

            if (res.status === 'won') {
                gameActive = false;
                activeRoundUid = null;
                revealFinalBoard(res.board, -1);
                if (els.msg) {
                    els.msg.textContent = `CAMPO LIMPO! Ganhou €${res.payoutEur}!`;
                    els.msg.style.color = '#10b981';
                }
                window.SobrosaAPI.showToast(`Vitória máxima nas Minas: €${res.payoutEur}!`, 'success');
                resetButtonsAfterRound();
                return;
            }

            if (els.profit) els.profit.textContent = `€${res.nextPayoutEur}`;
            if (els.actionBtn) {
                els.actionBtn.disabled = false;
                els.actionBtn.textContent = `LEVANTAR €${res.currentPayoutEur}`;
            }
        } catch (err) {
            window.SobrosaAPI.showToast(err.message, 'error');
        } finally {
            busyTile = false;
        }
    }

    async function cashOutMines() {
        if (!gameActive || !activeRoundUid || revealedCount < 1) return;
        try {
            els.actionBtn.disabled = true;
            const res = await window.SobrosaAPI.apiFetch('/api/games/mines/cashout', {
                method: 'POST',
                body: { roundUid: activeRoundUid }
            });
            gameActive = false;
            activeRoundUid = null;
            revealFinalBoard(res.board, -1);

            if (els.msg) {
                els.msg.textContent = `GANHOU €${res.payoutEur} (${Number(res.multiplier).toFixed(2)}x)!`;
                els.msg.style.color = '#10b981';
            }
            window.SobrosaAPI.showToast(`Levantou €${res.payoutEur} nas Minas Terrestres!`, 'success');
            resetButtonsAfterRound();
        } catch (err) {
            els.actionBtn.disabled = false;
            window.SobrosaAPI.showToast(err.message, 'error');
        }
    }

    function resetButtonsAfterRound() {
        setControlsDisabled(false);
        if (els.actionBtn) {
            els.actionBtn.disabled = false;
            els.actionBtn.className = 'btn btn-primary btn-large';
            els.actionBtn.textContent = 'JOGAR NOVAMENTE';
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        const { onStateChange, state, setWalletMode, apiFetch, showToast } = window.SobrosaAPI;
        onStateChange(syncWalletHeader);

        setGridSize(5);
        setMinesCount(3);

        document.querySelectorAll('.size-btn').forEach((btn) => {
            btn.addEventListener('click', () => setGridSize(parseInt(btn.dataset.size, 10)));
        });

        document.querySelectorAll('.mine-btn').forEach((btn) => {
            btn.addEventListener('click', () => setMinesCount(parseInt(btn.dataset.mines, 10)));
        });

        document.querySelectorAll('[data-bet-mult]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (gameActive) return;
                const mult = parseFloat(btn.dataset.betMult);
                let val = (parseFloat(els.betInput.value) || 10) * mult;
                val = Math.min(1000, Math.max(1, val));
                els.betInput.value = val.toFixed(2);
            });
        });

        els.grid?.addEventListener('click', (e) => {
            const tile = e.target.closest('.tile');
            if (!tile) return;
            const idx = parseInt(tile.dataset.tileIdx, 10);
            handleTileClick(idx, tile);
        });

        els.actionBtn?.addEventListener('click', () => {
            if (gameActive) cashOutMines();
            else startNewGame();
        });

        els.walletToggle?.addEventListener('click', () => {
            if (gameActive) {
                showToast('Termine a partida atual antes de mudar de carteira.', 'error');
                return;
            }
            setWalletMode(state.wallet === 'demo' ? 'real' : 'demo');
        });

        els.depositBtn?.addEventListener('click', () => window.SobrosaModals?.openDeposit());

        // Retomar partida em curso caso o jogador recarregue a página
        setTimeout(async () => {
            if (!window.SobrosaAPI.state.authenticated) return;
            try {
                const res = await apiFetch('/api/games/mines/active');
                if (res.activeRound) {
                    const r = res.activeRound;
                    activeRoundUid = r.roundUid;
                    gridSize = r.gridSize;
                    totalTiles = r.totalTiles;
                    minesCount = r.minesCount;
                    revealedCount = r.revealed.length;
                    gameActive = true;

                    if (els.betInput) els.betInput.value = r.betEur;
                    document.querySelectorAll('.size-btn').forEach((b) =>
                        b.classList.toggle('active', parseInt(b.dataset.size, 10) === gridSize)
                    );
                    document.querySelectorAll('.mine-btn').forEach((b) =>
                        b.classList.toggle('active', parseInt(b.dataset.mines, 10) === minesCount)
                    );

                    buildGridDOM(r.revealed);
                    setControlsDisabled(true);
                    if (els.mult) els.mult.textContent = `${Number(r.currentMultiplier).toFixed(2)}x`;
                    if (els.profit) els.profit.textContent = `€${r.nextPayoutEur}`;
                    if (els.actionBtn) {
                        els.actionBtn.className = 'btn btn-cashout btn-large';
                        els.actionBtn.disabled = revealedCount < 1;
                        els.actionBtn.textContent = revealedCount < 1
                            ? 'ESCOLHA 1 CÉLULA...'
                            : `LEVANTAR €${r.currentPayoutEur}`;
                    }
                }
            } catch (e) {
                console.error(e);
            }
        }, 250);
    });
})();