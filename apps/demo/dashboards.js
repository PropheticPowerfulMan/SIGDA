"use strict";
(() => {
    const root = document.querySelector('[data-role-dashboard]');
    const { role } = window.SIGDASession || {};
    if (!root || !Object.hasOwn(workflowRoles, role)) return;

    const heading = document.querySelector('[data-view="overview"] h1');
    heading.textContent = role === 'COORD' ? 'Tableau de bord de la coordinatrice' : 'Tableau de bord ' + role;
    document.querySelector('.overview-hero .page-description').textContent = workflowRoles[role].description;
    if (!location.hash || location.hash === '#overview') {
        document.getElementById('view-breadcrumb').textContent = heading.textContent;
        document.title = heading.textContent + ' · SIGDA';
    }

    const labels = { total: 'Tous les dossiers', unrouted: 'À orienter', in_progress: 'En cours', processed: 'Traités' };
    const priorities = {
        OPS: ['Mes documents récents', 'Enregistrez votre premier brouillon pour le partager avec la hiérarchie.'],
        COORD: ['Dossiers à orienter', 'Tous les dossiers ont une destination.', 'unrouted'],
        AP: ['Dossiers en cours', 'Aucun dossier en cours de traitement.', 'in_progress'],
        DIRCAB: ['Dernières interventions', 'Aucun dossier enregistré dans le service.']
    };
    const date = new Intl.DateTimeFormat('fr', { dateStyle:'short', timeStyle:'short', timeZone:'Africa/Kinshasa' });
    function node(tag, text, cls = '') {
        const el = document.createElement(tag);
        el.className = cls;
        el.textContent = text;
        return el;
    }
    function link(text, cls, options) {
        const button = node('button', text, cls);
        button.type = 'button';
        button.addEventListener('click', () => SIGDAWorkflow.openRegister(options));
        return button;
    }
    function render(records) {
        const counts = SIGDAWorkflow.counts(records);
        const metrics = node('div', '', 'register-counts');
        for (const [state, label] of Object.entries(labels)) {
            const card = link('', 'register-count', state === 'total' ? {} : {state});
            card.dataset.state = state;
            card.append(node('span',label), node('strong',counts[state]));
            const arrow = node('span', '↗', 'register-arrow');
            arrow.setAttribute('aria-hidden','true');
            card.append(arrow);
            metrics.append(card);
        }

        const [title, empty, filter] = priorities[role];
        const selected = records.map(record => {
            const tracking = SIGDAWorkflow.routing(record);
            const at = Math.max(tracking.at || 0, record.events.at(-1)?.at || 0);
            return { record, tracking, at };
        }).filter(row => !filter || row.tracking.state === filter).sort((a,b) => b.at - a.at);
        const panel = node('section', '', 'panel register-feed');
        const header = node('div', '', 'panel-header');
        header.append(node('h2', title), link('Tout voir', 'button', filter ? {state:filter} : {}));
        panel.append(header);
        const list = node('ul', '', 'register-updates');
        for (const {record, tracking, at} of selected.slice(0, 5)) {
            const row = node('li', '');
            const file = link('', 'register-file', {id:record.id});
            const title = documents[record.snapshot.data.kind]?.title || 'Document';
            file.append(node('strong',title),node('span',record.snapshot.reference + ' · Rév. ' + record.revision));
            const info = node('div','', 'register-info');
            info.append(node('strong', tracking.destination || 'À orienter'));
            const status = tracking.state === 'processed' ? 'Traité' : 'En cours';
            const phase = record.status === 'approved' ? 'Version finale' : record.status === 'draft' ? 'Brouillon' : 'Ancien circuit';
            info.append(node('span', tracking.destination ? phase + ' · ' + status : phase));
            const stamp = node('span', at ? date.format(at) : '—', 'register-stamp');
            row.append(file, info, stamp);
            if (tracking.version && tracking.revision !== record.revision) {
                row.append(node('strong','Nouvelle révision depuis le dernier suivi', 'register-excerpt'));
            }
            if (tracking.annotation) row.append(node('p',tracking.annotation, 'register-excerpt'));
            list.append(row);
        }
        if (!records.length) {
            const help = role === 'OPS' ? empty : 'Le premier brouillon enregistré par OPS apparaîtra ici. En démonstration, utilisez le même navigateur pour changer de profil.';
            panel.append(node('p', help, 'register-empty'));
        } else if (!selected.length) {
            panel.append(node('p', empty, 'register-empty'));
        } else panel.append(list);
        root.replaceChildren(metrics, panel);
        if (counts.corrections) {
            const queue = link('', 'register-follow correction-queue', {corrections:true});
            const plural = counts.corrections > 1;
            queue.append(node('strong',counts.corrections + (plural ? ' demandes de correction' : ' demande de correction')),
                node('span',role === 'OPS' ? 'Voir les dossiers à corriger →' : 'Suivre les demandes transmises à OPS →'));
            root.prepend(queue);
        }
        const waiting = records.filter(record => record.status !== 'rejected' && SIGDAWorkflow.routing(record).state !== 'processed');
        if (waiting.length) {
            const since = record => SIGDAWorkflow.routing(record).at || record.createdAt;
            const oldest = waiting.reduce((a,b) => since(a) <= since(b) ? a : b);
            const minutes = Math.max(0, Math.floor((Date.now() - since(oldest)) / 60000));
            const elapsed = minutes < 1 ? 'moins d’une minute' : minutes < 60 ? minutes + ' min' :
                minutes < 1440 ? Math.floor(minutes / 60) + ' h' : Math.floor(minutes / 1440) + ' j';
            const follow = link('', 'register-follow', {id:oldest.id});
            follow.append(node('strong','Dossier en attente de suivi depuis ' + elapsed),
                node('span',oldest.snapshot.reference + ' · ' + (SIGDAWorkflow.routing(oldest).destination || 'À orienter') + ' ↗'));
            follow.title = 'Plus ancienne attente depuis la création ou le dernier suivi du dossier · ' + date.format(since(oldest));
            root.append(follow);
        }
        if (role === 'DIRCAB') {
            const stats = node('a', 'Consulter l’activité et les statistiques du service →', 'hero-link');
            stats.href = '#activity';
            root.append(stats);
        }
    }
    window.addEventListener('sigda-workflow-data', event => render(event.detail.records));
    root.textContent = 'Chargement du registre…';
    SIGDAWorkflow.all().then(records => render(records.filter(SIGDAWorkflow.canSee))).catch(() => {
        root.textContent = 'Le registre est indisponible. Vérifiez que le stockage du navigateur est autorisé.';
    });
})();
