/**
 * =============================================================================
 * RELIEFX — GLOBAL LIVE SYNCHRONIZATION & NO-CACHE FETCH HELPER
 * Synchronizes mutations across Admin Dashboard, Volunteer Portal, and Public UIs
 * using BroadcastChannel + localStorage fallback without manual browser refresh.
 * =============================================================================
 */
(function () {
    const CHANNEL_NAME = 'reliefx_live_sync_v1';
    const STORAGE_KEY = 'reliefx_live_sync_ping';
    const listeners = new Set();
    let channel = null;

    try {
        if (typeof BroadcastChannel !== 'undefined') {
            channel = new BroadcastChannel(CHANNEL_NAME);
            channel.onmessage = (event) => {
                if (event && event.data) {
                    notifyListeners(event.data);
                }
            };
        }
    } catch (e) {
        channel = null;
    }

    window.addEventListener('storage', (event) => {
        if (event.key === STORAGE_KEY && event.newValue) {
            try {
                const payload = JSON.parse(event.newValue);
                notifyListeners(payload);
            } catch (e) {}
        }
    });

    function notifyListeners(payload) {
        listeners.forEach((fn) => {
            try { fn(payload); } catch (e) { console.error('Sync listener error:', e); }
        });
    }

    function emit(scope = 'all', meta = {}) {
        const payload = { scope, ts: Date.now(), ...meta };
        try {
            if (channel) channel.postMessage(payload);
        } catch (e) {}
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
        } catch (e) {}
    }

    function onChange(fn, debounceMs = 200) {
        if (typeof fn !== 'function') return () => {};
        let timer = null;
        const wrapped = (payload) => {
            clearTimeout(timer);
            timer = setTimeout(() => fn(payload), debounceMs);
        };
        listeners.add(wrapped);
        return () => listeners.delete(wrapped);
    }

    function fetchFresh(url, options = {}) {
        return fetch(url, {
            cache: 'no-store',
            ...options
        });
    }

    window.ReliefXBroadcast = {
        emit,
        onChange,
        fetchFresh
    };
})();
