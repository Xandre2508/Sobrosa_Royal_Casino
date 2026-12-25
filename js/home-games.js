// Pesquisa em tempo real e filtro de catálogo para index.html e Jogos.html
(function () {
    'use strict';

    document.addEventListener('DOMContentLoaded', () => {
        const searchInput = document.getElementById('gamesSearchInput');
        const exploreBtn = document.getElementById('exploreGamesBtn');
        const categoryBtns = document.querySelectorAll('[data-game-cat]');
        const cards = document.querySelectorAll('.game-card[data-game-title]');

        let activeCat = 'all';

        function filterGames() {
            const term = (searchInput?.value || '').trim().toLowerCase();
            cards.forEach((card) => {
                const title = (card.dataset.gameTitle || '').toLowerCase();
                const cat = card.dataset.gameCategory || 'all';
                const matchTerm = !term || title.includes(term);
                const matchCat = activeCat === 'all' || cat === activeCat;
                card.style.display = matchTerm && matchCat ? '' : 'none';
            });
        }

        searchInput?.addEventListener('input', filterGames);

        exploreBtn?.addEventListener('click', () => {
            const section = document.getElementById('popularGamesSection');
            if (section) {
                section.scrollIntoView({ behavior: 'smooth' });
            } else {
                window.location.href = 'Jogos.html';
            }
        });

        categoryBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                categoryBtns.forEach((b) => b.classList.remove('active'));
                btn.classList.add('active');
                activeCat = btn.dataset.gameCat;
                filterGames();
            });
        });

        document.querySelectorAll('[data-play-demo]').forEach((btn) => {
            btn.addEventListener('click', () => {
                window.SobrosaAPI?.setWalletMode('demo');
            });
        });
    });
})();
