// Synchro à DEUX appareils avec la vraie appli : ordinateur (Chrome) + iPhone (WebKit, taille iPhone 13).
// 1) lancer le serveur d'essai (tests/essai/serveur-essai.mjs 8766) ; 2) MODULES=<dossier avec playwright-core> node tests/sync/deux-appareils.mjs [captures/]
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium, webkit, devices } = createRequire(process.env.MODULES + '/package.json')('playwright-core');
const URL0 = 'http://127.0.0.1:8766', captures = process.argv[2];
const pilote = async p => (await fetch(URL0 + '/essai/' + p)).json().catch(() => null);
const bc = await chromium.launch({ channel: 'chrome' }), bw = await webkit.launch();
const co = await bc.newContext({ viewport: { width: 1280, height: 800 } }), ci = await bw.newContext({ ...devices['iPhone 13'] });
const erreurs = [];
const ouvrir = async (c, page = '/') => { const p = await c.newPage(); p.on('pageerror', e => erreurs.push(e.message)); p.on('dialog', d => d.accept()); await p.goto(URL0 + page); await p.waitForFunction(() => cloud.on); return p; };
const attendre = ms => new Promise(r => setTimeout(r, ms));
const etat = p => p.evaluate(() => ({ shop: S.shop.map(x => x.txt), todos: S.todos.map(x => x.txt), h: hashState(S), att: isPending(), txt: document.getElementById('syncTxt').textContent }));
let O, I;
const accord = async (quoi) => { for (let i = 0; i < 60; i++) { const [a, b, s] = [await etat(O), await etat(I), await pilote('journal')]; const hs = await O.evaluate(d => hashState(d), s.serveur);
  if (a.h === b.h && a.h === hs && !a.att && !b.att) { console.log('ok  ' + quoi); return a; } await attendre(300); }
  console.log(await etat(O), await etat(I)); throw new Error('pas de convergence : ' + quoi); };
const onglet = (p, t) => p.evaluate(t => openTab(t), t);
const ajouter = async (p, t, txt) => { await onglet(p, t); await p.evaluate(() => document.getElementById('fab') ? document.getElementById('fab').click() : openSheet()); await p.fill('#inp', txt); await p.locator('#addBtn').click(); };
const n = (l, t) => l.filter(x => x === t).length;

await pilote('decor');
// 0. transition : l'ancienne version (en ligne) laisse un « Conflit à régler » ; la nouvelle le règle seule au rechargement
O = await ouvrir(co, '/ancienne.html'); I = await ouvrir(ci, '/ancienne.html'); await attendre(1500);
const avant = await O.evaluate(() => typeof enterConflict === 'function');   // faux une fois la fusion publiée (origin/main)
await ci.setOffline(true); await ajouter(I, 'shop', 'Ancien iPhone'); await ajouter(O, 'shop', 'Ancien ordi'); await attendre(1200);
await ci.setOffline(false); if (avant) await I.waitForFunction(() => /Conflit/.test(document.getElementById('syncTxt').textContent), null, { timeout: 15000 });
if (avant) console.log('ok  panne reproduite avec la version en ligne : « Conflit à régler »');
if (captures) await I.screenshot({ path: captures + '/avant-iphone.png' });
await I.goto(URL0 + '/'); await O.goto(URL0 + '/');
let e = await accord('conflit en cours réglé tout seul par la nouvelle version'); assert.ok(n(e.shop, 'Ancien iPhone') === 1 && n(e.shop, 'Ancien ordi') === 1);
// 1. dans les deux sens, en ligne
await ajouter(O, 'shop', 'Depuis ordi'); let t0 = Date.now(); await I.waitForFunction(() => S.shop.some(x => x.txt === 'Depuis ordi')); console.log('    ordinateur → iPhone en ' + (Date.now() - t0) + ' ms');
await ajouter(I, 'todo', 'Depuis iPhone'); t0 = Date.now(); await O.waitForFunction(() => S.todos.some(x => x.txt === 'Depuis iPhone')); console.log('    iPhone → ordinateur en ' + (Date.now() - t0) + ' ms');
await accord('modifications en ligne dans les deux sens');
// 2. les deux hors connexion : ajouts, même article, suppression, coche, puis retour du réseau
await co.setOffline(true); await ci.setOffline(true);
await ajouter(O, 'shop', 'Ordi HL'); await ajouter(I, 'shop', 'iPhone HL'); await ajouter(O, 'shop', 'Beurre'); await ajouter(I, 'shop', 'beurre');
await O.evaluate(() => delItem('shop', S.shop.find(x => x.txt === 'Ancien ordi').id));
await I.locator('.row', { hasText: 'Depuis ordi' }).locator('[data-check]').click();
assert.ok((await etat(I)).att); await attendre(700);
await I.close(); await ci.setOffline(false); I = await ouvrir(ci); await co.setOffline(false);   // iPhone fermé puis rouvert entre-temps
e = await accord('hors connexion des deux côtés, appli fermée puis rouverte');
assert.equal(n(e.shop, 'Ordi HL') + n(e.shop, 'iPhone HL'), 2); assert.equal(e.shop.filter(x => /^beurre$/i.test(x)).length, 1); assert.equal(n(e.shop, 'Ancien ordi'), 0);
assert.ok(await O.evaluate(() => S.shop.find(x => x.txt === 'Depuis ordi').done));
// 3. réponse du serveur perdue après l'écriture
await pilote('perdre?n=1'); await ajouter(I, 'shop', 'Réponse perdue'); await ajouter(O, 'shop', 'Pendant ce temps'); await attendre(4000);
e = await accord('réponse perdue + écriture simultanée'); assert.equal(n(e.shop, 'Réponse perdue'), 1); assert.equal(n(e.shop, 'Pendant ce temps'), 1);
// 4. fiche ouverte sur l'iPhone pendant que l'ordinateur modifie le même élément
await onglet(I, 'shop'); await I.evaluate(() => openItem(S.shop.find(x => x.txt === 'Ordi HL'), 'shop'));
await O.evaluate(() => { S.shop.find(x => x.txt === 'Ordi HL').done = true; render(); }); await attendre(6500);
assert.equal(await I.inputValue('#inp'), 'Ordi HL'); await I.fill('#inp', 'Ordi HL corrigé'); await I.locator('#addBtn').click();
e = await accord('même élément modifié pendant une fiche ouverte'); assert.ok(await O.evaluate(() => { const x = S.shop.find(x => x.txt === 'Ordi HL corrigé'); return x && x.done; }));
// 5. réglages ouverts sur l'ordinateur pendant une synchro : la saisie va au bon magasin
await O.evaluate(() => { openSettings(); setSeg = 'stores'; syncSeg(); renderSettingsList(); }); await O.locator('#setList [data-name]').first().focus();
await ajouter(I, 'shop', 'Pendant réglages'); await O.waitForFunction(() => S.shop.some(x => x.txt === 'Pendant réglages'));
await O.locator('#setList [data-name]').first().fill('Mon Leclerc'); await O.evaluate(() => closeSettings());
await accord('réglages ouverts pendant une synchro'); assert.equal(await I.evaluate(() => S.stores[0].n), 'Mon Leclerc');
// 6. ménage : texte en cours de frappe conservé pendant une synchro
await onglet(O, 'menage'); await O.evaluate(() => mnNouvelle()); await O.fill('#mnAdd', 'Tâche en cours de fr'); await ajouter(I, 'shop', 'Pendant ménage'); await O.waitForFunction(() => S.shop.some(x => x.txt === 'Pendant ménage')); await attendre(4000);
assert.equal(await O.inputValue('#mnAdd'), 'Tâche en cours de fr'); await O.keyboard.press('End'); await O.keyboard.type('appe'); await O.keyboard.press('Enter');
await accord('saisie en cours conservée (ménage)'); assert.equal(await I.evaluate(() => S.menage[0].taches[0].fr), 'Tâche en cours de frappe');
// 7. simplement naviguer n'envoie plus rien
const r0 = (await pilote('journal')).rev; for (const t of ['todo', 'shop', 'film', 'menage', 'todo']) { await onglet(I, t); await I.evaluate(() => render()); } await I.reload(); await I.waitForFunction(() => cloud.on); await attendre(1500);
assert.equal((await pilote('journal')).rev, r0); console.log('ok  naviguer ou rouvrir l\'appli n\'envoie plus rien');
// 8. rafale simultanée
await Promise.all([O, I].map((p, k) => p.evaluate(async k => { for (let i = 0; i < 12; i++) { S.todos.unshift({ id: id(), txt: 'R' + k + '-' + i, emo: '⭐', cat: S.todoCats[0].id, prio: 3, rec: false, done: false, due: null, repeat: 'none', notified: false, subs: [] }); render(); await new Promise(r => setTimeout(r, 350)); } }, k)));
e = await accord('24 ajouts simultanés'); assert.equal(e.todos.filter(x => /^R\d-/.test(x)).length, 24); assert.equal(new Set(e.todos.filter(x => /^R\d-/.test(x))).size, 24);
// 9. déconnexion d'un appareil sans réseau puis même liste ; films et prêts intacts
const s = await pilote('journal'); console.log('    films ' + s.serveur.films.length + ', prêts ' + (s.serveur.debts || []).length + ', refus serveur (fusions) ' + s.ecritures.filter(x => x.refus).length);
await onglet(I, 'shop'); await onglet(O, 'shop'); await attendre(500);
assert.equal((await etat(I)).txt, 'Synchronisé'); if (captures) { await I.screenshot({ path: captures + '/apres-iphone.png' }); await O.screenshot({ path: captures + '/apres-ordi.png' }); }
assert.deepEqual(erreurs, []); console.log('TOUT EST BON'); await bc.close(); await bw.close();
