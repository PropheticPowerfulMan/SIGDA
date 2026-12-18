"use strict";
window.SIGDAWorkflow = (() => {
    const stateRole = { draft: 'OPS', submitted: 'COORD', ap: 'AP', dircab: 'DIRCAB' };
    const next = { draft: ['COORD','submitted'], submitted: ['AP','ap'], ap: ['DIRCAB','dircab'] };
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
        return normalize(record);
    }
    async function mutate(id, change) {
        const db=await SIGDADatabase;
        return new Promise((resolve,reject)=>{
            const tx=db.transaction('requests','readwrite'),store=tx.objectStore('requests');let result,problem;
            const r=store.get(id);r.onsuccess=()=>{try{result=change(r.result && normalize(r.result));store.put(result);}catch(error){problem=error;tx.abort();}};
            tx.oncomplete=()=>{changed();resolve(result);};
            tx.onabort=()=>reject(problem||new Error('La tâche a changé. Actualisez le suivi.'));tx.onerror=()=>reject(problem||new Error('La base ne peut pas enregistrer cette action.'));
        });
    }
    // Routing is a separate append-only journal. It never changes the document or its digital identity.
    const routing = record => record.routingHistory?.at(-1) || {
        version: 0, state: 'unrouted', destination: '', annotation: '', at: null, actor: '', role: ''
    };
    function counts(records) {
        const totals = {unrouted: 0, in_progress: 0, processed: 0, total: records.length};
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
        const result = await mutate(id, record => {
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
    async function saveDraft(snapshot,id='',expectedRevision=0) {
        const who=session();if(who.role!=='OPS')throw new Error('La préparation appartient au profil OPS.');
        SIGDAService.assertCreation();
        const snapshotHash=await digest(snapshot);
        let record;
        if(id){record=await mutate(id,record=>{if(!record||record.owner!==who.username||record.status!=='draft'||record.revision!==expectedRevision)throw new Error('Ce brouillon a changé ou est déjà en validation.');if(record.snapshotHash===snapshotHash)return record;record.snapshot=snapshot;record.snapshotHash=snapshotHash;record.revision+=1;record.tasks.filter(t=>t.state==='pending').forEach(t=>{t.revision=record.revision;t.snapshotHash=snapshotHash;});record.events.push({type:'updated',status:'draft',actor:who.username,role:who.role,at:Date.now(),note:'Nouvelle révision enregistrée.',revision:record.revision,cycle:record.cycle});return record;});}
        else {
            record={id:snapshot.documentId||crypto.randomUUID(),owner:who.username,status:'draft',revision:1,cycle:0,snapshot,snapshotHash,createdAt:Date.now(),tasks:[],events:[]};
            record.tasks.push(task(record,'OPS',who.username,who.username));record.events.push({type:'created',status:'draft',actor:who.username,role:who.role,at:Date.now(),note:'Document préparé depuis la base agents.',revision:1,cycle:0});
            const db=await SIGDADatabase;await new Promise((resolve,reject)=>{const tx=db.transaction('requests','readwrite');tx.objectStore('requests').add(record);tx.oncomplete=resolve;tx.onerror=reject;});changed();
        }
        await SIGDAUsage.log(id?'draft_update':'draft_create',snapshot.reference);return record;
    }
    async function act(id,action,assignee,note,due,revision,cycle) {
        const who=session();
        if(action==='submit')SIGDAService.assertCreation();
        const record=await mutate(id,record=>{
            if(!record||!canSee(record)||record.revision!==revision||record.cycle!==cycle)throw new Error('Le dossier ou sa révision a changé. Actualisez.');
            const active=record.tasks.find(t=>t.state==='pending');
            if(!active||active.assignee!==who.username||active.stage!==who.role||stateRole[record.status]!==who.role)throw new Error('Cette tâche ne vous est pas attribuée.');
            if(who.role!=='OPS'&&record.owner===who.username)throw new Error('Vous ne pouvez pas valider votre propre document.');
            if(active.revision!==record.revision||active.snapshotHash!==record.snapshotHash)throw new Error('La version ne correspond pas à la tâche.');
            const allowed=who.role==='OPS'?['submit']:who.role==='DIRCAB'?['approve','return','reject']:['approve','return'];
            if(!allowed.includes(action))throw new Error('Action non autorisée pour ce profil.');
            note=(note||'').trim();if(['return','reject'].includes(action)&&!note)throw new Error('Le motif est obligatoire pour un retour ou un refus.');
            const before=record.status;let after=action==='return'?'draft':action==='reject'?'rejected':next[before]?.[1]||'approved';
            if(!['return','reject'].includes(action)&&next[before]&&assignee!==next[before][0].toLowerCase())throw new Error('Choisissez le responsable de la prochaine étape.');
            if(after==='approved'){
                const stages=record.tasks.filter(t=>t.cycle===record.cycle&&t.revision===record.revision&&t.snapshotHash===record.snapshotHash&&t.state==='approved').map(t=>t.stage);
                if(!stages.includes('AP')||!stages.some(s=>['SECAD','COORD'].includes(s)))throw new Error('Les contrôles de la coordination et de l’AP sont requis dans cet ancien circuit.');
                record.issuedAt=Date.now();record.approvedContentHash=record.snapshotHash;
            }
            active.state=action==='return'?'returned':action==='reject'?'rejected':action==='submit'?'completed':'approved';active.completedAt=Date.now();active.note=note;
            if(action==='submit')record.cycle+=1;
            record.status=after;
            if(action==='return')record.tasks.push(task(record,'OPS',record.owner,who.username));
            else if(!['approved','rejected'].includes(after))record.tasks.push(task(record,stateRole[after],assignee,who.username,due));
            const labels={submit:'Transmission à la coordinatrice',approve:who.role==='DIRCAB'?'Validation finale DIRCAB':`Contrôle / visa ${who.role}`,return:`Retour à OPS par ${who.role}`,reject:'Refus final DIRCAB'};
            record.events.push({type:action,status:after,actor:who.username,role:who.role,at:Date.now(),note:labels[action]+(note?' · '+note:''),revision:record.revision,cycle:record.cycle});return record;
        });
        await SIGDAUsage.log(action,record.snapshot.reference);return record;
    }
    async function finalize(id,revision,cycle) {
        const who=session();SIGDAService.assertCreation();
        const current=await get(id),actualHash=await digest(current.snapshot);
        const record=await mutate(id,record=>{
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
            if (!record || !canSee(record) || record.status !== 'approved' || record.revision !== revision) throw new Error('Finalisez le document pour imprimer cette version.');
            if(record.approvedContentHash!==record.snapshotHash||record.snapshotHash!==actualHash)throw new Error('Le contenu de cette version finale a changé. Impression bloquée.');
            record.accesses = record.accesses || [];
            record.accesses.push({ actor: who.username, role: who.role, at: Date.now() });
            return record;
        });
        await SIGDAUsage.log('print_dialog', record.snapshot.reference);
    }
    return {all,get,canSee,saveDraft,act,finalize,printAccess,stateRole,next,supervises,routing,route,counts,openRegister};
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
    const latest = record => Math.max(lastEdit(record), flow.routing(record).at || 0);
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
    list.before(toolbar, suggestions, matches);
    list.after(pager);
    function setFilters({state = '', destination = '', id = ''}) {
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

    function addLegacyTask(card, record, active) {
        const form = el('form', '', 'task-form');
        form.append(el('strong', 'Tâche du circuit antérieur · ' + active.assignee),
            el('p', 'Attribuée par ' + active.assignedBy + (active.dueAt ? ' · Échéance ' + fmt.format(active.dueAt) : '')));
        const target = flow.next[record.status]?.[0];
        const assignee = el('select');
        const due = el('input');
        if (target) {
            assignee.add(new Option(target + ' · ' + target.toLowerCase(), target.toLowerCase()));
            field(form, 'Confier la prochaine tâche au compte ' + target, assignee);
            due.type = 'datetime-local';
            field(form, 'Échéance facultative (heure de votre appareil)', due);
        }
        const note = el('textarea');
        note.rows = 3;
        note.maxLength = 350;
        field(form, 'Commentaire ou motif du retour', note);
        const controls = el('div', '', 'view-actions');
        async function decide(action) {
            for (const b of controls.children) b.disabled = true;
            try {
                await flow.act(record.id, action, assignee.value, note.value, due.value, record.revision, record.cycle);
                status.textContent = 'Décision enregistrée.';
            } catch (error) {
                status.textContent = error.message;
                for (const b of controls.children) b.disabled = false;
            }
        }
        const approve = {
            COORD: 'Contrôler et transmettre à AP',
            AP: 'Donner le visa et transmettre à DIRCAB',
            DIRCAB: 'Valider définitivement et autoriser l’impression'
        };
        button(controls, approve[who.role], () => decide('approve'), true);
        button(controls, 'Retourner à OPS pour correction', () => decide('return'));
        if (who.role === 'DIRCAB') button(controls, 'Refuser le document', () => decide('reject'));
        form.append(controls);
        form.addEventListener('submit', event => event.preventDefault());
        card.append(form);
    }
    function renderRecord(record) {
        const card = el('li', '', 'workflow-card');
        card.tabIndex = -1;
        card.dataset.requestId = record.id;
        card.dataset.processingState = flow.routing(record).state;
        addSummary(card, record);
        const actions = el('div', '', 'view-actions');
        const review = document => window.dispatchEvent(new CustomEvent('sigda-review-document', {detail: {record: document}}));
        button(actions, record.status === 'approved' ? 'Ouvrir le document final' : 'Consulter l’aperçu',
            () => review(record), flow.supervises() || record.status === 'approved');
        if (who.role === 'OPS' && record.owner === who.username) {
            if (record.status === 'draft') button(actions, 'Corriger ou compléter',
                () => window.dispatchEvent(new CustomEvent('sigda-edit-document', {detail: {record}})));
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
            addEditor(card, record);
            const active = record.tasks.find(t => t.state === 'pending');
            if (active?.assignee === who.username && active.stage === who.role) addLegacyTask(card, record, active);
        }
        addHistory(card, record);
        return card;
    }
    function draw() {
        const query = normalize(search.value);
        const filtered = records.filter(record => {
            const route = flow.routing(record);
            if (selectedId) return record.id === selectedId;
            if (stateFilter.value && route.state !== stateFilter.value) return false;
            if (destinationFilter.value && route.destination !== destinationFilter.value) return false;
            if (!query) return true;
            return normalize([title(record), record.owner, record.snapshot.reference, person(record),
                record.snapshot.data.registration, record.snapshot.data.subject, labels[record.status],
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
            if (request !== sequence) return;
            records = all.sort((a, b) => latest(b) - latest(a));
            const destination = destinationFilter.value;
            const values = [...new Set(records.map(r => flow.routing(r).destination).filter(Boolean))].sort((a,b) => a.localeCompare(b, 'fr'));
            destinationFilter.replaceChildren(new Option('Toutes les destinations', ''), ...values.map(d => new Option(d, d)));
            if (values.includes(destination)) destinationFilter.value = destination;
            suggestions.replaceChildren(...[...new Set(['Dircab', 'AP', 'Coordinatrice', 'OPS', 'Secrétariat du Dircab', ...values])].map(d => new Option(d, d)));
            for (const node of document.querySelectorAll('[data-my-task-count]')) node.textContent = records.length;
            const active = document.activeElement;
            const editing = active?.closest('.routing-form')?.closest('.workflow-card')?.dataset.requestId;
            const start = editing && active.selectionStart;
            const end = editing && active.selectionEnd;
            draw();
            if (editing) {
                const current = list.querySelector('[data-request-id="' + CSS.escape(editing) + '"] .routing-form');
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
