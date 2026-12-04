// Edge function zeste-menage-traduction, branchée sur un FAUX Mistral et une fausse authentification.
// Aucune requête réseau réelle. Lancer : node --experimental-strip-types --test tests/menage/edge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { traiter, validerTaches, lireReponse, MAX_TACHES, MODELE } from '../../supabase/functions/zeste-menage-traduction/index.ts';

const ENV = { SUPABASE_URL: 'http://kong', ANON_KEY: 'cle-anon', MISTRAL_API_KEY: 'cle-mistral' };
const OK = (corps) => new Response(JSON.stringify(corps), { status: 200 });

// faux réseau : /auth/v1/user accepte « jeton-ok » ; Mistral répond avec `repondre(messages)`
function reseau(repondre){
  const appels = [];
  const f = async (url, init = {}) => {
    const u = new URL(url), h = init.headers || {};
    if (u.pathname === '/auth/v1/user') return new Response('{}', { status: h.Authorization === 'Bearer jeton-ok' ? 200 : 401 });
    if (u.hostname === 'api.mistral.ai') {
      assert.equal(h.Authorization, 'Bearer cle-mistral');
      const corps = JSON.parse(init.body); appels.push(corps);
      return repondre(corps);
    }
    throw new Error('requête inattendue ' + url);
  };
  return { f, appels };
}
// faux Mistral « parfait » : traduit à partir d'un petit dictionnaire, dans le désordre (l'ordre est rétabli par n)
const DICO = { 'Passer l\'aspirateur dans le salon': 'Vacuum the living room', 'Laver les sols': 'Mop the floors', 'Changer les draps': 'Change the bed sheets' };
const mistralOk = (corps) => {
  const { taches } = JSON.parse(corps.messages[1].content);
  const items = taches.map(t => ({ n: t.n, en: DICO[t.fr] || ('EN ' + t.fr) })).reverse();
  return OK({ choices: [{ message: { content: JSON.stringify({ items }) } }] });
};
const req = (corps, jeton = 'jeton-ok', methode = 'POST') => new Request('http://local/functions/v1/zeste-menage-traduction', {
  method: methode, headers: { Authorization: 'Bearer ' + jeton, 'Content-Type': 'application/json' },
  body: methode === 'POST' ? JSON.stringify(corps) : undefined });
const TACHES = [{ id: 'a1', fr: 'Passer l\'aspirateur dans le salon' }, { id: 'b2', fr: '  Laver   les sols ' }, { id: 'c3', fr: 'Changer les draps' }];

test('traduit toutes les tâches, dans l\'ordre envoyé, avec les identifiants de l\'appli', async () => {
  const { f, appels } = reseau(mistralOk);
  const r = await traiter(req({ taches: TACHES }), ENV, f);
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).items, [
    { id: 'a1', en: 'Vacuum the living room' }, { id: 'b2', en: 'Mop the floors' }, { id: 'c3', en: 'Change the bed sheets' }]);
  assert.equal(appels.length, 1);
  assert.equal(appels[0].model, MODELE);
  assert.deepEqual(appels[0].response_format, { type: 'json_object' });
  // le modèle ne voit que des numéros et le texte (espaces nettoyés), jamais les identifiants internes
  assert.deepEqual(JSON.parse(appels[0].messages[1].content).taches,
    [{ n: 1, fr: 'Passer l\'aspirateur dans le salon' }, { n: 2, fr: 'Laver les sols' }, { n: 3, fr: 'Changer les draps' }]);
});

test('réservée aux comptes connectés : sans jeton ou avec la clé anon → 401, Mistral jamais appelé', async () => {
  const { f, appels } = reseau(mistralOk);
  assert.equal((await traiter(req({ taches: TACHES }, ''), ENV, f)).status, 401);
  assert.equal((await traiter(req({ taches: TACHES }, 'cle-anon'), ENV, f)).status, 401);
  assert.equal((await traiter(req({ taches: TACHES }, 'jeton-faux'), ENV, f)).status, 401);
  assert.equal(appels.length, 0);
});

test('liste invalide refusée avant tout appel à Mistral', async () => {
  const { f, appels } = reseau(mistralOk);
  for (const corps of [{}, { taches: [] }, { taches: 'x' }, { taches: [{ id: 'a', fr: '   ' }] },
    { taches: [{ id: '', fr: 'Laver' }] }, { taches: [{ id: 'a', fr: 'x' }, { id: 'a', fr: 'y' }] },
    { taches: [{ id: 'a', fr: 'x'.repeat(301) }] },
    { taches: Array.from({ length: MAX_TACHES + 1 }, (_, i) => ({ id: 't' + i, fr: 'Tâche ' + i })) }]) {
    const r = await traiter(req(corps), ENV, f);
    assert.equal(r.status, 400, JSON.stringify(corps).slice(0, 80));
  }
  assert.equal(appels.length, 0);
  assert.equal(validerTaches({ taches: Array.from({ length: MAX_TACHES }, (_, i) => ({ id: 't' + i, fr: 'T' })) }).length, MAX_TACHES);
});

test('traduction incomplète ou illisible → 502, jamais de traduction partielle', async () => {
  const manque = (corps) => OK({ choices: [{ message: { content: JSON.stringify({ items: [{ n: 1, en: 'Vacuum' }, { n: 2, en: '' }] }) } }] });
  assert.equal((await traiter(req({ taches: TACHES }), ENV, reseau(manque).f)).status, 502);
  const texte = () => OK({ choices: [{ message: { content: 'Désolé, je ne peux pas.' } }] });
  assert.equal((await traiter(req({ taches: TACHES }), ENV, reseau(texte).f)).status, 502);
  const panne = () => new Response('quota', { status: 429 });
  const r = await traiter(req({ taches: TACHES }), ENV, reseau(panne).f);
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { erreur: 'traduction indisponible' });   // le détail de Mistral reste dans le journal serveur
});

test('sans clé Mistral sur le serveur → 503 clair', async () => {
  const { f, appels } = reseau(mistralOk);
  const r = await traiter(req({ taches: TACHES }), { ...ENV, MISTRAL_API_KEY: undefined }, f);
  assert.equal(r.status, 503);
  assert.equal(appels.length, 0);
});

test('relecture de la réponse : balises markdown, guillemets et point final retirés', () => {
  const t = [{ id: 'x', fr: 'Laver' }, { id: 'y', fr: 'Ranger' }];
  assert.deepEqual(lireReponse('```json\n{"items":[{"n":2,"en":" \\"Tidy up\\". "},{"n":1,"en":"Wash   it."}]}\n```', t),
    [{ id: 'x', en: 'Wash it' }, { id: 'y', en: 'Tidy up' }]);
  assert.equal(lireReponse('{"items":[{"n":1,"en":"Wash"}]}', t), null);
  assert.equal(lireReponse('pas du json', t), null);
});

test('préflight CORS et méthode', async () => {
  const { f } = reseau(mistralOk);
  const o = await traiter(req(null, 'jeton-ok', 'OPTIONS'), ENV, f);
  assert.equal(o.status, 200);
  assert.match(o.headers.get('Access-Control-Allow-Headers'), /authorization/);
  assert.equal((await traiter(req(null, 'jeton-ok', 'GET'), ENV, f)).status, 405);
});
