// Run from the repository root after build_demo.py. All records are fictitious and isolated.
const assert = require('node:assert/strict');
const { readFileSync, mkdirSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { chromium } = require(process.env.SIGDA_PLAYWRIGHT_PATH || 'playwright');
const base = process.env.SIGDA_QA_BASE || 'http://127.0.0.1:8877/';
const remote = Boolean(process.env.SIGDA_QA_BASE);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
let browser;
async function main() {
    mkdirSync('tmp/pdfs',{recursive:true});
    browser = await chromium.launch({executablePath:process.env.SIGDA_CHROME, timeout:120000,
        args:['--renderer-process-limit=2','--disable-background-networking']});
    const page = await browser.newPage({viewport:{width:390,height:844},locale:'fr-FR',serviceWorkers:'block'});
    const errors = [];
    page.setDefaultTimeout(120000);
    page.on('requestfailed', r => {
        if (r.resourceType() === 'script' && !String(r.failure()?.errorText).includes('ABORTED')) console.warn('Script non chargé', r.url(), r.failure());
    });
    page.on('pageerror', e => { console.error(e.message); errors.push(e.message); });
    page.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + r.url()); });
    await page.addInitScript(()=>{
        window.print = () => window.printed = true;
        setInterval(()=>document.querySelector('.fx-result[open]')?.close(),75);
    });
    // Observe the very first layout while all deferred login JS is deliberately stalled.
    let proceed;
    const gate = new Promise(resolve => {proceed = resolve;});
    await page.route('**/signin.js*', async route => {await gate; await route.continue();});
    await page.goto(base+'login.html?test='+Date.now(), {waitUntil:'commit'});
    const loginButton = page.locator('#login-submit');
    await loginButton.waitFor();
    assert.equal(await page.locator('link[rel=stylesheet]').count(),0);
    assert(await page.evaluate(()=>getComputedStyle(document.querySelector('.login-shell')).display==='grid'));
    assert(await page.evaluate(()=>getComputedStyle(document.querySelector('.login-card'),'::before').backgroundImage.includes('EmblemRDC')));
    assert(await loginButton.isDisabled());
    proceed();
    await page.waitForFunction(()=>!document.querySelector('#login-submit').disabled);
    const version = await page.evaluate(()=>new URL(document.querySelector('script[src*="update.js"]').src).searchParams.get('v'));
    assert.match(version,/^[0-9a-f]{12}$/);
    const manifest = await page.evaluate(async()=>await (await fetch('./version.json?qa='+Date.now(),{cache:'no-store'})).json());
    assert.equal(manifest.version,version);
    async function checkFonts(title) {
        const result = await page.evaluate(async selector => {
            const normal = await document.fonts.load('450 16px "Source Sans 3"');
            const heading = await document.fonts.load('620 22px "Source Serif 4"');
            return [normal.length,heading.length,getComputedStyle(document.body).fontFamily,
                getComputedStyle(document.querySelector(selector)).fontFamily];
        },title);
        assert(result[0] && result[1], 'Both local fonts must load');
        assert.match(result[2], /Source Sans 3/);
        assert.match(result[3], /Source Serif 4/);
    }
    await checkFonts('.login-card h1');
    console.log('Styled mobile login before JavaScript and embedded typography',version);
    if (!remote) {
        // Simulate two versions and an offline retry using only a local test context.
        await page.waitForFunction(()=>localStorage.getItem('sigda-release:/version.json'));
        let newer = 'abcdefabcdef';
        await page.route('**/version.json*',route=>newer ? route.fulfill({json:{version:newer}}) : route.abort());
        await page.evaluate(()=>window.dispatchEvent(new Event('online')));
        const modal = page.locator('.release-dialog[open]');
        await modal.waitFor();
        await page.keyboard.press('Escape');
        assert(await modal.isVisible());
        await page.screenshot({path:'tmp/pdfs/update.png'});
        newer = null;
        await modal.locator('button').click();
        await modal.getByText('Réessayer la mise à jour').waitFor();
        newer = 'abcdefabcdef';
        await page.route('**/login.html*',async route=>{
            const response = await route.fetch();
            await route.fulfill({response,body:(await response.text()).replaceAll(version,newer)});
        });
        await Promise.all([page.waitForURL(/v=abcdefabcdef/),modal.locator('button').click()]);
        await page.unroute('**/version.json*');
        await page.unroute('**/login.html*');
        await page.evaluate(()=>localStorage.clear());
        console.log('Mandatory update, Escape blocked, offline retry and versioned navigation passed');
    }
    await page.unroute('**/signin.js*');
    await page.goto(base+'?cold='+Date.now(),{waitUntil:'commit'}).catch(e=>{if(!String(e).includes('ERR_ABORTED'))throw e;});
    await page.waitForURL(/login\.html/);
    async function login(role) {
        if (!page.url().includes('login.html')) {
            await page.evaluate(()=>document.querySelector('#demo-logout').click());
            await page.waitForURL(/login\.html/);
        }
        await page.locator('[data-demo-profile='+role+']').click();
        await page.locator('#login-submit').click();
        await page.waitForSelector('#demo-workspace:not([hidden])');
        await page.waitForFunction(name=>window.SIGDASession?.username===name,role);
        if(role!=='maintenance') await page.locator('.register-count').first().waitFor();
        if(page.viewportSize().width<=900)assert.equal(await page.locator('.app-shell').getAttribute('data-menu-collapsed'),'true');
    }
    async function sizes(label) {
        for (const width of [320,390,768,1024,1440]) {
            await page.setViewportSize({width,height:850});
            await page.waitForTimeout(490);
            const diff = await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
            assert(diff<=1,label+' overflow at '+width+': '+diff);
        }
    }
    const go = view=>page.evaluate(value=>location.hash=value,view);
    await sizes('login');
    await page.setViewportSize({width:390,height:844});
    await login('ops');
    await checkFonts('[data-view="overview"] h1');
    await page.locator('#menu-toggle').click();
    await page.locator('.sidebar [data-guide-open]').click();
    await page.locator('[data-reader-image]:visible').waitFor();
    async function checkReader() {
        const reader = page.locator('[data-reader][open]');
        await reader.locator('[data-reader-image]:visible').waitFor();
        for (const [width,height] of [[320,640],[390,844],[568,320],[768,1024],[1024,760],[1440,900]]) {
            await page.setViewportSize({width,height});
            await reader.evaluate(async d => {
                await Promise.all(d.getAnimations().map(animation => animation.finished.catch(()=>{})));
                await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            });
            const bounds = await reader.evaluate(d => {
                const box = d.getBoundingClientRect();
                const footer = d.querySelector('.manual-tools').getBoundingClientRect();
                return [box.x,box.y,box.width,box.height,d.scrollWidth-d.clientWidth,Math.round(footer.bottom)];
            });
            assert.deepEqual(bounds,[0,0,width,height,0,height]);
        }
        await reader.locator('[data-reader-fit]').click();
        const fits = await reader.locator('.manual-stage').evaluate(s=>s.scrollHeight===s.clientHeight);
        assert(fits,'A whole page must fit vertically.');
        await reader.locator('[data-reader-fit]').click();
        await page.setViewportSize({width:390,height:844});
    }
    await checkReader();
    await page.locator('[data-reader-step="1"]').click();
    const star = page.locator('[data-reader-star]');
    await star.click();
    assert.equal(await star.getAttribute('aria-pressed'),'true');
    assert.match(await page.locator('[data-reader-sections] option').first().innerText(),/^★ 2 ·/);
    await star.click();
    assert.equal(await star.getAttribute('aria-pressed'),'false');
    assert.equal(await page.locator('[data-reader-number]').inputValue(),'2');
    await page.locator('[data-reader-search]').fill('coordinatrice');
    assert(await page.locator('[data-reader-sections]').isEnabled());
    await page.locator('[data-reader-zoom="1"]').click();
    await page.locator('[data-reader-mode]').click();
    await page.locator('[data-reader-text]:visible').waitFor();
    await page.locator('[data-reader-close]').click();
    await go('compose');
    const next = page.locator('[data-compose-next]');
    await next.click();
    await page.locator('#compose-agent').selectOption({index:1});
    await next.click();
    await page.locator('#compose-since').fill('2024-01-10');
    await page.locator('#compose-purpose').fill('exercice fictif de suivi des dossiers');
    await next.click();
    await page.locator('[data-compose-save]:visible').click();
    const card = page.locator('.workflow-card[data-request-id]').first();
    await card.waitFor();
    assert.equal(await card.locator('.routing-form').count(),0);
    const record = ()=>page.evaluate(async()=>(await SIGDAWorkflow.all())[0]);
    const draft = await record();
    await login('coord');
    await page.locator('.register-follow').click();
    await card.getByText('Consulter l’aperçu',{exact:true}).click();
    await page.locator('[data-compose-view]:enabled').waitFor();
    assert(await page.locator('[data-compose-print]').isDisabled());
    await page.locator('[data-tasks-back]').click();
    async function follow(state, text) {
        const editor=card.locator('.routing-editor');
        if (!await editor.evaluate(e=>e.open)) await editor.locator('summary').click();
        await editor.locator('select').selectOption(state);
        await editor.locator('input[name=destination]').fill('AP');
        await editor.locator('textarea').fill(text);
        await editor.locator('button[type=submit]').click();
        await card.locator('.routing-overview').getByText(text).waitFor();
    }
    await follow('in_progress','Relire le dossier.');
    async function requestFix(reason) {
        assert.equal(await card.getByText('Corriger ou compléter',{exact:true}).count(),0);
        assert.equal(await card.getByText('Créer un rectificatif',{exact:true}).count(),0);
        await card.locator('.correction-editor summary').click();
        await card.locator('.correction-form textarea').fill(reason);
        await card.locator('.correction-form button[type=submit]').click();
        await card.locator('.correction-pending').getByText(reason,{exact:false}).waitFor();
    }
    await requestFix('Vérifier la date de prise de fonction.');
    const awaiting = await record();
    assert.deepEqual(awaiting.snapshot,draft.snapshot);
    assert.equal(awaiting.corrections[0].role,'COORD');
    await sizes('register');
    async function amend(action,date,reason) {
        await login('ops');
        await page.locator('.correction-queue').click();
        await card.getByText(action,{exact:true}).click();
        await page.locator('.composer-correction:visible').waitFor();
        await next.click();
        await next.click();
        await page.locator('#compose-since').fill(date);
        await next.click();
        await page.locator('[data-revision-reason]:visible').fill(reason);
        await page.locator('[data-compose-save]:visible').click();
        await card.waitFor();
        await page.waitForFunction(()=>!document.querySelector('.correction-queue'));
    }
    await amend('Corriger ou compléter','2024-01-11','Date vérifiée sur le dossier fictif.');
    const revised = await record();
    assert.equal(revised.revision,2);
    assert.equal(revised.corrections[0].resolution.revision,2);
    assert.deepEqual(revised.revisions[0].snapshot,draft.snapshot);
    assert.equal(revised.revisions[1].reason,'Date vérifiée sur le dossier fictif.');
    assert.equal(revised.revisions[1].snapshot.data.since,'2024-01-11');
    assert.notEqual(revised.snapshotHash,draft.snapshotHash);
    const archive = card.locator('.revision-archive');
    await archive.locator('summary').first().click();
    const versionSelect = archive.locator('select');
    await versionSelect.waitFor();
    assert.equal(await versionSelect.inputValue(),'2');
    assert((await archive.locator('.revision-diff').innerText()).includes('10/01/2024'));
    await versionSelect.selectOption('1');
    assert.equal(await archive.locator('.revision-body').textContent(),draft.snapshot.text);
    await archive.locator('summary').first().click();
    console.log('Requested correction, owner edit and archive comparison passed');
    await card.getByText('Finaliser et préparer l’impression',{exact:true}).click();
    await page.locator('[data-compose-print]:enabled').click();
    await page.waitForFunction(()=>window.printed);
    await page.pdf({path:'tmp/pdfs/final-ops.pdf',format:'A4',printBackground:true});
    await login('ap');
    await go('requests');
    await follow('processed','Dossier remis.');
    await login('dircab');
    await go('requests');
    await follow('processed','Copie classée.');
    const final = await record();
    assert.equal(final.snapshotHash,revised.snapshotHash);
    assert.equal(final.approvedContentHash,revised.snapshotHash);
    assert.deepEqual(final.routingHistory.map(e=>e.role),['COORD','AP','DIRCAB']);
    assert.equal(final.accesses.length,1);
    await requestFix('Rectifier à nouveau la date après émission.');
    await amend('Créer un rectificatif','2024-01-12','Date corrigée après émission.');
    const saved = await page.evaluate(()=>SIGDAWorkflow.all());
    const original = saved.find(r=>r.id===final.id);
    const linked = saved.find(r=>r.rectifies?.id===final.id);
    assert.equal(saved.length,2);
    assert.deepEqual(original.snapshot,final.snapshot);
    assert.equal(original.approvedContentHash,final.approvedContentHash);
    assert.equal(original.corrections[1].resolution.id,linked.id);
    assert.notEqual(linked.snapshot.reference,original.snapshot.reference);
    assert.equal(linked.snapshot.data.since,'2024-01-12');
    assert.equal(linked.status,'draft');
    console.log('Separate rectification and preservation of the original passed');
    await login('maintenance');
    assert.equal((await record()).revisions,undefined);
    assert.equal((await record()).corrections,undefined);
    assert.equal((await record()).snapshot,undefined);
    assert.equal((await record()).routingHistory,undefined);
    await page.evaluate(()=>document.querySelector('#demo-logout').click());
    await page.waitForURL(/login\.html/);
    const [download] = await Promise.all([page.waitForEvent('download'),page.locator('[data-demo-guide]').click()]);
    assert.equal(sha(readFileSync(await download.path())),sha(readFileSync('docs/manual/Guide_utilisateur_SIGDA_demo.pdf')));
    assert.deepEqual(errors,[]);
    console.log('Five profiles, tracking, annotations, direct printing, file identity, guide and widths passed',version);
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>browser?.close());
