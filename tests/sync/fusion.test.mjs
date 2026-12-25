// Fusion automatique de la synchro : le VRAI code d'index.html (bloc « FUSION AUTOMATIQUE »), sans navigateur.
// Lancer : node --test tests/sync/fusion.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const bloc = html.slice(html.indexOf('/* ============ FUSION AUTOMATIQUE'), html.indexOf('/* ============ FIN FUSION'));
const canonSrc = html.slice(html.indexOf('function canon(v){'), html.indexOf('function hashState('));
const { fusionner, adopter, canon } = new Function(canonSrc + 'function clone(x){ return JSON.parse(JSON.stringify(x)); }' + bloc + 'return { fusionner, adopter, canon };')();
const cl = x => JSON.parse(JSON.stringify(x));
const art = (id, txt, plus = {}) => ({ id, txt, emo: '🛒', cat: 'fr', store: 'm1', qty: 1, done: false, ...plus });
const tache = (id, txt, plus = {}) => ({ id, txt, emo: '⭐', cat: 'maison', prio: 3, rec: false, done: false, due: null, repeat: 'none', notified: false, subs: [], ...plus });
const etat = () => ({ stores: [{ id: 'm1', e: '🏬', n: 'Leclerc' }, { id: 'm2', e: '🏬', n: 'Action' }], shopCats: [{ id: 'fr', e: '🥛', n: 'Frais' }, { id: 'au', e: '🛒', n: 'Autre' }],
  todoCats: [{ id: 'maison', e: '🏠', n: 'Maison' }], rooms: [{ id: 'r1', e: '📦', n: 'Salon' }], shop: [art('a', 'Lait'), art('b', 'Pain'), art('c', 'Œufs')],
  todos: [tache('t1', 'Poubelles'), tache('t2', 'Devis')], films: [], debts: [{ id: 'd1', who: 'X', amount: 5 }], cartons: [], menage: [], history: {}, catLearn: {}, moveOn: false });
const txts = l => l.map(x => x.txt);
const cas = (fl, fr, base = etat()) => { const l = cl(base), r = cl(base); fl(l); fr(r); return { ...fusionner(base, l, r), l, r }; };

test('ajouts des deux côtés : tout est gardé', () => {
  const { etat: e, notes } = cas(l => l.shop.unshift(art('x', 'Beurre')), r => r.shop.unshift(art('y', 'Café')));
  assert.deepEqual(txts(e.shop).sort(), ['Beurre', 'Café', 'Lait', 'Pain', 'Œufs']); assert.equal(notes.length, 0);
});
test('même article ajouté des deux côtés : une seule ligne, plus grande quantité', () => {
  const { etat: e } = cas(l => l.shop.unshift(art('x', 'Beurre', { qty: 3 })), r => r.shop.unshift(art('y', ' beurre')));
  const b = e.shop.filter(x => /beurre/i.test(x.txt)); assert.equal(b.length, 1); assert.equal(b[0].id, 'y'); assert.equal(b[0].qty, 3);
});
test('même texte dans deux magasins différents : deux lignes', () => {
  const { etat: e } = cas(l => l.shop.unshift(art('x', 'Beurre')), r => r.shop.unshift(art('y', 'Beurre', { store: 'm2' })));
  assert.equal(e.shop.length, 5);
});
test('champs différents du même élément : les deux changements', () => {
  const { etat: e, notes } = cas(l => { l.shop[0].qty = 4; }, r => { r.shop[0].done = true; });
  assert.equal(e.shop[0].qty, 4); assert.equal(e.shop[0].done, true); assert.equal(notes.length, 0);
});
test('même champ : valeur d\'ici, l\'autre notée', () => {
  const { etat: e, notes } = cas(l => { l.shop[0].txt = 'Lait bio'; }, r => { r.shop[0].txt = 'Lait 2 %'; });
  assert.equal(e.shop[0].txt, 'Lait bio'); assert.match(notes.join(), /Lait 2 %/);
});
test('suppressions : respectées des deux côtés, sans réapparition', () => {
  const { etat: e } = cas(l => l.shop.splice(0, 1), r => r.shop.splice(1, 1)); assert.deepEqual(txts(e.shop), ['Œufs']);
});
test('supprimé d\'un côté, contenu modifié de l\'autre : gardé ; seulement coché : supprimé', () => {
  assert.equal(cas(l => l.todos.shift(), r => { r.todos[0].txt = 'Poubelles jaunes'; }).etat.todos.length, 2);
  assert.equal(cas(l => { l.todos[0].subs.push({ id: 's', txt: 'x', done: false }); }, r => r.todos.shift()).etat.todos.length, 2);
  assert.equal(cas(l => l.shop.shift(), r => { r.shop[0].done = true; }).etat.shop.length, 2);
});
test('envoi reçu mais réponse perdue, puis suppression ici et écriture de l\'autre : ne réapparaît pas', () => {
  const b = etat(), envoi = cl(b); envoi.shop.unshift(art('x', 'Beurre'));
  const r = cl(envoi); r.shop.unshift(art('y', 'Café'));
  assert.deepEqual(txts(fusionner(b, cl(b), r, envoi).etat.shop), ['Café', 'Lait', 'Pain', 'Œufs']);
});
test('ordre : réordonné ici, ajout là-bas', () => {
  const { etat: e } = cas(l => l.shop.reverse(), r => r.shop.unshift(art('y', 'Café')));
  assert.deepEqual(txts(e.shop), ['Café', 'Œufs', 'Pain', 'Lait']);
});
test('sans base (1re synchro après la mise à jour) : réunion, sans doublon', () => {
  const l = etat(), r = etat(); l.shop.unshift(art('x', 'Beurre')); r.shop.unshift(art('y', 'Café')); r.shop = r.shop.filter(x => x.id !== 'b');
  assert.deepEqual(txts(fusionner(null, l, r).etat.shop).sort(), ['Beurre', 'Café', 'Lait', 'Pain', 'Œufs']);
});
test('même magasin créé des deux côtés : un seul, ses articles suivent', () => {
  const { etat: e } = cas(l => { l.stores.push({ id: 'mL', e: '🛒', n: 'Lidl' }); l.shop.unshift(art('x', 'Thé', { store: 'mL' })); },
    r => { r.stores.push({ id: 'mR', e: '🛒', n: 'lidl' }); r.shop.unshift(art('y', 'Riz', { store: 'mR' })); });
  assert.equal(e.stores.length, 3); assert.ok(e.shop.filter(x => ['x', 'y'].includes(x.id)).every(x => x.store === 'mR'));
});
test('listes imbriquées (sous-tâches, ménage, cartons) et historique d\'achats', () => {
  const b = etat(); b.menage = [{ id: 'l', date: '2026-12-26', taches: [{ id: '1', fr: 'Sols', en: '', enDe: '' }], maj: 1, envoye: null }];
  b.cartons = [{ id: 'k', num: 1, room: 'r1', items: [] }]; b.history = { lait: { txt: 'Lait', count: 2 } };
  const { etat: e } = cas(l => { l.menage[0].taches.push({ id: '2', fr: 'Vitres', en: '', enDe: '' }); l.menage[0].maj = 5; l.cartons[0].items.push({ id: 'i', txt: 'Livres' }); l.history.lait.count = 3; l.todos[0].subs.push({ id: 's1', txt: 'A', done: false }); },
    r => { r.menage[0].taches.push({ id: '3', fr: 'Four', en: '', enDe: '' }); r.menage[0].maj = 9; r.cartons[0].items.push({ id: 'j', txt: 'Lampes' }); r.history.lait.count = 4; r.todos[0].subs.push({ id: 's2', txt: 'B', done: false }); }, b);
  assert.equal(e.menage[0].taches.length, 3); assert.equal(e.menage[0].maj, 9); assert.equal(e.cartons[0].items.length, 2); assert.equal(e.history.lait.count, 5); assert.equal(e.todos[0].subs.length, 2);
});
test('rappels : date changée là-bas, déjà notifié ici → le nouveau rappel sonnera', () => {
  const b = etat(); b.todos[0].due = 100;
  const { etat: e } = cas(l => { l.todos[0].notified = true; }, r => { r.todos[0].due = 9000; }, b);
  assert.equal(e.todos[0].due, 9000); assert.equal(e.todos[0].notified, false);
});
test('prêts : toujours ceux du serveur', () => { assert.deepEqual(cas(l => { l.debts = []; }, r => r.shop.pop()).etat.debts, etat().debts); });
test('adopter : résultat exact, mêmes objets', () => {
  const { etat: e, l } = cas(l => l.shop.shift(), r => { r.shop[1].txt = 'Baguette'; }); const pain = l.shop[0];
  adopter(l, cl(e)); assert.equal(canon(l), canon(e)); assert.equal(l.shop[0], pain); assert.equal(pain.txt, 'Baguette');
});
test('1 500 histoires aléatoires à 3 appareils : convergence, aucune perte, aucun doublon', () => {
  let g = 7; const h = n => (g = (g * 1103515245 + 12345) % 2147483648) % n;
  for (let tour = 0; tour < 1500; tour++) {
    let srv = etat(), rev = 1, n = 0; const ajoutes = new Set(), touches = new Set(), supprimes = new Set();
    const ap = [0, 1, 2].map(() => ({ s: cl(srv), base: cl(srv), rev }));
    const sync = a => { if (canon(a.s) === canon(a.base) && a.rev === rev) return; if (a.rev !== rev) { a.s = fusionner(a.base, a.s, srv).etat; a.base = cl(srv); a.rev = rev; } if (canon(a.s) !== canon(srv)) { srv = cl(a.s); a.rev = ++rev; a.base = cl(srv); } };
    for (let i = 0; i < 25; i++) {
      const a = ap[h(3)], liste = a.s.shop, x = liste[h(liste.length || 1)];
      switch (h(6)) {
        case 0: case 1: { const id = 'n' + (++n); liste.unshift(art(id, 'Produit ' + id)); ajoutes.add(id); break; }
        case 2: if (x) { liste.splice(liste.indexOf(x), 1); supprimes.add(x.id); } break;
        case 3: if (x) { x.txt += '*'; touches.add(x.id); } break;
        case 4: if (x) { liste.splice(liste.indexOf(x), 1); liste.splice(h(liste.length + 1), 0, x); } break;
        case 5: sync(a);
      }
    }
    for (let k = 0; k < 3; k++) ap.forEach(sync);
    const ids = srv.shop.map(x => x.id);
    ap.forEach(a => assert.equal(canon(a.s), canon(srv), 'convergence tour ' + tour));
    assert.equal(new Set(ids).size, ids.length);
    ['a', 'b', 'c', ...ajoutes].forEach(id => { if (!supprimes.has(id)) assert.ok(ids.includes(id), 'perdu ' + id + ' tour ' + tour); else if (!touches.has(id)) assert.ok(!ids.includes(id), 'revenu ' + id); });
  }
});
