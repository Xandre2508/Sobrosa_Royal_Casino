// Cliente HTTP Centralizado do Sobrosa Royal Casino (Sessões HttpOnly + CSRF + Estado Global)
(function () {
    'use strict';

    const state = {
        loaded: false,
        authenticated: false,
        user: null,
        csrfToken: null,
        paymentMode: 'sandbox',
        wallet: localStorage.getItem('sobrosaWalletMode') === 'demo' ? 'demo' : 'real',
        listeners: []
    };

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatEurFromCents(cents) {
        const val = Number(cents || 0) / 100;
        return val.toLocaleString('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function showToast(message, type = 'info') {
        let container = document.getElementById('sobrosaToastContainer');
        if (!container) {
            container = document.createElement('div');
            container.id = 'sobrosaToastContainer';
            container.className = 'toast-container';
            document.body.appendChild(container);
        }
        const toast = document.createElement('div');
        toast.className = `sobrosa-toast toast-${type}`;
        const icon = type === 'success'
            ? 'fa-circle-check'
            : type === 'error'
                ? 'fa-triangle-exclamation'
                : 'fa-shield-halved';
        toast.innerHTML = `<i class="fa-solid ${icon}"></i><span></span>`;
        toast.querySelector('span').textContent = message;
        container.appendChild(toast);

        setTimeout(() => {
            toast.classList.add('toast-hide');
            setTimeout(() => toast.remove(), 300);
        }, 4500);
    }

    async function apiFetch(path, options = {}) {
        const method = (options.method || 'GET').toUpperCase();
        const headers = Object.assign({ Accept: 'application/json' }, options.headers || {});

        if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
            headers['Content-Type'] = 'application/json';
        }
        if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && state.csrfToken) {
            headers['X-CSRF-Token'] = state.csrfToken;
        }

        const response = await fetch(path, {
            method,
            headers,
            credentials: 'same-origin',
            body: options.body && typeof options.body === 'object' && !(options.body instanceof FormData)
                ? JSON.stringify(options.body)
                : options.body
        });

        let data = {};
        const ct = response.headers.get('content-type') || '';
        if (ct.includes('application/json')) {
            data = await response.json();
        }

        if (data && data.user) {
            updateUserState(data.user);
        }

        if (!response.ok) {
            const err = new Error(data.error || `Erro HTTP ${response.status}`);
            err.status = response.status;
            err.code = data.code || null;
            err.data = data;
            throw err;
        }
        return data;
    }

    function updateUserState(user) {
        if (!user) {
            state.authenticated = false;
            state.user = null;
            state.csrfToken = null;
        } else {
            state.authenticated = true;
            state.user = user;
            if (user.csrfToken) {
                state.csrfToken = user.csrfToken;
            }
            if (user.paymentMode) {
                state.paymentMode = user.paymentMode;
            }
        }
        state.loaded = true;
        notifyListeners();
    }

    function setWalletMode(mode) {
        state.wallet = mode === 'demo' ? 'demo' : 'real';
        localStorage.setItem('sobrosaWalletMode', state.wallet);
        notifyListeners();
    }

    function getActiveBalanceCents() {
        if (!state.user) return 0;
        return state.wallet === 'demo' ? state.user.demoBalanceCents : state.user.balanceCents;
    }

    function onStateChange(fn) {
        state.listeners.push(fn);
        if (state.loaded) {
            fn(state);
        }
    }

    function notifyListeners() {
        for (const fn of state.listeners) {
            try {
                fn(state);
            } catch (e) {
                console.error('[StateListener Error]', e);
            }
        }
    }

    async function refreshSession() {
        try {
            const res = await apiFetch('/api/auth/me');
            state.paymentMode = res.paymentMode || (res.user && res.user.paymentMode) || 'sandbox';
            if (res.authenticated && res.user) {
                updateUserState(res.user);
            } else {
                updateUserState(null);
            }
        } catch (err) {
            console.error('[Session Refresh Failed]', err);
            updateUserState(null);
        }
        return state;
    }

    window.SobrosaAPI = {
        state,
        escapeHtml,
        formatEurFromCents,
        showToast,
        apiFetch,
        updateUserState,
        setWalletMode,
        getActiveBalanceCents,
        onStateChange,
        refreshSession
    };
})();
