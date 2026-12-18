"use strict";
(() => {
    const script = document.currentScript;
    const release = new URL(script.src).searchParams.get('v');
    const endpoint = new URL(script.dataset.versionUrl, location.href);
    const valid = value => typeof value === 'string' && /^[a-f0-9]{12}$/.test(value);
    if (!valid(release) || endpoint.origin !== location.origin) return;
    const key = 'sigda-release:' + endpoint.pathname;
    const remember = value => { try { localStorage.setItem(key, value); } catch {} };
    const lastSeen = () => { try { return localStorage.getItem(key); } catch { return null; } };
    let pending = false, checking = false, dialog, timer, dirty = null;
    const notice = document.createElement('div');
    notice.className = 'update-notice';
    notice.setAttribute('role','status');
    notice.hidden = true;
    document.body.append(notice);
    document.addEventListener('input', event => {
        const form = event.target.closest('[data-composer] form,.routing-form,.correction-form,.tracking-form,.support-form,.maintenance-ticket form');
        if (form) dirty = form;
    },true);

    async function latest() {
        const url = new URL(endpoint);
        url.searchParams.set('t', String(Date.now()));
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);
        try {
            const response = await fetch(url, {sigdaQuiet:true, cache:'no-store', credentials:'omit', redirect:'error', signal:controller.signal});
            if (!response.ok) throw Error();
            const {version} = await response.json();
            if (!valid(version)) throw Error();
            return version;
        } finally { clearTimeout(timeout); }
    }
    function show() {
        if (!pending || dialog?.open) return;
        clearTimeout(timer);
        // Leave the active form intact until the user finishes editing.
        const writing = dirty?.isConnected && dirty.getClientRects().length;
        if (writing || document.querySelector('dialog[open], [data-fx-loading], form[aria-busy=true]')) {
            notice.hidden = !writing;
            notice.textContent = 'Mise à jour obligatoire. Terminez et enregistrez votre saisie pour continuer.';
            timer = setTimeout(show, 600);
            return;
        }
        notice.hidden = true;
        dialog = document.createElement('dialog');
        dialog.className = 'release-dialog';
        dialog.setAttribute('aria-labelledby','release-title');
        dialog.setAttribute('aria-describedby','release-description');
        dialog.innerHTML = '<p class="eyebrow">SIGDA · Service du Dircab</p><h2 id="release-title">Mise à jour obligatoire</h2><p id="release-description">Une nouvelle version de SIGDA est disponible. Appliquez-la pour accéder à votre espace. Vos dossiers enregistrés seront conservés.</p><p role="status"></p><button type="button" class="button button-primary">Mettre à jour maintenant</button>';
        dialog.addEventListener('cancel', event => event.preventDefault());
        const button = dialog.querySelector('button');
        const status = dialog.querySelector('[role=status]');
        button.addEventListener('click', async () => {
            button.disabled = true;
            button.dataset.fxLoading = 'true';
            status.textContent = 'Vérification de la version disponible…';
            try {
                const version = await latest();
                if (version === release) {
                    // This navigation already downloaded the new version.
                    remember(version);
                    pending = false;
                    dialog.close();
                    dialog.remove();
                    return;
                }
                const target = new URL(location.href);
                target.searchParams.set('v', version);
                const response = await fetch(target, {cache:'reload', redirect:'follow', signal:AbortSignal.timeout?.(15000)});
                if (!response.ok || new URL(response.url).origin !== location.origin ||
                    !(await response.text()).includes('update.js?v=' + version)) throw Error();
                remember(version);
                location.replace(target.href);
            } catch {
                status.textContent = 'Mise à jour indisponible. Vérifiez votre connexion et réessayez dans un instant.';
                button.textContent = 'Réessayer la mise à jour';
            } finally {
                delete button.dataset.fxLoading;
                button.disabled = false;
            }
        });
        document.body.append(dialog);
        dialog.showModal();
        button.focus();
    }
    async function check() {
        if (checking || pending || document.hidden) return;
        checking = true;
        try {
            const version = await latest();
            const previous = lastSeen();
            if (version !== release || (valid(previous) && previous !== release)) {
                pending = true;
                show();
            } else remember(release);
        } catch {
            // A failed check alone is not evidence of a new release. Retry on reconnect.
        } finally { checking = false; }
    }
    window.addEventListener('online', check);
    window.addEventListener('pageshow', event => { if (event.persisted) check(); });
    document.addEventListener('visibilitychange', check);
    window.addEventListener('storage', event => { if (event.key === key) check(); });
    window.addEventListener('sigda-input-saved', () => { dirty = null; if (pending) show(); });
    setInterval(check, 60000);
    check();
})();
