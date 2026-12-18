"use strict";
(() => {
    const dialog = document.querySelector('[data-reader]');
    if (!dialog) return;
    const find = selector => dialog.querySelector(selector);
    const search = find('[data-reader-search]');
    const chapters = find('[data-reader-sections]');
    const stage = find('.manual-stage');
    const picture = find('[data-reader-image]');
    const transcript = find('[data-reader-text]');
    const status = find('[data-reader-status]');
    const number = find('[data-reader-number]');
    const toggle = find('[data-reader-mode]');
    const fit = find('[data-reader-fit]');
    const star = find('[data-reader-star]');
    const feedback = find('[data-reader-feedback]');
    const sha = find('[data-reader-download]').dataset.guideSha256;
    const key = 'sigda-manual-page-' + sha.slice(0,12);
    const bookmarks = new Set();
    try {
        for (const n of JSON.parse(localStorage.getItem(key + '-stars') || '[]')) {
            if (Number.isSafeInteger(n)) bookmarks.add(n);
        }
    } catch {}
    let fitPage = false;
    const asset = file => './assets/' + file + '?v=' + sha.slice(0,12);
    const normal = text => text.normalize('NFD').replace(/\p{M}/gu,'').toLocaleLowerCase('fr').replace(/\s+/g,' ').trim();
    let pages = [], current = 1, zoom = 1, textMode = false, loading = false;
    function selectPages() {
        const term = normal(search.value);
        chapters.replaceChildren();
        const entries = [...pages.entries()];
        entries.sort(([a],[b]) => Number(bookmarks.has(b+1))-Number(bookmarks.has(a+1)));
        for (const [index, page] of entries) {
            if (!term || normal(page.title + ' ' + page.text).includes(term)) {
                chapters.add(new Option((bookmarks.has(index+1) ? '★ ' : '') + (index+1) + ' · ' + page.title,index+1));
            }
        }
        chapters.disabled = !chapters.options.length;
        if (chapters.disabled) chapters.add(new Option('Aucun résultat', ''));
        else if ([...chapters.options].some(option=>Number(option.value)===current)) chapters.value=String(current);
        else render(Number(chapters.options[0].value));
    }
    function resize() {
        stage.classList.toggle('fit-page',fitPage);
        fit.hidden = textMode;
        fit.setAttribute('aria-pressed', String(fitPage));
        fit.textContent = fitPage ? 'Largeur' : 'Page entière';
        fit.title = fitPage ? 'Ajuster à la largeur' : 'Afficher la page entière';
        picture.style.width = fitPage ? '' : Math.round(zoom*100) + '%';
        transcript.style.fontSize = Math.max(1,zoom) + 'rem';
        find('[data-reader-zoom="0"]').textContent = fitPage ? 'Auto' : Math.round(zoom*100) + ' %';
        find('[data-reader-zoom="-1"]').disabled = fitPage || zoom <= (textMode ? 1 : .75);
        find('[data-reader-zoom="1"]').disabled = zoom >= 3;
    }
    function updateStar() {
        star.disabled = !pages.length;
        star.setAttribute('aria-pressed',String(bookmarks.has(current)));
        star.title = bookmarks.has(current) ? 'Retirer le signet' : 'Ajouter aux signets';
        star.setAttribute('aria-label',star.title);
    }
    star.addEventListener('click', () => {
        if (bookmarks.has(current)) bookmarks.delete(current);
        else bookmarks.add(current);
        updateStar();
        selectPages();
        feedback.textContent = bookmarks.has(current) ? 'Signet ajouté en tête de liste.' : 'Signet retiré.';
        try { localStorage.setItem(key + '-stars',JSON.stringify([...bookmarks])); }
        catch { feedback.textContent += ' Signets temporaires pour cette session.'; }
    });
    fit.addEventListener('click', () => {
        fitPage = !fitPage;
        zoom = 1;
        resize();
        stage.scrollTo(0,0);
    });
    function render(value) {
        if (!pages.length) return;
        current = Math.max(1,Math.min(pages.length,Math.round(value)||current));
        const page = pages[current-1];
        updateStar();
        number.value = String(current);
        chapters.value = String(current);
        find('[data-reader-step="-1"]').disabled = current<=1;
        find('[data-reader-step="1"]').disabled = current>=pages.length;
        stage.scrollTo(0,0);
        transcript.hidden = !textMode;
        transcript.textContent = page.text;
        picture.hidden = true;
        status.textContent = '';
        if (!textMode) {
            status.textContent = 'Chargement de la page ' + current + '…';
            picture.alt = 'Page ' + current + ' · ' + page.title + '. La version texte est disponible dans la barre de lecture.';
            picture.onload = () => { picture.hidden = textMode; status.textContent = ''; };
            picture.onerror = () => {
                status.textContent = 'Image indisponible. La page reste accessible en texte.';
                transcript.hidden = false;
            };
            picture.src = asset('guide-' + String(current).padStart(3,'0') + '.jpg');
        }
        resize();
        try { sessionStorage.setItem(key, String(current)); } catch {}
    }
    async function open(event) {
        if (dialog.open) return;
        if (document.body.classList.contains('menu-open')) document.querySelector('.menu-close')?.click();
        dialog.showModal();
        if (loading) return;
        if (pages.length) {render(current);return;}
        loading = true;
        status.textContent = 'Ouverture du manuel…';
        const end = window.SIGDAEffects?.begin(event.currentTarget, 'Ouverture du manuel…');
        try {
            const response = await fetch(asset('guide.json'), {signal:AbortSignal.timeout?.(20000)});
            if (!response.ok) throw Error();
            const data = await response.json();
            if (data.sha256!==sha || !data.pages?.length) throw Error();
            pages = data.pages;
            number.max = String(pages.length);
            find('[data-reader-total]').textContent = '/ ' + pages.length;
            try {current = Number(sessionStorage.getItem(key)) || 1;} catch {}
            selectPages();
            render(current);
        } catch {
            status.textContent = 'Le manuel ne peut pas être ouvert. Vérifiez votre connexion ou choisissez Télécharger le PDF.';
        } finally { loading = false; end?.(); }
    }
    for (const button of document.querySelectorAll('[data-guide-open]')) button.addEventListener('click',open);
    find('[data-reader-close]').addEventListener('click',()=>dialog.close());
    search.addEventListener('input',selectPages);
    chapters.addEventListener('change',()=>render(Number(chapters.value)));
    function changePage(value) {
        if (search.value) { search.value=''; selectPages(); }
        render(value);
    }
    number.addEventListener('change',()=>changePage(Number(number.value)));
    number.addEventListener('keydown',event=>{if(event.key==='Enter')number.blur();});
    for(const button of dialog.querySelectorAll('[data-reader-step]')) {
        button.addEventListener('click',()=>changePage(current+Number(button.dataset.readerStep)));
    }
    for(const button of dialog.querySelectorAll('[data-reader-zoom]')) {
        button.addEventListener('click',()=>{
            const step = Number(button.dataset.readerZoom);
            fitPage = false;
            zoom = step ? Math.max(textMode?1:.75,Math.min(3,zoom+step*.25)) : 1;
            resize();
        });
    }
    toggle.addEventListener('click',()=>{
        fitPage=false;
        textMode=!textMode;
        toggle.setAttribute('aria-pressed',String(textMode));
        toggle.textContent=textMode?'Image':'Texte';
        zoom=1;
        render(current);
    });
    dialog.addEventListener('keydown',event=>{
        if(event.target.matches('input,select') || event.altKey || event.ctrlKey || event.metaKey || zoom>1)return;
        if(event.key==='ArrowLeft' || event.key==='ArrowRight') {
            event.preventDefault();
            changePage(current+(event.key==='ArrowLeft'?-1:1));
        }
    });
})();
