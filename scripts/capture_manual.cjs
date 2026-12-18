/* Capture actual fictitious screens; no personal browser profile or real service. */
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const {chromium}=require(process.env.SIGDA_PLAYWRIGHT_PATH||'C:/Users/user/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const ROOT=path.resolve(__dirname,'..'),OUT=path.join(ROOT,'docs/manual/screenshots'),entries=[];
const interpreter=process.env.SIGDA_PYTHON||path.join(ROOT,'.venv/Scripts/python.exe');
fs.mkdirSync(path.join(ROOT,'tmp/pdfs'),{recursive:true});
const password=crypto.randomBytes(24).toString('base64url'),env={...process.env,SIGDA_CAPTURE_ID:crypto.randomUUID(),SIGDA_MAINTENANCE_PASSWORD:password};
const servers=['public','private'].map(mode=>{const child=spawn(interpreter,[path.join(ROOT,'scripts/manual_fixture.py'),mode],{cwd:ROOT,env,windowsHide:true,stdio:['pipe','ignore','pipe']});let log='';child.stderr.on('data',data=>log=(log+data).slice(-3000));child.on('exit',code=>{if(code)console.error(mode+' fixture: '+log);});return child;});
fs.mkdirSync(OUT,{recursive:true});
async function ready(url){for(let i=0;i<700;i++){try{if((await fetch(url)).ok)return;}catch{}await new Promise(r=>setTimeout(r,300));}throw Error('Service fictif indisponible: '+url);}
(async()=>{let browser;try{
 await Promise.all([ready('http://127.0.0.1:8858/login.html'),ready('http://127.0.0.1:8859/connexion/')]);
 browser=await chromium.launch({args:['--disable-background-networking','--renderer-process-limit=2'],timeout:150000,executablePath:process.env.SIGDA_CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
 const p=await browser.newPage({viewport:{width:1180,height:850},deviceScaleFactor:3840/1180,locale:'fr-FR',timezoneId:'Africa/Kinshasa',serviceWorkers:'block'});p.setDefaultTimeout(90000);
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
   fs.writeFileSync(path.join(OUT,filename),bytes);
   entries.push({file:filename,label,surface,url:p.url(),viewport,pixels:dimensions,deviceScaleFactor,clipScale:clip.scale,sha256:crypto.createHash('sha256').update(bytes).digest('hex')});
   if(locator)await p.evaluate(()=>{for(const item of document.querySelectorAll('[data-capture-visibility]')){item.style.visibility=item.dataset.captureVisibility;delete item.dataset.captureVisibility;}});
   await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:3840/1180,mobile:false});
   console.log('capture '+name+' '+dimensions.width+'x'+dimensions.height);
 }
 async function login(role,privateMode=false){await p.goto(privateMode?'http://127.0.0.1:8859/connexion/':'http://127.0.0.1:8858/login.html');await closeResult();await p.getByLabel('Identifiant',{exact:true}).fill(role);await p.getByLabel('Mot de passe',{exact:true}).fill(role==='guide-maintenance'?password:'SIGDA-demo-2026!');await p.getByRole('button',{name:'Se connecter',exact:true}).click();await p.getByRole('heading',{name:/Tableau de bord|Administration technique/}).waitFor();await closeResult();await settle();}
 async function go(view){await p.evaluate(view=>location.hash=view,view);await settle();}
 await p.goto('http://127.0.0.1:8858/login.html');await p.setViewportSize({width:1180,height:1140});await shot('01-connexion','Connexion et téléchargement du guide');
 await p.setViewportSize({width:1180,height:850});
 await p.locator('[data-guide-open]').first().click();
 await p.locator('[data-reader-sections]').selectOption('2');
 const contents=p.locator('[data-reader-image][src*="guide-002.jpg"]');
 await contents.waitFor();await contents.evaluate(img=>img.decode());
 await shot('43-manuel','Manuel intégré, recherche et téléchargement');
 await p.locator('[data-reader-close]').click();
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
 assert.deepEqual(errors,[]);for(const entry of entries)entry.sha256=crypto.createHash('sha256').update(fs.readFileSync(path.join(OUT,entry.file))).digest('hex');fs.writeFileSync(path.join(ROOT,'docs/manual/captures.json'),JSON.stringify({edition:'2026-12-18',environment:'Services locaux isolés, données fictives, Chrome sans profil personnel',captures:entries},null,2)+'\n');console.log('Captures prêtes : '+entries.length);
 }finally{await browser?.close();for(const server of servers){server.stdin.end();server.kill();}}})().catch(e=>{console.error(e);process.exitCode=1;});
