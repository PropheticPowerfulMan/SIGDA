/* Capture actual fictitious screens; no personal browser profile or real service. */
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const {chromium}=require(process.env.SIGDA_PLAYWRIGHT_PATH||'C:/Users/user/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const ROOT=path.resolve(__dirname,'..'),OUT=path.join(ROOT,'docs/manual/screenshots'),entries=[];
const updatesOnly=process.argv.includes('--revisions');
const pending=new Map();
const interpreter=process.env.SIGDA_PYTHON||path.join(ROOT,'.venv/Scripts/python.exe');
fs.mkdirSync(path.join(ROOT,'tmp/pdfs'),{recursive:true});
const password=crypto.randomBytes(24).toString('base64url'),env={...process.env,SIGDA_CAPTURE_ID:crypto.randomUUID(),SIGDA_MAINTENANCE_PASSWORD:password};
// Serve the public preview in-process. A separate interpreter is only needed by Django.
const dist=path.join(ROOT,process.env.SIGDA_CAPTURE_DIST||'dist/demo');
const types={'.js':'application/javascript','.css':'text/css','.html':'text/html; charset=utf-8','.json':'application/json','.webmanifest':'application/manifest+json','.jpeg':'image/jpeg','.jpg':'image/jpeg','.png':'image/png','.woff2':'font/woff2','.ttf':'font/ttf','.svg':'image/svg+xml','.pdf':'application/pdf'};
const preview=require('node:http').createServer((req,res)=>{
 const pathname=new URL(req.url,'http://localhost').pathname;
 const file=path.resolve(dist,'.'+(pathname==='/'?'/index.html':pathname));
 if(!file.startsWith(dist+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);return res.end();}
 res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream'});
 fs.createReadStream(file).pipe(res);
}).listen(8858,'127.0.0.1');
const servers=(updatesOnly?[]:['private']).map(mode=>{const child=spawn(interpreter,[path.join(ROOT,'scripts/manual_fixture.py'),mode],{cwd:ROOT,env,windowsHide:true,stdio:['pipe','ignore','pipe']});let log='';child.stderr.on('data',data=>log=(log+data).slice(-3000));child.on('exit',code=>{if(code)console.error(mode+' fixture: '+log);});return child;});
fs.mkdirSync(OUT,{recursive:true});
async function ready(url){for(let i=0;i<700;i++){try{if((await fetch(url)).ok)return;}catch{}await new Promise(r=>setTimeout(r,300));}throw Error('Service fictif indisponible: '+url);}
(async()=>{let browser;try{
 await ready('http://127.0.0.1:8858/login.html');
 if(!updatesOnly)await ready('http://127.0.0.1:8859/connexion/');
 browser=await chromium.launch({args:['--disable-background-networking','--renderer-process-limit=2'],timeout:150000,executablePath:process.env.SIGDA_CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
 const p=await browser.newPage({viewport:{width:1180,height:850},deviceScaleFactor:1,reducedMotion:'reduce',locale:'fr-FR',timezoneId:'Africa/Kinshasa',serviceWorkers:'block'});p.setDefaultTimeout(90000);
 await p.addInitScript(()=>{window.__sigdaHoldResult=false;setInterval(()=>{const d=document.querySelector('.fx-result');if(d?.open&&!window.__sigdaHoldResult)d.close();},120);});
 const errors=[];p.on('pageerror',e=>{errors.push(e.message);console.error(e.message);});
 const settle=async()=>p.evaluate(async()=>{
   await document.fonts.ready;
   await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
   const motions=document.getAnimations().filter(a=>Number.isFinite(a.effect?.getComputedTiming().endTime));
   await Promise.race([Promise.allSettled(motions.map(a=>a.finished)),new Promise(resolve=>setTimeout(resolve,800))]);
 });
 const closeResult=async()=>{await p.evaluate(()=>{const d=document.querySelector('.fx-result');if(d?.open)d.close();});};
 const cdp=await p.context().newCDPSession(p);
 // Chrome rasterizes each target at native 4K density. Never stretch a captured bitmap.
 async function shot(name,label,surface='Démonstration publique',locator=null,keepDialog=false){
   await settle();if(!keepDialog)await closeResult();await p.waitForTimeout(350);
   const viewport=p.viewportSize(),filename=name+'.jpg';
   const box=locator?await locator.boundingBox():viewport;
   const longest=Math.max(box.width,box.height);
   const deviceScaleFactor=(locator?3850:3840)/longest;
   await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor,mobile:false});
   if(locator)await locator.evaluate(e=>{
     e.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
     // Isolate the actual panel from unrelated navigation bars outside the crop.
     for(const item of document.querySelectorAll('body *')){
       if(item.contains(e)||e.contains(item))continue;
       if(!['fixed','sticky'].includes(getComputedStyle(item).position))continue;
       item.dataset.captureVisibility=item.style.visibility;
       item.style.visibility='hidden';
     }
   });
   await settle();
   const clip=locator ? await locator.evaluate(e=>{
     const r=e.getBoundingClientRect();
     return {x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height,scale:1};
   }):{x:0,y:0,...viewport,scale:1};
   let bytes,dimensions;
   for(let pass=0;pass<2;pass++){
     // Capture from Chrome directly. Playwright normalizes screenshots to the
     // context's initial density when emulated metrics change per panel.
     const options={format:'jpeg',quality:90,fromSurface:true};
     // A viewport screenshot starts at the current scroll offset. A clip at
     // document origin would cut off dialogs opened from a long form.
     if(locator||pass){options.clip=clip;options.captureBeyondViewport=true;}
     const result=await cdp.send('Page.captureScreenshot',options);
     bytes=Buffer.from(result.data,'base64');
     let cursor=2;
     while(cursor<bytes.length){
       const marker=bytes[cursor+1];
       if([0xc0,0xc1,0xc2].includes(marker)){
         dimensions={width:bytes.readUInt16BE(cursor+7),height:bytes.readUInt16BE(cursor+5)};
         break;
       }
       cursor+=2+bytes.readUInt16BE(cursor+2);
     }
     assert.ok(dimensions,'Dimensions JPEG indisponibles.');
     if(Math.max(dimensions.width,dimensions.height)>=3840)break;
     clip.scale*=3850/Math.max(dimensions.width,dimensions.height);
   }
   assert.ok(Math.max(dimensions.width,dimensions.height)>=3840,name+' capture below 4K '+JSON.stringify(dimensions));
   pending.set(filename,bytes);
   entries.push({file:filename,label,surface,url:p.url(),viewport,pixels:dimensions,deviceScaleFactor,clipScale:clip.scale,sha256:crypto.createHash('sha256').update(bytes).digest('hex')});
   if(locator)await p.evaluate(()=>{for(const item of document.querySelectorAll('[data-capture-visibility]')){item.style.visibility=item.dataset.captureVisibility;delete item.dataset.captureVisibility;}});
   await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:1,mobile:false});
   if(updatesOnly){
     const temp=path.join(ROOT,'tmp/pdfs/revisions-shots');
     fs.mkdirSync(temp,{recursive:true});
     fs.writeFileSync(path.join(temp,filename),bytes);
     fs.writeFileSync(path.join(temp,name+'.json'),JSON.stringify(entries.at(-1),null,2));
   }
   console.log('capture '+name+' '+dimensions.width+'x'+dimensions.height);
 }
 async function login(role,privateMode=false){await p.goto(privateMode?'http://127.0.0.1:8859/connexion/':'http://127.0.0.1:8858/login.html');await closeResult();await p.getByLabel('Identifiant',{exact:true}).fill(role);await p.getByLabel('Mot de passe',{exact:true}).fill(role==='guide-maintenance'?password:'SIGDA-demo-2026!');await p.getByRole('button',{name:'Se connecter',exact:true}).click();await p.getByRole('heading',{name:/Tableau de bord|Administration technique/}).waitFor();await closeResult();await settle();}
 async function go(view){await p.evaluate(view=>location.hash=view,view);await settle();}
 await p.goto('http://127.0.0.1:8858/login.html');await p.setViewportSize({width:1180,height:1140});if(!updatesOnly)await shot('01-connexion','Connexion et téléchargement du guide');
 await p.setViewportSize({width:1180,height:850});
 // A capture preview may use the checked-in reader styles before the next static build.
 if(process.env.SIGDA_CAPTURE_READER_CSS==='source'){
   await p.addStyleTag({path:path.join(ROOT,'apps/demo/guide-reader.css')});
 }
 await p.locator('[data-guide-open]').first().click();
 await p.locator('[data-reader-sections]').selectOption('2');
 const contents=p.locator('[data-reader-image][src*="guide-002.jpg"]');
 await contents.waitFor();await contents.evaluate(img=>img.decode());
 const reader=p.locator('[data-reader]');
 const bounds=await reader.boundingBox();
 assert.ok(bounds.width>=1178 && bounds.height>=848,'Le lecteur doit couvrir la fenêtre.');
 const fit=p.locator('[data-reader-fit]'),bookmark=p.locator('[data-reader-star]');
 await fit.click();assert.equal(await fit.getAttribute('aria-pressed'),'true');await fit.click();
 await bookmark.click();assert.equal(await bookmark.getAttribute('aria-pressed'),'true');
 await shot('43-manuel','Lecteur plein écran et signet sur le sommaire de l’édition précédente');
 await p.locator('[data-reader-close]').click();
 if(!updatesOnly){
 await p.setViewportSize({width:390,height:844});await shot('02-connexion-mobile','Connexion sur téléphone');await p.setViewportSize({width:1180,height:850});
 await p.evaluate(()=>window.__sigdaHoldResult=true);await p.getByLabel('Identifiant',{exact:true}).fill('ops');await p.getByLabel('Mot de passe',{exact:true}).fill('erreur-de-test');await p.getByRole('button',{name:'Se connecter',exact:true}).click();await p.locator('.fx-result[open]').waitFor();await shot('03-erreur-connexion','Erreur de connexion simulée',undefined,null,true);await closeResult();await p.evaluate(()=>window.__sigdaHoldResult=false);
 await login('ops');await shot('04-tableau-ops','Tableau de bord OPS',undefined,p.locator('[data-view=overview]'));
 await p.locator('#menu-toggle').click();await shot('05-menu-rail','Menu réduit en rail d’icônes');await p.locator('#menu-toggle').click();
 await p.setViewportSize({width:390,height:844});await p.locator('#menu-toggle').click();await shot('06-menu-mobile','Panneau latéral mobile');await p.locator('.menu-close').click();await p.setViewportSize({width:1180,height:850});
 await go('directory');await shot('07-dossiers-agents','Dossiers fictifs gérés par la maintenance');await go('documents');await shot('08-catalogue','Catalogue des modèles administratifs');
 await go('compose');await shot('09-choix-modele','Création guidée : choix du modèle');await p.locator('[data-compose-next]').click();await p.locator('#compose-agent').selectOption(await p.locator('#compose-agent option').evaluateAll(a=>a.find(o=>o.value).value));await shot('10-donnees-agent','Données du dossier et service d’affectation');await p.locator('[data-compose-next]').click();await p.locator('#compose-since').fill('2024-01-10');await p.locator('#compose-purpose').fill('compléter le dossier administratif de démonstration');await shot('11-details','Informations propres au document');await p.locator('[data-compose-next]').click();await p.locator('[data-compose-save]:not([hidden])').waitFor();await closeResult();await shot('12-verification','Vérification du document rempli');
 await p.locator('[data-compose-view]').click();await p.locator('.document-viewer [data-ready=true]').waitFor();await p.getByRole('button',{name:'Afficher la page entière',exact:true}).click();await shot('13-grand-format','Liseuse grand format : lecture de la page entière');await p.getByRole('button',{name:'Afficher à 100 %',exact:true}).click();await p.locator('.document-viewer-viewport').evaluate(e=>e.scrollTop=e.scrollHeight);await shot('14-pied-page','Liens institutionnels et QR du document',undefined,p.locator('.document-viewer-viewport'));await p.keyboard.press('Escape');await p.locator('.document-viewer').waitFor({state:'hidden'});
 await p.locator('[data-document-identity]').evaluate(e=>e.open=true);await shot('15-adn-public','Identifiant, révision et ADN du contenu',undefined,p.locator('[data-document-identity]'));
 // Follow one real record through independent document and treatment states.
 const card=p.locator('.workflow-card[data-request-id]').first();
 const unsent='Vérifier la date de prise de service.';
 const result='Date de prise de service vérifiée. Attestation remise à l’intéressé.';
 const followup='Classer une copie au dossier de l’agent.';
 async function checkRegister(){
   await card.waitFor();await closeResult();
   assert.equal(await p.locator('.routing-filters').evaluate(e=>getComputedStyle(e).display),'grid','Mise en page du registre absente');
 }
 async function register(){await go('requests');await checkRegister();}
 async function editTracking(state,destination,note,name,label){
   // Leave state filters before recording a transition out of the filtered state.
   await p.locator('#routing-state').selectOption('');
   const editor=card.locator('details.routing-editor');
   if(!await editor.evaluate(e=>e.open))await editor.locator('summary').click();
   await editor.locator('select[name=processing_state]').selectOption(state);
   await editor.locator('input[name=destination]').fill(destination);
   await editor.locator('textarea[name=annotation]').fill(note);
   if(name)await shot(name,label,undefined,editor);
   await editor.locator('button[type=submit]').click();
   await card.locator('.routing-overview .routing-note').filter({hasText:note}).first().waitFor();
   await closeResult();await settle();
 }
 async function showHistory(name,label){
   const history=card.locator('details.routing-history');
   if(!await history.evaluate(e=>e.open))await history.locator('summary').click();
   for(const note of [unsent,result,followup])await history.getByText(note,{exact:false}).first().waitFor();
   await shot(name,label,undefined,history);
 }

 await p.locator('[data-compose-save]').click();await checkRegister();
 await shot('16-soumission-ops','Brouillon enregistré par OPS dans le Registre du Dircab',undefined,card);
 const id=await card.getAttribute('data-request-id');

 await login('coord');await p.locator('.register-file').first().waitFor();await shot('17-tableau-coord','La coordinatrice retrouve un nouveau dossier à orienter',undefined,p.locator('[data-view=overview]'));
 await register();assert.equal(await card.getAttribute('data-request-id'),id);
 await p.locator('#routing-state').selectOption('unrouted');await card.waitFor();
 await shot('39-registre-coord','Lecture du brouillon OPS dans les dossiers à orienter',undefined,card);
 await card.getByText('Consulter l’aperçu',{exact:true}).click();await p.waitForFunction(()=>location.hash==='#compose');await p.locator('[data-compose-preview] .paper-holder').waitFor();await shot('41-lecture-coord','Aperçu de la version enregistrée par OPS');await register();
 await editTracking('in_progress','AP',unsent,'18-action-coord','Destination et consigne enregistrées par la coordinatrice');

 await login('ops');await register();
 await card.locator('.routing-overview .routing-note').filter({hasText:unsent}).first().waitFor();
 await shot('40-suivi-ops','OPS retrouve la destination et les instructions de la coordinatrice',undefined,card);
 await card.getByRole('button',{name:'Finaliser et préparer l’impression',exact:true}).click();
 await closeResult();await p.locator('[data-compose-print]:not(:disabled)').waitFor();
 await p.waitForFunction(()=>document.body.dataset.printAuthorized==='true');
 await shot('23-document-valide','Document finalisé directement par OPS et commande d’impression');
 await p.pdf({path:path.join(ROOT,'tmp/pdfs/approved-public.pdf'),format:'A4',printBackground:true});
 const finalHash=await p.evaluate(async id=>(await SIGDAWorkflow.get(id)).approvedContentHash,id);
 assert.ok(finalHash);

 await login('ap');await p.locator('.register-file').first().waitFor();await shot('19-tableau-ap','L’AP consulte les dossiers en cours',undefined,p.locator('[data-view=overview]'));
 await register();await p.locator('#routing-state').selectOption('in_progress');
 const destinations=p.locator('#routing-destination');
 const apOption=destinations.locator('option').filter({hasText:/^AP\b/i}).first();
 await apOption.waitFor({state:'attached'});await destinations.selectOption(await apOption.getAttribute('value'));await card.waitFor();
 await editTracking('processed','AP',result,'20-action-ap','L’AP indique la suite donnée à l’attestation');

 await login('dircab');await p.locator('.register-file').first().waitFor();await shot('21-tableau-dircab','Vue du Dircab après le traitement du dossier',undefined,p.locator('[data-view=overview]'));
 await register();await p.locator('#routing-state').selectOption('processed');await card.waitFor();
 await editTracking('processed','AP',followup);
 await showHistory('22-action-dircab','Historique des interventions de la coordinatrice, de l’AP et du Dircab');
 assert.equal(await p.evaluate(async id=>(await SIGDAWorkflow.get(id)).approvedContentHash,id),finalHash);
 await go('activity');await p.locator('[data-stat-flow] svg').waitFor();await shot('24-statistiques','Statistiques du service consultées par le Dircab');await p.setViewportSize({width:390,height:844});await shot('25-statistiques-mobile','Indicateurs et graphiques sur téléphone');await p.setViewportSize({width:1180,height:850});
 await login('ops');await register();
 await p.setViewportSize({width:390,height:844});await showHistory('42-historique-mobile','Historique du dossier lu par OPS sur téléphone');await p.setViewportSize({width:1180,height:850});
 await go('assistant');await p.locator('[name=question]').fill('Comment imprimer en A4 ?');await p.getByRole('button',{name:'Envoyer',exact:true}).click();await p.locator('[data-ai-status]').getByText('Guidage local',{exact:false}).waitFor();await shot('26-assistant','Guidage local et limites du mode GPT');
 await go('support');await p.locator('[data-support-form] textarea').fill('Demande fictive : corriger le service du dossier DEMO-001 après vérification.');await shot('27-assistance','Préparation d’une demande à transmettre');
 const outgoing=p.waitForEvent('download');await p.getByRole('button',{name:'Télécharger la demande à transmettre',exact:true}).click();await outgoing;await closeResult();
 await login('maintenance');await p.locator('[data-maint-count=open]').filter({hasText:'1'}).waitFor();await shot('32-maintenance-public','Supervision Maintenance de la démonstration');
 const publicTicket=p.locator('[data-maint-tickets] .support-ticket').first();await shot('33-demande-simulee','Prise en charge simulée d’une demande',undefined,publicTicket);await publicTicket.locator('select[name=state]').selectOption('processing');await publicTicket.locator('textarea[name=response]').fill('Demande fictive prise en charge. Les informations sont en cours de vérification.');await publicTicket.getByRole('button',{name:'Enregistrer le suivi',exact:true}).click();await p.locator('[data-maint-count=processing]').filter({hasText:'1'}).waitFor();await closeResult();await login('ops');await go('support');await p.getByText('Réponse de la maintenance (simulation) : Demande fictive prise en charge. Les informations sont en cours de vérification.',{exact:true}).waitFor();await shot('34-reponse-simulee','Réponse visible par le demandeur dans la simulation');

 await p.locator('#theme-toggle').click();await go('overview');await shot('28-mode-sombre','Thème sombre');await p.locator('#theme-toggle').click();
 await p.goto('http://127.0.0.1:8858/login.html');await closeResult();await p.getByRole('button',{name:'Installer SIGDA',exact:true}).click();await shot('29-installation','Consignes réelles d’installation PWA');
 await login('ops',true);await p.goto('http://127.0.0.1:8859/composer/');await p.locator('[data-compose-next]').click();await p.locator('#compose-agent').selectOption(await p.locator('#compose-agent option').evaluateAll(a=>a.find(o=>o.value).value));await p.locator('[data-compose-next]').click();await p.locator('#compose-since').fill('2024-01-10');await p.locator('#compose-purpose').fill('compléter le dossier fictif pour le guide');await p.locator('[data-compose-next]').click();await p.locator('[data-compose-save]:not([hidden])').waitFor();await closeResult();await p.locator('[data-compose-save]').click();await p.locator('button[value=finalize]').waitFor();const detail=p.url();
 await p.locator('button[value=finalize]').click();await p.waitForURL(detail);await closeResult();
 await p.getByRole('link',{name:'Vérifier dans le registre',exact:true}).click();await p.getByRole('heading',{name:'Vérifier l’ADN du document',exact:true}).waitFor();await shot('30-registre-prive','Comparaison effective au registre et au PDF archivé','Serveur Django isolé - données fictives');
 await login('ops',true);await p.goto('http://127.0.0.1:8859/assistance/');await p.locator('[name=details]').fill('Demande du Cabinet fictif : actualiser le dossier DEMO-001 après contrôle.');await p.getByRole('button',{name:'Enregistrer la demande',exact:true}).click();await closeResult();
 await login('guide-maintenance',true);await p.goto('http://127.0.0.1:8859/maintenance/');await shot('31-maintenance','Tableau de bord de supervision Maintenance','Serveur Django isolé - données fictives');await shot('35-file-serveur','Prise en charge d’une demande reçue dans la file du Cabinet','Serveur Django isolé - données fictives',p.locator('#tickets .support-ticket').first());await shot('37-outils-techniques','Import des agents et période annuelle','Serveur Django isolé - données fictives',p.locator('#technical-tools'));
 const nativeTicket=p.locator('#tickets .support-ticket').first();await nativeTicket.locator('select[name=state]').selectOption('processing');await nativeTicket.locator('textarea[name=response]').fill('Prise en charge fictive par la maintenance. Vérification du dossier en cours.');const updated=p.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/maintenance/');await nativeTicket.getByRole('button',{name:'Enregistrer le suivi',exact:true}).click();assert.equal((await updated).status(),302);await closeResult();await shot('38-journal-maintenance','Historique des interventions techniques','Serveur Django isolé - données fictives',p.locator('#maintenance-journal'));
 await login('ops',true);await p.goto('http://127.0.0.1:8859/assistance/');await p.getByText('Prise en charge fictive par la maintenance. Vérification du dossier en cours.',{exact:false}).waitFor();await shot('36-reponse-serveur','Réponse de maintenance reçue dans l’espace du demandeur','Serveur Django isolé - données fictives');
 }
 // Exercise the correction flow on another specimen, preserving the first case.
 await login('ops');await go('compose');
 const nextStep=p.locator('[data-compose-next]');
 const agent=p.locator('#compose-agent');
 const saveDraft=p.locator('[data-compose-save]');
 const cards=p.locator('.workflow-card[data-request-id]');
 const at=id=>p.locator('.workflow-card[data-request-id="'+id+'"]');
 await nextStep.click();
 await agent.locator('option:not([value=""])').first().waitFor({state:'attached'});
 await agent.selectOption(await agent.locator('option').evaluateAll(items=>items.find(o=>o.value).value));
 await nextStep.click();
 async function saveSince(date){
   await p.locator('#compose-since').fill(date);
   await p.locator('#compose-purpose').fill('actualiser le dossier de carrière');
   await nextStep.click();await saveDraft.waitFor();await closeResult();
   const reason=p.locator('[data-revision-reason]');
   if(await reason.isVisible())await reason.fill(date.endsWith('12')?'Date corrigée sur présentation du justificatif.':'Date actualisée conformément à la nouvelle décision.');
   await saveDraft.click();await cards.first().waitFor();await closeResult();await settle();
 }
 async function requestChange(role,reason,takePicture=false){
   await login(role);await go('requests');await original.waitFor();
   assert.equal(await original.getByRole('button',{name:'Corriger ou compléter',exact:true}).count(),0);
   const editor=original.locator('.correction-editor');
   await editor.locator('summary').click();
   await editor.locator('textarea[name=correction_reason]').fill(reason);
   if(takePicture)await shot('44-demande-correction','La coordinatrice explique la correction à OPS',undefined,editor);
   await editor.locator('button[type=submit]').click();
   await original.locator('.correction-pending').first().waitFor();await closeResult();
 }
 await saveSince('2024-01-10');
 const sourceId=await cards.first().getAttribute('data-request-id');
 const original=at(sourceId);
 await requestChange('coord','La prise de service remonte au 12 janvier 2024. Vérifier le justificatif et corriger la date.',true);
 await login('ops');await go('requests');
 await p.locator('#routing-corrections').check();
 await original.locator('.correction-pending').first().waitFor();
 await shot('45-ops-correction','OPS retrouve la demande de correction sur le brouillon',undefined,original);
 await p.locator('#routing-corrections').waitFor();
 async function editDocument(label){
   await original.getByRole('button',{name:label,exact:true}).click();
   await p.waitForFunction(()=>location.hash==='#compose'||!!document.querySelector('[data-compose-errors]:not([hidden])')?.textContent,null,{timeout:30000}).catch(()=>{});
   const state=await p.evaluate(()=>{
     const next=document.querySelector('[data-compose-next]');
     return {route:location.hash,hidden:next.closest('[hidden]')?.className,visibility:getComputedStyle(next).visibility,
       err:document.querySelector('.composer-errors')?.textContent||document.querySelector('.fx-result')?.textContent};
   });
   console.log('Éditeur',label,state);
   assert.equal(state.route,'#compose');
   await p.locator('.composer-correction:visible').waitFor({timeout:35000});
   await nextStep.click();await nextStep.click();
 }
 await editDocument('Corriger ou compléter');await saveSince('2024-01-12');
 await p.waitForFunction(async id=>(await SIGDAWorkflow.get(id)).revision===2,sourceId);
 assert.equal(await original.locator('.correction-pending:visible').count(),0);
 await original.getByRole('button',{name:'Finaliser et préparer l’impression',exact:true}).click();
 await p.waitForFunction(()=>document.body.dataset.printAuthorized==='true');await closeResult();
 const issuedHash=await p.evaluate(async id=>(await SIGDAWorkflow.get(id)).approvedContentHash,sourceId);
 assert.ok(issuedHash);
 await login('ap');await go('requests');
 const archive=original.locator('.revision-archive');
 await archive.locator('summary').first().click();
 await archive.locator('.revision-integrity[data-valid=true]').first().waitFor();
 await archive.locator('select').selectOption('1');
 await archive.locator('.revision-integrity[data-valid=true]').first().waitFor();
 await archive.locator('select').selectOption('2');
 await archive.locator('.revision-diff').first().waitFor();
 await archive.locator('.revision-field').filter({hasText:'10/01/2024'}).filter({hasText:'12/01/2024'}).first().waitFor();
 await archive.locator('.revision-integrity[data-valid=true]').first().waitFor();
 await shot('46-archives','L’AP compare les révisions enregistrées par OPS',undefined,archive);
 await requestChange('dircab','La décision jointe fixe finalement la prise de service au 15 janvier 2024. Préparer un rectificatif.');
 await login('ops');await go('requests');
 await editDocument('Créer un rectificatif');await saveSince('2024-01-15');
 const linked=cards.filter({has:p.locator('.rectification-links button')}).first();
 await linked.waitFor();
 await shot('47-rectificatif','Le rectificatif renvoie à la référence d’origine',undefined,linked);
 const rectificationId=await linked.getAttribute('data-request-id');
 assert.notEqual(rectificationId,sourceId);
 await linked.locator('.rectification-links button').first().click();
 await original.locator('.rectification-links button').first().click();
 await at(rectificationId).waitFor();
 assert.equal(await p.evaluate(async id=>(await SIGDAWorkflow.get(id)).approvedContentHash,sourceId),issuedHash);
 assert.deepEqual(errors,[]);
 const metaFile=path.join(ROOT,'docs/manual/captures.json');
 const old=updatesOnly?JSON.parse(fs.readFileSync(metaFile,'utf-8')).captures:[];
 const registry=new Map(old.map(item=>[item.file,item]));
 for(const item of entries){
   fs.writeFileSync(path.join(OUT,item.file),pending.get(item.file));
   registry.set(item.file,item);
 }
 const captures=Array.from(registry.values()).sort((a,b)=>a.file.localeCompare(b.file));
 fs.writeFileSync(metaFile,JSON.stringify({edition:'2026-12-18',environment:'Services locaux isolés, données fictives, Chrome sans profil personnel',captures},null,2)+'\n');
 console.log('Captures prêtes : '+captures.length);
 }finally{preview.close();await browser?.close();for(const server of servers){server.stdin.end();server.kill();}}})().catch(e=>{console.error(e);process.exitCode=1;});
