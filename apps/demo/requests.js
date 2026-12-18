"use strict";
window.SIGDAWorkflow = (() => {
    const stateRole = { draft: 'OPS', submitted: 'COORD', ap: 'AP', dircab: 'DIRCAB' };
    const session = () => window.SIGDASession || {};
    const supervises = () => ['COORD', 'AP', 'DIRCAB'].includes(session().role);
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('sigda-register-v1') : null;
    const refresh = () => window.dispatchEvent(new Event('sigda-workflow-changed'));
    if (channel) channel.onmessage = refresh;
    function changed() { refresh(); channel?.postMessage('changed'); }
    function canSee(record) {
        const who = session();
        return Boolean(who.username && record && (supervises() || (who.role === 'OPS' && record.owner === who.username)));
    }
    function normalize(record) {
        // Only outstanding assignments move to coordination. Preserve every historical attribution.
        for (const task of record.tasks) {
            if (task.state === 'pending' && task.stage === 'SECAD' && task.assignee === 'secad') {
                task.stage = 'COORD';
                task.assignee = 'coord';
            }
        }
        return record;
    }
    function activityOnly(record) {
        return {
            status: record.status,
            events: record.events.map(({type, status, at}) => ({type, status, at})),
            tasks: record.tasks.map(({stage, state, dueAt, createdAt, completedAt}) =>
                ({stage, state, dueAt, createdAt, completedAt})),
        };
    }
    async function all() {
        const db = await SIGDADatabase;
        const records = await new Promise((resolve, reject) => {
            const r = db.transaction('requests').objectStore('requests').getAll();
            r.onsuccess = () => resolve(r.result.map(normalize));
            r.onerror = () => reject(Error('Impossible de lire le registre.'));
        });
        return session().role === 'MAINTENANCE' ? records.map(activityOnly) : records.filter(canSee);
    }
    async function get(id) {
        const db = await SIGDADatabase;
        const record = await new Promise((resolve, reject) => {
            const r = db.transaction('requests').objectStore('requests').get(id);
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(Error('Impossible de lire le document.'));
        });
        if (!canSee(record)) throw Error('Ce document ne fait pas partie de votre périmètre.');
        await verifyArchive(record);
        return normalize(record);
    }
    async function mutate(id, change) {
        const db=await SIGDADatabase;
        return new Promise((resolve,reject)=>{
            const tx=db.transaction('requests','readwrite'),store=tx.objectStore('requests');let result,problem;
            const r=store.get(id);r.onsuccess=()=>{try{result=change(r.result && normalize(r.result), store);store.put(result);}catch(error){problem=error;tx.abort();}};
            tx.oncomplete=()=>{changed();resolve(result);};
            tx.onabort=()=>reject(problem||new Error('La tâche a changé. Actualisez le suivi.'));tx.onerror=()=>reject(problem||new Error('La base ne peut pas enregistrer cette action.'));
        });
    }
    // Routing is a separate append-only journal. It never changes the document or its digital identity.
    const routing = record => record.routingHistory?.at(-1) || {
        version: 0, state: 'unrouted', destination: '', annotation: '', at: null, actor: '', role: ''
    };
    function counts(records) {
        const totals = {unrouted: 0, in_progress: 0, processed: 0, total: records.length, corrections: records.filter(openCorrection).length};
        for (const record of records) totals[routing(record).state]++;
        return totals;
    }
    async function route(id, {state, destination, annotation = ''}, revision, version, status) {
        const who = session();
        if (!supervises() || !who.username) throw Error('Seuls le Dircab, l’AP et la coordinatrice peuvent modifier le suivi.');
        if (!['in_progress', 'processed'].includes(state)) throw Error('Choisissez un état de traitement.');
        if (typeof destination !== 'string' || !destination.trim() || destination.trim().length > 200 || /[\r\n]/.test(destination)) {
            throw Error('Indiquez une destination sur une ligne de 200 caractères maximum.');
        }
        if (typeof annotation !== 'string' || annotation.trim().length > 2000) throw Error('Limitez votre annotation à 2 000 caractères.');
        destination = destination.trim();
        annotation = annotation.trim();
        const verified = await get(id);
        const result = await mutate(id, record => {
            checkCurrent(record, verified);
            if (!canSee(record) || record.revision !== revision || record.status !== status || routing(record).version !== version) {
                throw Error('Le document ou son suivi a changé. Relisez la dernière version avant d’enregistrer.');
            }
            const previous = routing(record);
            if (!annotation && (state === 'processed' || previous.state === 'processed')) {
                throw Error('Précisez la suite donnée au dossier ou le motif de sa réouverture.');
            }
            if (!annotation && previous.state === state && previous.destination === destination) {
                throw Error('Ajoutez une annotation ou modifiez la destination ou l’état.');
            }
            record.routingHistory ||= [];
            record.routingHistory.push({
                state, destination, annotation, revision, version: version + 1,
                actor: who.username, role: who.role, at: Date.now()
            });
            return record;
        });
        await SIGDAUsage.log(state === 'processed' ? 'process' : 'route', result.snapshot.reference);
        return result;
    }
    function openRegister(filters = {}) {
        window.dispatchEvent(new CustomEvent('sigda-open-register', {detail: filters}));
        location.hash = 'requests';
    }
    function task(record,stage,assignee,actor,due='') {return {id:crypto.randomUUID(),stage,assignee,assignedBy:actor,createdAt:Date.now(),dueAt:due?new Date(due).getTime():null,completedAt:null,state:'pending',revision:record.revision,cycle:record.cycle,snapshotHash:record.snapshotHash,note:''};}
    async function digest(value) {const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));return [...new Uint8Array(hash)].map(n=>n.toString(16).padStart(2,'0')).join('');}
    function openCorrection(record) {
        return record?.corrections?.find(item => !item.resolution) || null;
    }
    function contentChanged(a, b) {
        // Reference numbers, generated identifiers, presentation order and a reason alone
        // do not correct a document. Compare the submitted facts and text.
        const hidden = snapshot => {
            if (typeof compositionSchema === 'undefined' || compositionSchema.models[snapshot.data.kind]?.subject === 'agent') return [];
            return ['agent_id', ...compositionSchema.identity.map(field => field.key)];
        };
        const facts = snapshot => JSON.stringify([
            Object.entries(snapshot.data).filter(([key]) => !['revision_reason', 'csrfmiddlewaretoken', ...hidden(snapshot)].includes(key))
                .map(([key, value]) => [key, String(value ?? '').trim()]).filter(([,value]) => value)
                .sort(([a], [b]) => a.localeCompare(b)),
            String(snapshot.text ?? '').trim()
        ]);
        return facts(a) !== facts(b);
    }
    function versions(record) {
        if (record.revisions !== undefined) return record.revisions;
        // Older installations stored only the latest content. Do not invent older texts.
        const event = [...record.events].reverse().find(e =>
            e.revision === record.revision && ['created', 'updated'].includes(e.type));
        return [{
            revision: record.revision, snapshot: record.snapshot, snapshotHash: record.snapshotHash,
            actor: event?.actor || record.owner, role: event?.role || 'OPS',
            at: event?.at || (record.revision === 1 ? record.createdAt : null),
            reason: 'Version conservée avant la mise en place des archives.', recovered: true
        }];
    }
    async function verifyArchive(record) {
        const entries = versions(record);
        const failure = () => { throw Error('Intégrité non confirmée. Interrompez le traitement et contactez la maintenance.'); };
        if (!Array.isArray(entries) || !entries.length) failure();
        let previous = null;
        for (const entry of entries) {
            const {seal, ...metadata} = entry;
            if (await digest(entry.snapshot) !== entry.snapshotHash) failure();
            if (entry.recovered) {
                if (previous || seal) failure();
            } else {
                if (entry.revision !== (previous?.revision || 0) + 1 ||
                    entry.previousSeal !== (previous?.seal || previous?.snapshotHash || '') ||
                    entry.documentId !== record.id || await digest(metadata) !== seal) failure();
            }
            previous = entry;
        }
        if (previous.revision !== record.revision || previous.snapshotHash !== record.snapshotHash ||
            await digest(record.snapshot) !== record.snapshotHash ||
            (record.status === 'approved' && record.approvedContentHash !== record.snapshotHash)) failure();
        return entries;
    }
    // WebCrypto runs outside the IndexedDB transaction. Before committing, compare the
    // exact verified bytes and edit state, retaining any independent routing updates.
    function checkCurrent(current, expected) {
        const key = r => JSON.stringify([r.owner, r.revision, r.status, r.cycle, r.snapshot,
            r.snapshotHash, r.approvedContentHash, r.revisions, r.corrections, r.rectifications, r.rectifies]);
        if (!canSee(current) || key(current) !== key(expected)) {
            throw Error('Le dossier a changé. Relisez la dernière version avant de poursuivre.');
        }
    }
    async function requestCorrection(id, reason, revision, status) {
        const who = session();
        if (!supervises()) throw Error('Cette demande est réservée au Dircab, à l’AP et à la coordinatrice.');
        if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 2000) {
            throw Error('Décrivez la correction demandée en 2 000 caractères maximum.');
        }
        const verified = await get(id);
        const result = await mutate(id, current => {
            checkCurrent(current, verified);
            if (current.status !== status || current.revision !== revision || !['draft','submitted','ap','dircab','approved'].includes(status)) {
                throw Error('Le dossier a changé. Relisez le brouillon ou le document final avant de demander une correction.');
            }
            if (current.rectifications?.length) throw Error('Ouvrez le rectificatif lié pour demander une nouvelle correction.');
            if (openCorrection(current)) throw Error('Une demande de correction est déjà ouverte pour cette version.');
            const request = {
                id: crypto.randomUUID(), revision, reason: reason.trim(), actor: who.username,
                role: who.role, at: Date.now(), snapshotHash: current.snapshotHash
            };
            current.corrections ||= [];
            current.corrections.push(request);
            return current;
        });
        await SIGDAUsage.log('request_correction', result.snapshot.reference);
        return result;
    }
    function checkRequest(record, expectedId) {
        const request = openCorrection(record);
        if ((request?.id || '') !== expectedId || request && request.snapshotHash !== record.snapshotHash) {
            throw Error('La demande de correction a changé. Rouvrez le dossier depuis le registre.');
        }
        return request;
    }
    function resolveCorrection(record, target, entry) {
        const request = openCorrection(record);
        if (!request) return;
        request.resolution = {
            id: target.id, reference: target.snapshot.reference, revision: entry.revision,
            at: entry.at, actor: entry.actor, reason: entry.reason, snapshotHash: entry.snapshotHash
        };
    }
    async function saveDraft(source, id = '', expectedRevision = 0, options = {}) {
        const who = session();
        if (who.role !== 'OPS' || !who.username) throw Error('La préparation appartient au profil OPS.');
        SIGDAService.assertCreation();
        const {revisionReason = '', rectifies = '', correctionId = ''} = options;
        if (typeof revisionReason !== 'string' || revisionReason.trim().length > 500) {
            throw Error('Limitez le motif de modification à 500 caractères.');
        }
        const snapshot = structuredClone(source);
        const documentId = id || snapshot.documentId || crypto.randomUUID();
        if (id && rectifies || !snapshot.data || !snapshot.reference || !snapshot.text ||
            snapshot.documentId && snapshot.documentId !== documentId) throw Error('Le document est incomplet ou sa référence a changé.');
        const prior = id || rectifies ? await get(id || rectifies) : null;
        if (prior && prior.owner !== who.username) throw Error('Vous ne pouvez corriger que vos propres documents.');
        if (id && (!Object.hasOwn(stateRole, prior.status) || prior.revision !== expectedRevision || prior.snapshot.reference !== snapshot.reference)) {
            throw Error('Ce brouillon a changé ou a déjà été finalisé. Rouvrez le dossier depuis le registre.');
        }
        if (rectifies && (prior.status !== 'approved' || prior.id === documentId || prior.snapshot.reference === snapshot.reference)) {
            throw Error('Un rectificatif exige un original finalisé et une nouvelle référence.');
        }
        if ((rectifies && prior.rectifications?.length) || ((rectifies || prior?.rectifies) && snapshot.data.kind !== prior.snapshot.data.kind)) {
            throw Error('Conservez le modèle d’origine et poursuivez les corrections depuis le dernier dossier lié.');
        }
        const request = checkRequest(prior, correctionId);
        if (prior && !contentChanged(snapshot, prior.snapshot)) {
            if (rectifies) throw Error('Modifiez le contenu de l’original avant de créer un rectificatif.');
            return prior;
        }
        const at = Date.now(), snapshotHash = await digest(snapshot);
        const previous = prior && versions(prior).at(-1);
        const reason = revisionReason.trim() || (request ? 'Correction demandée par ' + request.actor + ' (' + request.role + ').' :
            rectifies ? 'Rectification du document final ' + prior.snapshot.reference + '.' :
            id ? 'Mise à jour du brouillon par OPS.' : 'Création du brouillon par OPS.');
        const entry = {
            documentId, snapshot: structuredClone(snapshot), snapshotHash, at, reason, actor: who.username, role: who.role,
            revision: id ? expectedRevision + 1 : 1,
            previousSeal: id ? previous.seal || previous.snapshotHash : '',
            correctionId: request?.id || '', correctionReason: request?.reason || ''
        };
        if (rectifies) entry.original = {
            id: prior.id, reference: prior.snapshot.reference, revision: prior.revision, snapshotHash: prior.snapshotHash
        };
        entry.seal = await digest(entry);
        let result;
        const event = {type: id ? 'updated' : 'created', status: 'draft', actor: who.username, role: who.role,
            at, note: reason, revision: entry.revision, cycle: id ? prior.cycle : 0};
        if (id) {
            result = await mutate(id, current => {
                checkCurrent(current, prior);
                current.revisions = [...versions(current), entry];
                current.snapshot = snapshot;
                current.snapshotHash = snapshotHash;
                current.revision = entry.revision;
                for (const task of current.tasks.filter(t => t.state === 'pending' && t.stage === 'OPS')) {
                    task.revision = entry.revision;
                    task.snapshotHash = snapshotHash;
                }
                if (current.status !== 'draft') {
                    for (const task of current.tasks.filter(t => t.state === 'pending')) {
                        task.state = 'completed';
                        task.completedAt = at;
                        task.note = 'Reprise en préparation par OPS.';
                    }
                    current.status = 'draft';
                    current.tasks.push(task(current, 'OPS', who.username, who.username));
                }
                current.events.push(event);
                resolveCorrection(current, current, entry);
                return current;
            });
        } else {
            result = {id: documentId, owner: who.username, status: 'draft', revision: 1, cycle: 0,
                snapshot, snapshotHash, createdAt: at, tasks: [], events: [event], revisions: [entry]};
            result.tasks.push(task(result, 'OPS', who.username, who.username));
            if (rectifies) {
                result.rectifies = {...entry.original};
                await mutate(rectifies, (original, store) => {
                    checkCurrent(original, prior);
                    original.rectifications ||= [];
                    original.rectifications.push({id: documentId, reference: snapshot.reference, at});
                    resolveCorrection(original, result, entry);
                    store.add(result);
                    return original;
                });
            } else {
                const db = await SIGDADatabase;
                await new Promise((resolve, reject) => {
                    const tx = db.transaction('requests', 'readwrite');
                    tx.objectStore('requests').add(result);
                    tx.oncomplete = resolve;
                    tx.onabort = () => reject(Error('Cette référence existe déjà ou le stockage est indisponible.'));
                });
                changed();
            }
        }
        await SIGDAUsage.log(rectifies ? 'rectify' : id ? 'draft_update' : 'draft_create', snapshot.reference);
        if (request) await SIGDAUsage.log('resolve_correction', prior.snapshot.reference);
        return result;
    }
    async function finalize(id,revision,cycle) {
        const who=session();SIGDAService.assertCreation();
        const current=await get(id),actualHash=await digest(current.snapshot);
        const record=await mutate(id,record=>{
            checkCurrent(record, current);
            if(!record||who.role!=='OPS'||record.owner!==who.username)throw new Error('Seul OPS peut finaliser ses propres documents.');
            if(record.revision!==revision||record.cycle!==cycle||!['draft','submitted','ap','dircab'].includes(record.status)||record.snapshotHash!==actualHash)throw new Error('Le document a changé ou est déjà finalisé. Actualisez son suivi.');
            record.status='approved';record.issuedAt=Date.now();record.approvedContentHash=record.snapshotHash;
            for(const t of record.tasks.filter(t=>t.state==='pending')){t.state='completed';t.completedAt=record.issuedAt;t.note='Clôturée : finalisation directe OPS, sans validation hiérarchique.';}
            record.events.push({type:'finalize',status:'approved',actor:who.username,role:who.role,at:record.issuedAt,note:'Document finalisé directement par OPS ; impression autorisée sans validation hiérarchique.',revision:record.revision,cycle:record.cycle});return record;
        });await SIGDAUsage.log('finalize',record.snapshot.reference);return record;
    }
    async function printAccess(id, revision) {
        const who = session(),current=await get(id),actualHash=await digest(current.snapshot);
        const record = await mutate(id, record => {
            checkCurrent(record, current);
            if (!record || !canSee(record) || record.status !== 'approved' || record.revision !== revision) throw new Error('Finalisez le document pour imprimer cette version.');
            if(record.approvedContentHash!==record.snapshotHash||record.snapshotHash!==actualHash)throw new Error('Le contenu de cette version finale a changé. Impression bloquée.');
            record.accesses = record.accesses || [];
            record.accesses.push({ actor: who.username, role: who.role, at: Date.now() });
            return record;
        });
        await SIGDAUsage.log('print_dialog', record.snapshot.reference);
    }
    return {all,get,canSee,saveDraft,contentChanged,requestCorrection,openCorrection,verifyArchive,versions,finalize,printAccess,stateRole,supervises,routing,route,counts,openRegister};
})();

(() => {
    const list = document.getElementById('demo-request-list');
    const status = document.getElementById('demo-request-status');
    const who = window.SIGDASession || {};
    const flow = window.SIGDAWorkflow;
    if (!list || !(flow.supervises() || who.role === 'OPS')) return;
    const states = {unrouted: 'À orienter', in_progress: 'En cours', processed: 'Traité'};
    const labels = {
        draft: 'Brouillon OPS', submitted: 'Contrôle de la coordinatrice', ap: 'Visa AP',
        dircab: 'Décision du Dircab', approved: 'Finalisé · impression autorisée', rejected: 'Refus final'
    };
    const fmt = new Intl.DateTimeFormat('fr', {dateStyle: 'short', timeStyle: 'short', timeZone: 'Africa/Kinshasa'});
    const issueDate = new Intl.DateTimeFormat('fr-FR', {dateStyle: 'long', timeZone: 'UTC'});
    const normalize = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('fr').trim();
    const lastEdit = record => record.events.at(-1)?.at || record.createdAt;
    const latest = record => Math.max(lastEdit(record), flow.routing(record).at || 0,
        record.corrections?.at(-1)?.at || 0, record.corrections?.at(-1)?.resolution?.at || 0);
    const title = record => documents[record.snapshot.data.kind]?.title || 'Document';
    const person = ({snapshot: {data}}) => data.name || data.item || data.subject || data.issuer_service || '';
    const changed = (draft, record) => draft.version !== flow.routing(record).version ||
        draft.revision !== record.revision || draft.status !== record.status;
    const edits = new Map();
    let records = [], page = 1, selectedId = '', sequence = 0;
    const perPage = 8;
    function el(tag, text = '', className = '') {
        const node = document.createElement(tag);
        node.textContent = text;
        node.className = className;
        return node;
    }
    function button(parent, text, action, primary = false) {
        const b = el('button', text, primary ? 'button button-primary' : 'button');
        b.type = 'button';
        b.addEventListener('click', action);
        parent.append(b);
        return b;
    }
    function field(parent, caption, control, id) {
        const label = el('label');
        const name = el('span', caption);
        if (id) control.id = id;
        label.append(name, control);
        parent.append(label);
        return name;
    }
    function details(parent, caption, className) {
        const section = el('details', '', className);
        section.append(el('summary', caption));
        parent.append(section);
        return section;
    }
    const toolbar = el('div', '', 'routing-filters');
    toolbar.setAttribute('role', 'search');
    toolbar.setAttribute('aria-label', 'Rechercher dans le registre du Dircab');
    const search = el('input');
    search.type = 'search';
    search.placeholder = 'Référence, agent, OPS, annotation…';
    field(toolbar, 'Rechercher', search, 'routing-search');
    const stateFilter = el('select');
    stateFilter.add(new Option('Tous les états', ''));
    for (const [key, text] of Object.entries(states)) stateFilter.add(new Option(text, key));
    field(toolbar, 'Traitement', stateFilter, 'routing-state');
    const destinationFilter = el('select');
    field(toolbar, 'Destination', destinationFilter, 'routing-destination');
    button(toolbar, 'Réinitialiser', () => { setFilters({}); search.focus(); });
    const suggestions = el('datalist');
    suggestions.id = 'routing-suggestions';
    const pager = el('div', '', 'routing-pager');
    const matches = el('p', '', 'routing-result');
    matches.setAttribute('role', 'status');
    const previous = button(pager, 'Précédent', () => goToPage(page - 1));
    const pageNumber = el('span');
    pager.append(pageNumber);
    const next = button(pager, 'Suivant', () => goToPage(page + 1));
    const corrections = el('input');
    corrections.type = 'checkbox';
    corrections.id = 'routing-corrections';
    const check = el('label', '', 'correction-filter');
    check.append(corrections, el('span', 'Corrections en attente'));
    const resultsRow = el('div', '', 'routing-summary');
    resultsRow.append(matches, check);
    list.before(toolbar, suggestions, resultsRow);
    list.after(pager);
    function setFilters({state = '', destination = '', id = '', corrections: showOpen = false}) {
        corrections.checked = showOpen;
        selectedId = id;
        stateFilter.value = state;
        destinationFilter.value = destination;
        search.value = id ? records.find(record => record.id === id)?.snapshot.reference || '' : '';
        page = 1;
        status.textContent = '';
        draw();
    }
    function goToPage(number) {
        page = number;
        draw();
        list.firstElementChild?.focus();
    }
    function searchChanged() {
        selectedId = '';
        page = 1;
        status.textContent = '';
        draw();
    }
    corrections.addEventListener('change', searchChanged);
    search.addEventListener('input', searchChanged);
    stateFilter.addEventListener('change', searchChanged);
    destinationFilter.addEventListener('change', searchChanged);
    window.addEventListener('sigda-open-register', event => setFilters(event.detail));
    window.addEventListener('sigda-view-changed', event => {
        if (event.detail.view === 'requests' && selectedId) requestAnimationFrame(() => list.firstElementChild?.focus());
    });

    function addSummary(card, record) {
        const entry = flow.routing(record);
        const header = el('div', '', 'routing-header');
        const identity = el('div');
        identity.append(el('p', record.snapshot.reference + ' · Révision ' + record.revision, 'routing-reference'),
            el('h2', title(record)), el('p', person(record)));
        const badges = el('div', '', 'routing-badges');
        badges.append(el('span', states[entry.state], 'routing-state'), el('span', labels[record.status], 'status-pill'));
        header.append(identity, badges);
        card.append(header, el('p', 'Saisie par ' + record.owner + ' · Document mis à jour le ' +
            fmt.format(lastEdit(record)) + ' (Kinshasa)', 'routing-meta'));
        const panel = el('div', '', 'routing-overview');
        const target = el('p');
        target.append(el('strong', 'Destination · '), el('span', entry.destination || 'À préciser par la supervision'));
        panel.append(target);
        if (entry.version) {
            if (entry.annotation) panel.append(el('p', entry.annotation, 'routing-note'));
            panel.append(el('p', 'Suivi par ' + entry.actor + ' (' + entry.role + ') · ' + fmt.format(entry.at) +
                ' · Révision ' + entry.revision, 'routing-meta'));
            if (entry.revision !== record.revision) {
                panel.append(el('strong', 'OPS a modifié le document depuis cette annotation ou orientation.', 'routing-warning'));
            }
        }
        card.append(panel);
    }
    function addEditor(card, record) {
        const entry = flow.routing(record);
        const draft = edits.get(record.id);
        const editor = details(card, entry.version ? 'Actualiser le suivi ou annoter' : 'Orienter le dossier', 'routing-editor');
        editor.open = Boolean(draft);
        const form = el('form', '', 'routing-form');
        const state = el('select');
        state.name = 'processing_state';
        state.add(new Option(states.in_progress, 'in_progress'));
        state.add(new Option(states.processed, 'processed'));
        state.value = draft?.state || (entry.version ? entry.state : 'in_progress');
        field(form, 'Traitement', state);
        const destination = el('input');
        destination.name = 'destination';
        destination.maxLength = 200;
        destination.required = true;
        destination.setAttribute('list', suggestions.id);
        destination.placeholder = 'Choisir ou saisir un destinataire';
        destination.value = draft?.destination ?? entry.destination;
        field(form, 'Destination', destination);
        const note = el('textarea');
        note.name = 'annotation';
        note.maxLength = 2000;
        note.rows = 3;
        note.placeholder = 'Décision prise, suite donnée ou consigne à OPS…';
        note.value = draft?.annotation || '';
        const noteLabel = field(form, 'Annotation', note);
        const save = el('button', 'Enregistrer le suivi', 'button button-primary');
        save.type = 'submit';
        form.append(el('p', 'Le suivi est visible par OPS et la supervision. Il ne change ni le document ni son impression.', 'routing-meta'), save);
        editor.append(form);
        function updateLabel() {
            const reopen = state.value === 'in_progress' && entry.state === 'processed';
            note.required = reopen || state.value === 'processed';
            noteLabel.textContent = reopen ? 'Motif de réouverture (obligatoire)' :
                note.required ? 'Annotation après traitement (obligatoire)' : 'Annotation (facultative)';
        }
        updateLabel();
        form.addEventListener('input', () => {
            updateLabel();
            edits.set(record.id, {
                revision: record.revision, status: record.status, version: entry.version,
                state: state.value, destination: destination.value, annotation: note.value
            });
        });
        if (draft && changed(draft, record)) {
            // Keep the typed note, but never silently rebase a user's decision on a newer revision.
            const stale = el('div', '', 'routing-conflict');
            stale.setAttribute('role', 'alert');
            stale.append(el('p', 'Le dossier a changé. Relisez le document et son suivi. Votre texte est conservé.'));
            button(stale, 'Reprendre sur la dernière version', () => {
                edits.set(record.id, {
                    revision: record.revision, status: record.status, version: entry.version,
                    state: entry.version ? entry.state : 'in_progress', destination: entry.destination || draft.destination,
                    annotation: draft.annotation
                });
                const updated = renderRecord(record);
                card.replaceWith(updated);
                updated.querySelector('[name=annotation]').focus();
            });
            editor.prepend(stale);
            for (const control of form.elements) control.disabled = true;
            return;
        }
        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (save.disabled) return;
            save.disabled = true;
            const fields = {state: state.value, destination: destination.value, annotation: note.value};
            const pending = edits.get(record.id);
            edits.delete(record.id);
            try {
                const updated = await flow.route(record.id, fields, record.revision, entry.version, record.status);
                window.dispatchEvent(new Event('sigda-input-saved'));
                const saved = flow.routing(updated);
                // Keep the just-routed file in view when its previous filter no longer matches.
                if (stateFilter.value && stateFilter.value !== saved.state ||
                    destinationFilter.value && destinationFilter.value !== saved.destination) {
                    setFilters({});
                }
                status.textContent = record.snapshot.reference + ' · ' + states[saved.state] + ' · ' + saved.destination;
                list.querySelector('[data-request-id="' + CSS.escape(record.id) + '"]')?.focus({preventScroll: true});
            } catch (error) {
                if (pending) edits.set(record.id, pending);
                status.textContent = error.message;
                save.disabled = false;
                refresh();
            }
        });
    }
    function addHistory(card, record) {
        if (record.routingHistory?.length) {
            const history = details(card, 'Historique du suivi (' + record.routingHistory.length + ')', 'routing-history');
            for (const event of [...record.routingHistory].reverse()) {
                const step = el('div', '', 'routing-event');
                step.append(el('strong', states[event.state] + ' · ' + event.destination), el('p',
                    'Suivi n° ' + event.version + ' · ' + fmt.format(event.at) + ' · ' + event.actor + ' (' + event.role +
                    ') · Révision ' + event.revision, 'routing-meta'));
                if (event.annotation) step.append(el('p', event.annotation, 'routing-note'));
                history.append(step);
            }
        }
        const history = details(card, 'Historique du document et des impressions', 'workflow-history');
        for (const event of record.events) history.append(el('p', fmt.format(event.at) + ' · ' +
            event.actor + ' (' + event.role + ') · ' + event.note + ' · Révision ' + event.revision));
        const taskLabels = {pending: 'En attente', completed: 'Terminée', returned: 'Retournée', approved: 'Validée', rejected: 'Refusée'};
        for (const task of record.tasks) history.append(el('p', 'Tâche ' + task.stage + ' → ' + task.assignee +
            ' · ' + taskLabels[task.state] + ' · Cycle ' + task.cycle + ' / révision ' + task.revision));
        for (const access of record.accesses || []) history.append(el('p', fmt.format(access.at) + ' · ' +
            access.actor + ' (' + access.role + ') · Ouverture du dialogue d’impression'));
        const dna = details(card, 'ADN numérique et révision', 'document-identity');
        dna.addEventListener('toggle', async () => {
            if (!dna.open || dna.childElementCount > 1) return;
            const holder = el('p', 'Calcul de l’empreinte…');
            dna.append(holder);
            try {
                const date = issueDate.format(new Date(record.snapshot.data.issue_date + 'T12:00:00Z'));
                const identity = await SIGDADNA.make(record.snapshot, record.id, record.revision, date);
                holder.textContent = identity.id + ' · Révision ' + identity.revision;
                dna.append(el('code', identity.hash));
            } catch { holder.textContent = 'L’empreinte ne peut pas être calculée sur cet appareil.'; }
        });
    }

    // Correction requests are addressed to the owner. Supervisors never edit the document.
    const pendingReasons = new Map();
    function addCorrectionSummary(card, record) {
        const open = flow.openCorrection(record);
        if (open) {
            const alert = el('div', '', 'correction-pending');
            alert.append(el('strong', 'Correction demandée à ' + record.owner.toUpperCase()),
                el('p', open.reason, 'routing-note'),
                el('p', open.actor + ' (' + open.role + ') · ' + fmt.format(open.at) +
                    ' · Révision ' + open.revision, 'routing-meta'));
            if (who.role === 'OPS') alert.append(el('p', record.status === 'approved' ?
                'Créez un rectificatif avec une nouvelle référence. L’original restera disponible.' :
                'Corrigez le contenu et enregistrez la nouvelle version. La demande restera ouverte si le document est inchangé.'));
            card.append(alert);
        }
        if (record.rectifies || record.rectifications?.length) {
            const links = el('div', '', 'rectification-links');
            function link(label, target) {
                button(links, label + ' · ' + target.reference, () => {
                    flow.openRegister({id: target.id});
                    list.firstElementChild?.focus();
                });
            }
            if (record.rectifies) link('Voir l’original', record.rectifies);
            for (const target of record.rectifications || []) link('Voir le rectificatif', target);
            card.append(links);
        }
    }
    function addCorrectionEditor(card, record) {
        if (flow.openCorrection(record) || record.rectifications?.length || record.status === 'rejected') return;
        const section = details(card, 'Demander une correction à OPS', 'correction-editor');
        const form = el('form', '', 'correction-form');
        const draft = pendingReasons.get(record.id);
        const note = el('textarea');
        note.name = 'correction_reason';
        note.required = true;
        note.rows = 3;
        note.maxLength = 2000;
        note.value = draft?.text || '';
        note.placeholder = 'Précisez le champ à revoir et la modification attendue.';
        field(form, 'Motif de la correction (obligatoire)', note);
        section.open = Boolean(draft);
        const send = el('button', 'Envoyer à OPS', 'button button-primary');
        send.type = 'submit';
        form.append(el('p', 'Seul ' + record.owner + ' peut modifier sa saisie. La demande ne bloque pas l’impression directe par OPS.', 'routing-meta'), send);
        section.append(form);
        const remember = () => pendingReasons.set(record.id, {revision: record.revision, status: record.status, text: note.value});
        if (draft && (draft.revision !== record.revision || draft.status !== record.status)) {
            const warning = el('div', '', 'routing-conflict');
            warning.append(el('p', 'Le document a changé. Relisez son contenu avant de confirmer votre demande.'));
            form.before(warning);
            send.disabled = note.disabled = true;
            button(warning, 'J’ai relu cette version', () => {
                send.disabled = note.disabled = false;
                remember();
                warning.remove();
                note.focus();
            });
        }
        note.addEventListener('input', remember);
        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (send.disabled) return;
            send.disabled = true;
            try {
                await flow.requestCorrection(record.id, note.value, record.revision, record.status);
                pendingReasons.delete(record.id);
                window.dispatchEvent(new Event('sigda-input-saved'));
                status.textContent = 'Correction demandée à OPS pour ' + record.snapshot.reference + '.';
                list.querySelector('[data-request-id="' + CSS.escape(record.id) + '"]')?.focus({preventScroll: true});
            } catch (error) {
                status.textContent = error.message;
                send.disabled = false;
                refresh();
            }
        });
    }
    function addCorrections(card, record) {
        if (!record.corrections?.length) return;
        const section = details(card, 'Demandes de correction (' + record.corrections.length + ')', 'correction-history');
        for (const item of [...record.corrections].reverse()) {
            const row = el('div', '', 'routing-event');
            row.append(el('strong', (item.resolution ? 'Traitée' : 'En attente') + ' · Révision ' + item.revision),
                el('p', item.actor + ' (' + item.role + ') · ' + fmt.format(item.at), 'routing-meta'),
                el('p', item.reason, 'routing-note'));
            const done = item.resolution;
            if (done) {
                row.append(el('p', 'Correction enregistrée par ' + done.actor + ' le ' + fmt.format(done.at) +
                    ' · ' + done.reference + ' · Révision ' + done.revision, 'routing-meta'),
                    el('p', done.reason, 'routing-note'));
            }
            section.append(row);
        }
    }
    function fieldLabels(before, after) {
        const fields = new Map([['kind', 'Modèle'], ['wording', 'Formulation'], ['agent_id', 'Identifiant du dossier agent']]);
        if (typeof compositionSchema !== 'undefined') {
            const specs = [...compositionSchema.common, ...compositionSchema.identity,
                ...(compositionSchema.models[before?.data.kind]?.fields || []),
                ...(compositionSchema.models[after.data.kind]?.fields || [])];
            for (const spec of specs) fields.set(spec.key, spec.label);
        }
        return fields;
    }
    function readable(key, value) {
        if (!value) return 'Non renseigné';
        if (key === 'kind') return documents[value]?.title || value;
        if (key === 'wording' && typeof wordingStyles !== 'undefined') return wordingStyles[value] || value;
        if (/^\d{4}-\d\d-\d\d$/.test(value)) return value.split('-').reverse().join('/');
        return value;
    }
    function compareFields(before, after) {
        const labels = fieldLabels(before, after);
        const data = after.data;
        const keys = new Set([...Object.keys(before?.data || {}), ...Object.keys(data)]);
        const diff = el('div', '', 'revision-diff');
        const all = el('dl', '', 'revision-fields');
        for (const key of keys) {
            if (key === 'csrfmiddlewaretoken' || key === 'revision_reason') continue;
            const label = labels.get(key) || key.replaceAll('_', ' ');
            if (data[key]) all.append(el('dt', label), el('dd', readable(key, data[key])));
            if (!before || (before.data[key] || '') === (data[key] || '')) continue;
            const row = el('div', '', 'revision-field');
            row.append(el('strong', label));
            for (const [caption, value] of [['Avant', before.data[key]], ['Après', data[key]]]) {
                const side = el('div');
                side.append(el('span', caption, 'routing-meta'), el('p', readable(key, value)));
                row.append(side);
            }
            diff.append(row);
        }
        if (before && before.text !== after.text) {
            const text = details(diff, 'Comparer les deux textes', 'revision-texts');
            for (const [caption, body] of [['Avant', before.text], ['Après', after.text]]) {
                const section = el('div');
                section.append(el('strong', caption), el('p', body, 'routing-note'));
                text.append(section);
            }
        }
        return {diff, all};
    }
    function addArchive(card, record) {
        const count = flow.versions(record)?.length || 0;
        const archive = details(card, 'Archives et modifications (' + count + ')', 'revision-archive');
        const integrity = el('p', 'Vérification des empreintes…', 'revision-integrity');
        integrity.setAttribute('role', 'status');
        archive.append(integrity);
        archive.addEventListener('toggle', async () => {
            if (!archive.open || archive.dataset.loaded) return;
            archive.dataset.loaded = 'true';
            try {
                const versions = await flow.verifyArchive(record);
                const original = versions[0].original;
                let source;
                if (original) {
                    const linked = await flow.get(original.id);
                    if (linked.snapshotHash !== original.snapshotHash || linked.revision !== original.revision) {
                        throw Error('Le lien avec la version originale ne peut pas être vérifié.');
                    }
                    source = linked.snapshot;
                }
                integrity.dataset.valid = 'true';
                integrity.textContent = 'Empreintes SHA-256 vérifiées · ' + count + (count > 1 ? ' versions' : ' version');
                if (versions[0].recovered) archive.append(el('p',
                    'La version la plus ancienne disponible est la révision ' + versions[0].revision +
                    '. Les textes antérieurs à l’archivage ne sont pas conservés.', 'routing-meta'));
                const select = el('select', '', 'revision-select');
                for (const item of [...versions].reverse()) select.add(new Option(
                    'Révision ' + item.revision + ' · ' + (item.at ? fmt.format(item.at) : 'Date inconnue') +
                    ' · ' + item.actor, String(item.revision)));
                field(archive, 'Version à consulter', select);
                const content = el('div', '', 'revision-content');
                archive.append(content);
                function show() {
                    const index = versions.findIndex(item => item.revision === Number(select.value));
                    const item = versions[index], previous = versions[index - 1];
                    SIGDAUsage.log('view_revision', item.snapshot.reference + ' · R' + item.revision);
                    const {diff, all} = compareFields(previous?.snapshot || source, item.snapshot);
                    content.replaceChildren(el('strong', item.actor + ' (' + item.role + ') · ' +
                        (item.at ? fmt.format(item.at) + ' (Kinshasa)' : 'Date inconnue')),
                        el('p', item.reason, 'routing-note'));
                    if (item.correctionReason) content.append(el('p', 'Demande reçue · ' + item.correctionReason, 'routing-note'));
                    if (previous || source) {
                        content.append(el('h3', previous ? 'Changements depuis la révision ' + previous.revision :
                            'Changements par rapport à ' + original.reference), diff);
                    }
                    content.append(el('h3', 'Texte de la révision ' + item.revision), el('p', item.snapshot.text, 'revision-body'));
                    const fields = details(content, 'Toutes les données de cette version', 'revision-complete');
                    fields.append(all);
                    const hash = details(content, 'Empreinte de l’enregistrement', 'revision-hash');
                    hash.append(el('code', item.snapshotHash));
                    if (item.seal) hash.append(el('p', 'Empreinte de la chaîne des versions', 'routing-meta'), el('code', item.seal));
                }
                select.addEventListener('change', show);
                show();
            } catch (error) {
                integrity.dataset.valid = 'false';
                integrity.textContent = error.message || 'Impossible de vérifier cette archive.';
            }
        });
    }
    function renderRecord(record) {
        const card = el('li', '', 'workflow-card');
        card.tabIndex = -1;
        card.dataset.requestId = record.id;
        card.dataset.processingState = flow.routing(record).state;
        addSummary(card, record);
        addCorrectionSummary(card, record);
        const actions = el('div', '', 'view-actions');
        const review = document => window.dispatchEvent(new CustomEvent('sigda-review-document', {detail: {record: document}}));
        button(actions, record.status === 'approved' ? 'Ouvrir le document final' : 'Consulter l’aperçu',
            () => review(record), flow.supervises() || record.status === 'approved');
        if (who.role === 'OPS' && record.owner === who.username) {
            if (Object.hasOwn(flow.stateRole, record.status)) button(actions, 'Corriger ou compléter',
                () => window.dispatchEvent(new CustomEvent('sigda-edit-document', {detail: {record}})));
            if (record.status === 'approved' && !record.rectifications?.length) button(actions, 'Créer un rectificatif',
                () => window.dispatchEvent(new CustomEvent('sigda-edit-document', {detail: {record, rectify: true}})));
            if (Object.hasOwn(flow.stateRole, record.status)) {
                const finish = button(actions, 'Finaliser et préparer l’impression', async () => {
                    finish.disabled = true;
                    try {
                        const issued = await flow.finalize(record.id, record.revision, record.cycle);
                        review(issued);
                        status.textContent = 'Document finalisé. Impression disponible immédiatement.';
                    } catch (error) {
                        status.textContent = error.message;
                        finish.disabled = false;
                    }
                }, true);
            }
        }
        card.append(actions);
        if (flow.supervises()) {
            addCorrectionEditor(card, record);
            addEditor(card, record);
        }
        addCorrections(card, record);
        addArchive(card, record);
        addHistory(card, record);
        return card;
    }
    function draw() {
        const query = normalize(search.value);
        const filtered = records.filter(record => {
            const route = flow.routing(record);
            if (selectedId) return record.id === selectedId;
            if (corrections.checked && !flow.openCorrection(record)) return false;
            if (stateFilter.value && route.state !== stateFilter.value) return false;
            if (destinationFilter.value && route.destination !== destinationFilter.value) return false;
            if (!query) return true;
            return normalize([title(record), record.owner, record.snapshot.reference, person(record),
                record.snapshot.data.registration, record.snapshot.data.subject, labels[record.status],
                ...(record.corrections || []).flatMap(item => [item.reason, item.actor, item.resolution?.reason]),
                ...(record.revisions || []).map(entry => entry.reason),
                ...(record.routingHistory || []).flatMap(r => [r.actor, r.annotation, r.destination])
            ].join(' ')).includes(query);
        });
        const pages = Math.max(1, Math.ceil(filtered.length / perPage));
        page = Math.max(1, Math.min(page, pages));
        pageNumber.textContent = 'Page ' + page + ' sur ' + pages;
        pager.hidden = pages === 1;
        previous.disabled = page === 1;
        next.disabled = page === pages;
        matches.textContent = filtered.length + (filtered.length > 1 ? ' dossiers affichés' : ' dossier affiché') +
            ' sur ' + records.length;
        list.replaceChildren(...filtered.slice((page - 1) * perPage, page * perPage).map(renderRecord));
        if (!filtered.length) {
            const empty = el('li', '', 'routing-empty');
            if (records.length) {
                empty.append(el('p', 'Aucun dossier ne correspond à ces critères.'));
                button(empty, 'Voir tous les dossiers', () => setFilters({}));
            } else if (who.role === 'OPS') {
                const link = el('a', 'Préparer un document', 'button button-primary');
                link.href = '#compose';
                link.dataset.composeStart = '';
                empty.append(el('p', 'Votre premier document apparaîtra ici dès son enregistrement.'), link);
            } else {
                empty.append(el('p', 'Aucun dossier enregistré par OPS dans ce navigateur.'),
                    el('p', 'Dans la démonstration, utilisez le compte OPS pour enregistrer un brouillon, puis revenez avec votre profil sur ce même navigateur.'));
            }
            list.append(empty);
        }
    }
    async function refresh() {
        const request = ++sequence;
        try {
            const all = await flow.all();
            for (const record of all) if (flow.openCorrection(record)) pendingReasons.delete(record.id);
            if (request !== sequence) return;
            records = all.sort((a, b) => latest(b) - latest(a));
            const destination = destinationFilter.value;
            const values = [...new Set(records.map(r => flow.routing(r).destination).filter(Boolean))].sort((a,b) => a.localeCompare(b, 'fr'));
            destinationFilter.replaceChildren(new Option('Toutes les destinations', ''), ...values.map(d => new Option(d, d)));
            if (values.includes(destination)) destinationFilter.value = destination;
            suggestions.replaceChildren(...[...new Set(['Dircab', 'AP', 'Coordinatrice', 'OPS', 'Secrétariat du Dircab', ...values])].map(d => new Option(d, d)));
            for (const node of document.querySelectorAll('[data-my-task-count]')) node.textContent = records.length;
            const active = document.activeElement;
            const activeForm = active?.closest('.routing-form,.correction-form');
            const editing = activeForm?.closest('.workflow-card')?.dataset.requestId;
            const start = editing && active.selectionStart;
            const end = editing && active.selectionEnd;
            draw();
            if (editing) {
                const current = list.querySelector('[data-request-id="' + CSS.escape(editing) + '"] .' + activeForm.classList[0]);
                const input = current?.elements.namedItem(active.name);
                if (input && !input.disabled) {
                    input.focus({preventScroll: true});
                    if (start != null) input.setSelectionRange(start, end);
                }
            }
            window.dispatchEvent(new CustomEvent('sigda-workflow-data', {detail: {records}}));
        } catch (error) {
            status.textContent = error.message || 'Le registre est indisponible. Actualisez la page.';
        }
    }
    window.addEventListener('sigda-workflow-changed', refresh);
    refresh();
})();
