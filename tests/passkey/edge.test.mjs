// Edge function zeste-passkey (connexion par Face ID), branchée sur la base locale jetable
// (VRAI sql/zeste-passkey.sql) et sur un faux serveur d'authentification. Aucune requête réseau réelle.
// Lancer : PGLITE_DIR=<dossier pglite> node --experimental-strip-types --test tests/passkey/edge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { nouvelleBase, creerUtilisateur, rpc, lireSql } from '../or/pg-local.mjs';
import { traiter, cbor as lireCbor, signatureBrute, deb64u as lireB64 } from '../../supabase/functions/zeste-passkey/index.ts';
import { Authentificateur, DRAPEAUX, b64u, deb64u, cbor, versDER } from './authentificateur.mjs';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const COMPTES = { 'jeton-a': { id: A, email: 'a@test.local' }, 'jeton-b': { id: B, email: 'b@test.local' } };
const ORIGINE = 'https://davidbouaziz89-crypto.github.io', RP = 'davidbouaziz89-crypto.github.io';
const ENV = { SUPABASE_URL: 'http://kong', ANON_KEY: 'cle-anon', SERVICE_KEY: 'cle-service' };
const T0 = Date.now();

let db, net;

// faux réseau : /auth/v1/user, PostgREST (rejoué sur pglite), generate_link et verify de GoTrue
function reseau(){
  const etat = { liens: new Map(), secrets: [], rpc: [], generate: 0, verify: 0, autreCompte: false, panneVerify: false };
  etat.f = async (url, init = {}) => {
    const u = new URL(url), h = init.headers || {};
    if (u.pathname === '/auth/v1/user') {
      const c = COMPTES[String(h.Authorization || '').replace('Bearer ', '')];
      return new Response(JSON.stringify(c || {}), { status: c ? 200 : 401 });
    }
    if (u.pathname.startsWith('/rest/v1/rpc/')) {
      const nom = u.pathname.split('/').pop();
      etat.rpc.push(nom);
      const qui = h.Authorization === 'Bearer cle-service' && h.apikey === 'cle-service' ? { role: 'service_role' } : { role: 'anon' };
      try { const r = await rpc(db, nom, JSON.parse(init.body || '{}'), qui); return new Response(r == null ? '' : JSON.stringify(r), { status: 200 }); }
      catch (e) { return new Response(JSON.stringify({ message: e.message }), { status: 400 }); }
    }
    if (u.pathname === '/auth/v1/admin/generate_link') {
      assert.equal(init.method, 'POST');
      assert.equal(h.Authorization, 'Bearer cle-service');
      assert.equal(h.apikey, 'cle-service');
      const corps = JSON.parse(init.body);
      assert.equal(corps.type, 'magiclink');
      etat.generate++;
      // comme GoTrue : compte retrouvé par e-mail ; e-mail inconnu → un NOUVEAU compte est créé
      const trouve = Object.values(COMPTES).find((c) => c.email === corps.email);
      const id = etat.autreCompte || !trouve ? '99999999-9999-4999-8999-999999999999' : trouve.id;
      const hache = 'hache-secret-' + etat.generate, otp = '4242' + etat.generate;
      etat.liens.set(hache, id);
      etat.secrets.push(hache, otp);
      return new Response(JSON.stringify({ id, email: corps.email, action_link: `http://kong/auth/v1/verify?token=${hache}&type=magiclink`,
        email_otp: otp, hashed_token: hache, verification_type: 'magiclink', redirect_to: '' }), { status: 200 });
    }
    if (u.pathname === '/auth/v1/verify') {
      assert.equal(init.method, 'POST');
      assert.equal(h.apikey, 'cle-anon');
      const corps = JSON.parse(init.body);
      assert.equal(corps.type, 'magiclink');
      etat.verify++;
      const id = etat.liens.get(corps.token_hash);
      etat.liens.delete(corps.token_hash);            // usage unique
      if (!id || etat.panneVerify) return new Response(JSON.stringify({ error_code: 'otp_expired' }), { status: 403 });
      return new Response(JSON.stringify({ access_token: 'acces-' + id, token_type: 'bearer', expires_in: 3600,
        expires_at: 1900000000, refresh_token: 'rafraichir-' + id, user: { id } }), { status: 200 });
    }
    throw new Error('requête inattendue ' + url);
  };
  return etat;
}

async function appel(corps, { jeton = null, origine = ORIGINE, maintenant = T0, methode = 'POST' } = {}){
  const headers = { 'content-type': 'application/json' };
  if (jeton) headers.authorization = 'Bearer ' + jeton;
  if (origine) headers.origin = origine;
  const r = await traiter(new Request('http://x/functions/v1/zeste-passkey',
    { method: methode, headers, body: methode === 'POST' ? (typeof corps === 'string' ? corps : JSON.stringify(corps)) : undefined }), ENV, net.f, maintenant);
  const brut = await r.text();
  let j = null;
  try { j = JSON.parse(brut); } catch { /* réponse OPTIONS */ }
  return { statut: r.status, j, brut, reponse: r };
}

// parcours d'inscription ; s = anomalies de l'authentificateur ; avant(options) peut modifier les options reçues
async function inscrire(auth, { appli = 'zeste', jeton = 'jeton-a', s = {}, appareil, jetonEnvoi = jeton, appliEnvoi = appli, maintenant = T0 } = {}){
  const o = await appel({ action: 'inscription-options', appli }, { jeton, maintenant });
  assert.equal(o.statut, 200, o.brut);
  const cree = await auth.creer(o.j.options, ORIGINE, s);
  const r = await appel({ action: 'inscription', appli: appliEnvoi, id: cree.id, clientDataJSON: cree.clientDataJSON,
    attestationObject: cree.attestationObject, appareil }, { jeton: jetonEnvoi, maintenant });
  return { ...r, options: o.j.options, cree };
}
async function connecter(auth, { appli = 'zeste', s = {}, id, appliEnvoi = appli, maintenant = T0, maintenantEnvoi = maintenant } = {}){
  const o = await appel({ action: 'connexion-options', appli, id }, { maintenant });
  assert.equal(o.statut, 200, o.brut);
  const signe = await auth.signer(o.j.options, ORIGINE, s);
  const envoi = { action: 'connexion', appli: appliEnvoi, id: signe.id, clientDataJSON: signe.clientDataJSON,
    authenticatorData: signe.authenticatorData, signature: signe.signature };
  const r = await appel(envoi, { maintenant: maintenantEnvoi });
  return { ...r, options: o.j.options, signe, envoi };
}
const refusConnexion = (r) => {
  assert.equal(r.statut, 401, r.brut);
  assert.equal(r.j.ok, false);
  assert.equal(r.j.erreur, 'refus');
  assert.equal(r.j.access_token, undefined);
  assert.equal(net.generate, 0, 'aucune session ne doit être fabriquée');
};
const nb = async (table) => Number((await db.query(`select count(*)::int n from zeste.${table}`)).rows[0].n);

test.before(async () => {
  db = await nouvelleBase();
  await db.exec(lireSql('zeste-passkey.sql'));
  await db.exec(lireSql('zeste-passkey.sql'));   // idempotent : rejouable
  await creerUtilisateur(db, A, COMPTES['jeton-a'].email);
  await creerUtilisateur(db, B, COMPTES['jeton-b'].email);
});
test.beforeEach(async () => {
  await db.exec('delete from zeste.passkey_defis; delete from zeste.passkeys; delete from zeste.passkey_poignees;');
  net = reseau();
});

// ---------------------------------------------------------------- parcours complet
test('parcours complet : inscription → connexion → session ; le jeton à usage unique ne sort jamais', async () => {
  const auth = new Authentificateur();
  const i = await inscrire(auth, { appareil: '  iPhone   de David ' });
  assert.equal(i.statut, 200, i.brut);
  assert.deepEqual(i.j, { ok: true, id: i.cree.id });
  // options d'inscription conformes au contrat
  const o = i.options;
  assert.equal(deb64u(o.challenge).length, 32);
  assert.deepEqual(o.rp, { id: RP, name: 'Zeste' });
  assert.equal(deb64u(o.user.id).length, 16);
  assert.equal(o.user.name, 'a@test.local');
  assert.equal(o.user.displayName, 'Zeste');
  assert.deepEqual(o.pubKeyCredParams, [{ type: 'public-key', alg: -7 }]);
  assert.equal(o.timeout, 60000);
  assert.equal(o.attestation, 'none');
  assert.deepEqual(o.authenticatorSelection, { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' });
  assert.deepEqual(o.excludeCredentials, []);

  const c = await connecter(auth);
  assert.equal(c.statut, 200, c.brut);
  assert.deepEqual(c.j, { ok: true, access_token: 'acces-' + A, refresh_token: 'rafraichir-' + A, expires_in: 3600 });
  // options de connexion conformes (sans id : clé découvrable)
  assert.equal(deb64u(c.options.challenge).length, 32);
  assert.deepEqual({ ...c.options, challenge: 0 }, { challenge: 0, rpId: RP, timeout: 60000, userVerification: 'required', allowCredentials: [] });
  // rien du lien magique dans la réponse
  assert.equal(net.secrets.length, 2);
  for (const secret of net.secrets) assert.ok(!c.brut.includes(secret), 'jeton à usage unique présent dans la réponse');
  assert.ok(!/hashed_token|action_link|email_otp|token_hash/.test(c.brut));
  assert.equal(net.liens.size, 0, 'le lien a été consommé côté serveur');

  // la liste montre l'appareil et son dernier usage
  const l = await appel({ action: 'liste', appli: 'zeste' }, { jeton: 'jeton-a' });
  assert.equal(l.statut, 200);
  assert.equal(l.j.cles.length, 1);
  assert.equal(l.j.cles[0].id, i.cree.id);
  assert.equal(l.j.cles[0].appareil, 'iPhone de David');
  assert.ok(l.j.cles[0].cree && l.j.cles[0].dernier_usage);
  assert.deepEqual(Object.keys(l.j.cles[0]).sort(), ['appareil', 'cree', 'dernier_usage', 'id']);
  // défis tous consommés
  assert.equal(await nb('passkey_defis'), 0);
});

test('connexion avec un identifiant précis (allowCredentials) et VALORA (nom affiché)', async () => {
  const auth = new Authentificateur();
  const i = await inscrire(auth, { appli: 'valora', jeton: 'jeton-b' });
  assert.equal(i.statut, 200, i.brut);
  assert.deepEqual(i.options.rp, { id: RP, name: 'VALORA' });
  assert.equal(i.options.user.displayName, 'VALORA');
  const c = await connecter(auth, { appli: 'valora', id: i.cree.id });
  assert.deepEqual(c.options.allowCredentials, [{ type: 'public-key', id: i.cree.id }]);
  assert.equal(c.statut, 200, c.brut);
  assert.equal(c.j.access_token, 'acces-' + B);
});

test('OPTIONS → CORS ; autre méthode, JSON invalide, action ou appli inconnue → refus', async () => {
  const o = await appel(null, { methode: 'OPTIONS' });
  assert.equal(o.statut, 200);
  assert.equal(o.reponse.headers.get('access-control-allow-origin'), '*');
  assert.equal((await appel(null, { methode: 'GET' })).statut, 405);
  assert.equal((await appel('pas du json')).j.erreur, 'requete');
  assert.equal((await appel({ action: 'autre', appli: 'zeste' })).j.erreur, 'action');
  for (const appli of ['nova', '', undefined, 'toString']) {
    const r = await appel({ action: 'connexion-options', appli });
    assert.equal(r.statut, 400);
    assert.equal(r.j.erreur, 'appli');
  }
  assert.equal(net.rpc.length, 0);
});

// ---------------------------------------------------------------- jeton exigé
test('sans jeton (ou jeton anon / invalide) : inscription-options, inscription, liste, supprimer refusés', async () => {
  for (const action of ['inscription-options', 'inscription', 'liste', 'supprimer']) {
    for (const jeton of [null, 'cle-anon', 'cle-service', 'faux']) {
      const r = await appel({ action, appli: 'zeste', id: 'AAAA', clientDataJSON: 'AAAA', attestationObject: 'AAAA' }, { jeton });
      assert.equal(r.statut, 401, `${action} / ${jeton}`);
      assert.deepEqual([r.j.ok, r.j.erreur], [false, 'connexion_requise']);
      assert.ok(r.j.message);
    }
  }
  assert.equal(net.rpc.length, 0, 'la base n\'est pas touchée');
});

// ---------------------------------------------------------------- origine
test('options : origine absente ou non autorisée → refus ; origines configurables', async () => {
  for (const action of ['inscription-options', 'connexion-options']) {
    for (const origine of [null, 'https://pirate.example', 'https://davidbouaziz89-crypto.github.io.pirate.example', 'http://davidbouaziz89-crypto.github.io']) {
      const r = await appel({ action, appli: 'zeste' }, { jeton: 'jeton-a', origine });
      assert.equal(r.statut, 403, `${action} / ${origine}`);
      assert.equal(r.j.erreur, 'origine');
    }
  }
  assert.equal(await nb('passkey_defis'), 0);
  // ORIGINES de l'environnement : remplace la liste par défaut ; rpId = nom d'hôte
  const env = { ...ENV, ORIGINES: ['http://localhost:8766'] };
  const req = (origine) => new Request('http://x', { method: 'POST', headers: { origin: origine }, body: JSON.stringify({ action: 'connexion-options', appli: 'zeste' }) });
  const ok = await (await traiter(req('http://localhost:8766'), env, net.f, T0)).json();
  assert.equal(ok.options.rpId, 'localhost');
  assert.equal((await traiter(req(ORIGINE), env, net.f, T0)).status, 403);
});

test('inscription : origine du navigateur (clientDataJSON) non autorisée ou crossOrigin → refus', async () => {
  for (const s of [{ origineDeclaree: 'https://pirate.example' }, { crossOrigin: true }]) {
    const r = await inscrire(new Authentificateur(), { s });
    assert.equal(r.statut, 403, r.brut);
    assert.equal(r.j.erreur, 'origine');
  }
  assert.equal(await nb('passkeys'), 0);
});

test('connexion : origine du navigateur non autorisée → refus', async () => {
  const auth = new Authentificateur();
  assert.equal((await inscrire(auth)).statut, 200);
  refusConnexion(await connecter(auth, { s: { origineDeclaree: 'https://pirate.example' } }));
  refusConnexion(await connecter(auth, { s: { crossOrigin: true } }));
});

// ---------------------------------------------------------------- défis
test('défi inconnu : inscription et connexion refusées', async () => {
  const auth = new Authentificateur();
  const inconnu = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const i = await inscrire(auth, { s: { defi: inconnu } });
  assert.equal(i.statut, 400);
  assert.equal(i.j.erreur, 'defi');
  assert.equal(await nb('passkeys'), 0);
  assert.equal((await inscrire(auth)).statut, 200);
  refusConnexion(await connecter(auth, { s: { defi: inconnu } }));
  refusConnexion(await connecter(auth, { s: { defi: 'trop-court' } }));
});

test('défi rejoué : la même réponse ne passe pas deux fois (inscription et connexion)', async () => {
  const auth = new Authentificateur();
  const i = await inscrire(auth);
  assert.equal(i.statut, 200);
  const rejeu = await appel({ action: 'inscription', appli: 'zeste', id: i.cree.id, clientDataJSON: i.cree.clientDataJSON,
    attestationObject: i.cree.attestationObject }, { jeton: 'jeton-a' });
  assert.equal(rejeu.statut, 400);
  assert.equal(rejeu.j.erreur, 'defi');

  const c = await connecter(auth);
  assert.equal(c.statut, 200);
  net.generate = 0;
  refusConnexion(await appel(c.envoi));
});

test('défi brûlé même après une tentative refusée', async () => {
  const auth = new Authentificateur();
  assert.equal((await inscrire(auth)).statut, 200);
  const o = await appel({ action: 'connexion-options', appli: 'zeste' });
  const faux = await auth.signer(o.j.options, ORIGINE, { fausseSignature: true });
  const bon = await auth.signer(o.j.options, ORIGINE);
  const envoi = (x) => appel({ action: 'connexion', appli: 'zeste', id: x.id, clientDataJSON: x.clientDataJSON, authenticatorData: x.authenticatorData, signature: x.signature });
  refusConnexion(await envoi(faux));
  refusConnexion(await envoi(bon));   // le même défi, bien signé cette fois : trop tard
});

test('défi expiré (5 minutes) : refusé ; juste avant : accepté ; purge à la création suivante', async () => {
  const auth = new Authentificateur();
  // inscription : réponse envoyée 5 min + 1 s après les options
  const o = await appel({ action: 'inscription-options', appli: 'zeste' }, { jeton: 'jeton-a', maintenant: T0 });
  const cree = await auth.creer(o.j.options, ORIGINE);
  const tard = await appel({ action: 'inscription', appli: 'zeste', ...cree }, { jeton: 'jeton-a', maintenant: T0 + 5 * 60_000 + 1000 });
  assert.equal(tard.statut, 400);
  assert.equal(tard.j.erreur, 'defi');
  assert.equal(await nb('passkeys'), 0);

  assert.equal((await inscrire(auth)).statut, 200);
  refusConnexion(await connecter(auth, { maintenantEnvoi: T0 + 5 * 60_000 }));
  assert.equal((await connecter(auth, { maintenantEnvoi: T0 + 5 * 60_000 - 1000 })).statut, 200);

  // un défi abandonné est purgé à la création d'un autre, une fois expiré
  await appel({ action: 'connexion-options', appli: 'zeste' }, { maintenant: T0 });
  await appel({ action: 'connexion-options', appli: 'zeste' }, { maintenant: T0 + 60_000 });
  assert.equal(await nb('passkey_defis'), 2);
  await appel({ action: 'connexion-options', appli: 'valora' }, { maintenant: T0 + 5 * 60_000 + 1 });
  assert.equal(await nb('passkey_defis'), 2);   // le premier est parti, le nouveau est arrivé
});

test('défi d\'un autre type : un défi de connexion ne sert pas à inscrire, et inversement', async () => {
  const auth = new Authentificateur();
  const co = await appel({ action: 'connexion-options', appli: 'zeste' });
  const i = await inscrire(auth, { s: { defi: co.j.options.challenge } });
  assert.equal(i.statut, 400);
  assert.equal(i.j.erreur, 'defi');
  assert.equal(await nb('passkeys'), 0);

  assert.equal((await inscrire(auth)).statut, 200);
  const io = await appel({ action: 'inscription-options', appli: 'zeste' }, { jeton: 'jeton-a' });
  refusConnexion(await connecter(auth, { s: { defi: io.j.options.challenge } }));
});

test('défi d\'une autre appli : refusé (inscription et connexion)', async () => {
  const auth = new Authentificateur();
  const i = await inscrire(auth, { appli: 'zeste', appliEnvoi: 'valora' });
  assert.equal(i.statut, 400);
  assert.equal(i.j.erreur, 'defi');
  assert.equal(await nb('passkeys'), 0);

  // la clé existe dans les deux applis : seul le défi (demandé pour zeste) fait refuser
  const z = new Authentificateur(), v = new Authentificateur();
  assert.equal((await inscrire(z, { appli: 'zeste' })).statut, 200);
  assert.equal((await inscrire(v, { appli: 'valora' })).statut, 200);
  const o = await appel({ action: 'connexion-options', appli: 'zeste' });
  const signe = await v.signer(o.j.options, ORIGINE);
  refusConnexion(await appel({ action: 'connexion', appli: 'valora', id: signe.id, clientDataJSON: signe.clientDataJSON,
    authenticatorData: signe.authenticatorData, signature: signe.signature }));
  assert.equal((await connecter(v, { appli: 'valora' })).statut, 200);
});

test('défi d\'un autre compte : les options de A ne permettent pas à B d\'inscrire une clé', async () => {
  const i = await inscrire(new Authentificateur(), { jeton: 'jeton-a', jetonEnvoi: 'jeton-b' });
  assert.equal(i.statut, 400);
  assert.equal(i.j.erreur, 'defi');
  assert.equal(await nb('passkeys'), 0);
});

test('plafonds des défis : 5 par compte pour l\'inscription, 2000 au total pour la connexion (les plus anciens partent)', async () => {
  const defis = [];
  for (let k = 0; k < 7; k++) defis.push((await appel({ action: 'inscription-options', appli: 'zeste' }, { jeton: 'jeton-a', maintenant: T0 + k })).j.options.challenge);
  assert.equal(await nb('passkey_defis'), 5);
  const restants = (await db.query('select defi from zeste.passkey_defis')).rows.map((r) => r.defi);
  assert.ok(!restants.includes(defis[0]) && !restants.includes(defis[1]) && restants.includes(defis[6]));

  await db.exec(`insert into zeste.passkey_defis (defi, type, appli, cree, expire)
    select 'x' || lpad(g::text, 42, '0'), 'connexion', 'zeste', now() + make_interval(secs => g), now() + interval '1 hour' from generate_series(1, 2000) g`);
  const o = await appel({ action: 'connexion-options', appli: 'zeste' }, { maintenant: T0 + 1000 });
  assert.equal(o.statut, 200);
  assert.equal(Number((await db.query(`select count(*)::int n from zeste.passkey_defis where type = 'connexion'`)).rows[0].n), 2000);
  assert.equal(Number((await db.query(`select count(*)::int n from zeste.passkey_defis where defi = $1`, ['x' + '1'.padStart(42, '0')])).rows[0].n), 0);
  assert.equal(await nb('passkey_defis'), 2005, 'les défis d\'inscription ne sont pas évincés');
});

// ---------------------------------------------------------------- vérifications WebAuthn
test('type de réponse inattendu (webauthn.get à l\'inscription, webauthn.create à la connexion) → refus', async () => {
  const auth = new Authentificateur();
  const i = await inscrire(auth, { s: { type: 'webauthn.get' } });
  assert.equal(i.statut, 400);
  assert.equal(i.j.erreur, 'verification');
  assert.equal((await inscrire(auth)).statut, 200);
  refusConnexion(await connecter(auth, { s: { type: 'webauthn.create' } }));
});

test('rpIdHash faux → refus (inscription et connexion)', async () => {
  const auth = new Authentificateur();
  const i = await inscrire(auth, { s: { rpId: 'pirate.example' } });
  assert.equal(i.statut, 400);
  assert.equal(i.j.erreur, 'verification');
  assert.equal(await nb('passkeys'), 0);
  assert.equal((await inscrire(auth)).statut, 200);
  refusConnexion(await connecter(auth, { s: { rpId: 'pirate.example' } }));
});

test('UV absent (Face ID non confirmé) → refus (inscription et connexion)', async () => {
  const i = await inscrire(new Authentificateur({ uv: false }));
  assert.equal(i.statut, 400);
  assert.equal(i.j.erreur, 'verification');
  assert.equal(await nb('passkeys'), 0);
  const auth = new Authentificateur();
  assert.equal((await inscrire(auth)).statut, 200);
  refusConnexion(await connecter(auth, { s: { drapeaux: DRAPEAUX.UP } }));
});

test('UP absent (présence non confirmée) → refus (inscription et connexion)', async () => {
  const i = await inscrire(new Authentificateur({ up: false }));
  assert.equal(i.statut, 400);
  assert.equal(i.j.erreur, 'verification');
  assert.equal(await nb('passkeys'), 0);
  const auth = new Authentificateur();
  assert.equal((await inscrire(auth)).statut, 200);
  refusConnexion(await connecter(auth, { s: { drapeaux: DRAPEAUX.UV } }));
});

test('inscription : drapeau AT absent, id ≠ credentialId, clé non P-256 / non ES256, attestation illisible → refus', async () => {
  const x = new Uint8Array(32).fill(7);
  const cas = [
    { drapeaux: DRAPEAUX.UP | DRAPEAUX.UV },                                             // pas de clé annoncée
    { idDeclare: b64u(new Uint8Array(20).fill(1)) },                                     // id envoyé ≠ credentialId signé
    { cose: new Map([[1, 2], [3, -257], [-1, 1], [-2, x], [-3, x]]) },                   // RS256 annoncé
    { cose: new Map([[1, 2], [3, -7], [-1, 2], [-2, x], [-3, x]]) },                     // courbe P-384
    { cose: new Map([[1, 1], [3, -8], [-1, 6], [-2, x]]) },                              // Ed25519
    { cose: new Map([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, x]]) },                     // point hors de la courbe
  ];
  for (const s of cas) {
    const r = await inscrire(new Authentificateur(), { s });
    assert.equal(r.statut, 400, JSON.stringify(Object.keys(s)) + ' ' + r.brut);
    assert.equal(r.j.erreur, 'verification');
  }
  // attestationObject qui n'est pas du CBOR valide
  const o = await appel({ action: 'inscription-options', appli: 'zeste' }, { jeton: 'jeton-a' });
  const cree = await new Authentificateur().creer(o.j.options, ORIGINE);
  const r = await appel({ action: 'inscription', appli: 'zeste', ...cree, attestationObject: b64u(Uint8Array.of(0xbf, 0x01, 0x02)) }, { jeton: 'jeton-a' });
  assert.equal(r.j.erreur, 'verification');
  assert.equal(await nb('passkeys'), 0);
});

test('inscription : un format d\'attestation avec attStmt (ignoré) est accepté', async () => {
  const auth = new Authentificateur();
  const i = await inscrire(auth, { s: { fmt: 'packed', attStmt: { alg: -7, sig: new Uint8Array(70).fill(3), x5c: [new Uint8Array(300).fill(9)] } } });
  assert.equal(i.statut, 200, i.brut);
  assert.equal((await connecter(auth)).statut, 200);
});

test('signature fausse, signée par une autre clé, ou mal formée → refus', async () => {
  const auth = new Authentificateur();
  assert.equal((await inscrire(auth)).statut, 200);
  refusConnexion(await connecter(auth, { s: { fausseSignature: true } }));
  refusConnexion(await connecter(auth, { s: { autreCle: true } }));
  // signature valide mais données de l'appareil modifiées après coup (compteur)
  const o = await appel({ action: 'connexion-options', appli: 'zeste' });
  const signe = await auth.signer(o.j.options, ORIGINE);
  const ad = deb64u(signe.authenticatorData);
  ad[36] ^= 1;
  refusConnexion(await appel({ action: 'connexion', appli: 'zeste', ...signe, authenticatorData: b64u(ad) }));
  // signature qui n'est pas du DER
  const o2 = await appel({ action: 'connexion-options', appli: 'zeste' });
  const s2 = await auth.signer(o2.j.options, ORIGINE);
  refusConnexion(await appel({ action: 'connexion', appli: 'zeste', ...s2, signature: b64u(new Uint8Array(64).fill(5)) }));
  // et la bonne passe toujours
  assert.equal((await connecter(auth)).statut, 200);
});

test('clé d\'une autre appli : une clé Zeste ne connecte pas à VALORA', async () => {
  const auth = new Authentificateur();
  assert.equal((await inscrire(auth, { appli: 'zeste' })).statut, 200);
  refusConnexion(await connecter(auth, { appli: 'valora' }));
  assert.equal((await connecter(auth, { appli: 'zeste' })).statut, 200);
});

test('id inconnu : même refus que les autres (rien ne révèle si une clé existe)', async () => {
  const inconnu = new Authentificateur();   // jamais enregistré côté serveur
  const o = await appel({ action: 'connexion-options', appli: 'zeste' });
  await inconnu.creer({ challenge: 'x', rp: { id: RP }, user: { id: 'p' } }, ORIGINE);
  const signe = await inconnu.signer(o.j.options, ORIGINE);
  const r1 = await appel({ action: 'connexion', appli: 'zeste', ...signe });
  refusConnexion(r1);
  // comparaison avec un refus sur une clé qui existe (signature fausse) : réponses identiques
  const connu = new Authentificateur();
  assert.equal((await inscrire(connu)).statut, 200);
  const r2 = await connecter(connu, { s: { fausseSignature: true } });
  assert.equal(r1.statut, r2.statut);
  assert.equal(r1.brut, r2.brut);
  // demander des options pour un id inconnu ne révèle rien non plus
  const o2 = await appel({ action: 'connexion-options', appli: 'zeste', id: signe.id });
  assert.deepEqual(o2.j.options.allowCredentials, [{ type: 'public-key', id: signe.id }]);
});

test('compteur : doit avancer strictement s\'il est utilisé ; 0 → 0 accepté (Apple)', async () => {
  const apple = new Authentificateur();              // compteur toujours à 0
  assert.equal((await inscrire(apple)).statut, 200);
  assert.equal((await connecter(apple)).statut, 200);
  assert.equal((await connecter(apple)).statut, 200);

  const auth = new Authentificateur({ pasCompteur: 1 });
  const i = await inscrire(auth, { jeton: 'jeton-b' });
  assert.equal(i.statut, 200);
  assert.equal((await connecter(auth, { s: { compteur: 5 } })).statut, 200);
  net.generate = 0;
  refusConnexion(await connecter(auth, { s: { compteur: 5 } }));   // identique : rejeté
  refusConnexion(await connecter(auth, { s: { compteur: 3 } }));   // recule : clé clonée
  refusConnexion(await connecter(auth, { s: { compteur: 0 } }));   // retombe à 0 après avoir compté
  assert.equal(Number((await db.query('select compteur from zeste.passkeys where cred_id = $1', [i.cree.id])).rows[0].compteur), 5);
  assert.equal((await connecter(auth, { s: { compteur: 6 } })).statut, 200);
});

// ---------------------------------------------------------------- enregistrement
test('même credentialId enregistré deux fois → refus (même compte ou autre compte)', async () => {
  const credId = crypto.getRandomValues(new Uint8Array(20));
  assert.equal((await inscrire(new Authentificateur(), { s: { credId } })).statut, 200);
  for (const jeton of ['jeton-a', 'jeton-b']) {
    const r = await inscrire(new Authentificateur(), { jeton, s: { credId } });
    assert.equal(r.statut, 409, r.brut);
    assert.equal(r.j.erreur, 'deja_enregistree');
  }
  assert.equal(await nb('passkeys'), 1);
  assert.equal((await db.query('select uid from zeste.passkeys')).rows[0].uid, A);
});

test('excludeCredentials : les clés déjà enregistrées du compte pour cette appli, et seulement elles', async () => {
  const a1 = new Authentificateur(), a2 = new Authentificateur(), b1 = new Authentificateur(), v1 = new Authentificateur();
  const i1 = await inscrire(a1), i2 = await inscrire(a2);
  await inscrire(b1, { jeton: 'jeton-b' });
  await inscrire(v1, { appli: 'valora' });
  const o = await appel({ action: 'inscription-options', appli: 'zeste' }, { jeton: 'jeton-a' });
  assert.deepEqual(o.j.options.excludeCredentials.map((x) => x.id).sort(), [i1.cree.id, i2.cree.id].sort());
  assert.ok(o.j.options.excludeCredentials.every((x) => x.type === 'public-key'));
  // l'authentificateur refuse alors de recréer une clé sur le même appareil
  await assert.rejects(a1.creer(o.j.options, ORIGINE), { name: 'InvalidStateError' });
});

test('plafond : 10 clés par compte et par appli', async () => {
  for (let k = 0; k < 10; k++) assert.equal((await inscrire(new Authentificateur())).statut, 200);
  const o = await appel({ action: 'inscription-options', appli: 'zeste' }, { jeton: 'jeton-a' });
  assert.equal(o.statut, 409);
  assert.equal(o.j.erreur, 'plafond');
  // la base refuse aussi (appel direct, comme si deux inscriptions arrivaient ensemble)
  const direct = await rpc(db, 'zeste_passkey_enregistrer', { p: { uid: A, appli: 'zeste', cred_id: 'onzieme', compteur: 0,
    cle: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } } }, { role: 'service_role' });
  assert.deepEqual(direct, { ok: false, erreur: 'plafond' });
  // une autre appli et un autre compte ne sont pas concernés
  assert.equal((await inscrire(new Authentificateur(), { appli: 'valora' })).statut, 200);
  assert.equal((await inscrire(new Authentificateur(), { jeton: 'jeton-b' })).statut, 200);
});

test('poignées : aléatoires, stables par (compte, appli), différentes entre deux applis et entre deux comptes', async () => {
  const p = async (appli, jeton) => (await appel({ action: 'inscription-options', appli }, { jeton })).j.options.user.id;
  const az = await p('zeste', 'jeton-a'), av = await p('valora', 'jeton-a'), bz = await p('zeste', 'jeton-b');
  assert.equal(await p('zeste', 'jeton-a'), az, 'stable d\'une demande à l\'autre');
  assert.equal(new Set([az, av, bz]).size, 3);
  for (const x of [az, av, bz]) assert.equal(deb64u(x).length, 16);
  // ce n'est pas l'identifiant du compte
  assert.notEqual(Buffer.from(deb64u(az)).toString('hex'), A.replace(/-/g, '').slice(0, 32));
  // deux applis sur le même site : la clé VALORA n'écrase pas la clé Zeste dans le trousseau
  const auth = new Authentificateur();
  assert.equal((await inscrire(auth, { appli: 'zeste' })).statut, 200);
  assert.equal((await inscrire(auth, { appli: 'valora' })).statut, 200);
  assert.equal(auth.cles.size, 2);
  // la poignée survit à la suppression des clés
  await appel({ action: 'supprimer', appli: 'zeste' }, { jeton: 'jeton-a' });
  assert.equal(await p('zeste', 'jeton-a'), az);
});

// ---------------------------------------------------------------- liste / suppression
test('liste et suppression : chacun ses clés ; impossible de supprimer celles d\'un autre compte', async () => {
  const a1 = new Authentificateur(), a2 = new Authentificateur(), b1 = new Authentificateur(), av = new Authentificateur();
  const ia1 = await inscrire(a1, { appareil: 'iPhone' }), ia2 = await inscrire(a2, { appareil: 'iPad' });
  const ib = await inscrire(b1, { jeton: 'jeton-b' });
  await inscrire(av, { appli: 'valora' });
  const liste = async (jeton, appli = 'zeste') => (await appel({ action: 'liste', appli }, { jeton })).j.cles.map((c) => c.id);
  assert.deepEqual((await liste('jeton-a')).sort(), [ia1.cree.id, ia2.cree.id].sort());
  assert.deepEqual(await liste('jeton-b'), [ib.cree.id]);

  // B vise la clé de A : rien n'est supprimé
  const vol = await appel({ action: 'supprimer', appli: 'zeste', id: ia1.cree.id }, { jeton: 'jeton-b' });
  assert.deepEqual(vol.j, { ok: true, n: 0 });
  assert.equal((await liste('jeton-a')).length, 2);
  // A supprime une clé précise
  assert.deepEqual((await appel({ action: 'supprimer', appli: 'zeste', id: ia1.cree.id }, { jeton: 'jeton-a' })).j, { ok: true, n: 1 });
  assert.deepEqual(await liste('jeton-a'), [ia2.cree.id]);
  net.generate = 0;
  refusConnexion(await connecter(a1));                       // la clé supprimée ne connecte plus
  assert.equal((await connecter(a2)).statut, 200);
  // B supprime « toutes » : seulement les siennes, seulement cette appli
  assert.deepEqual((await appel({ action: 'supprimer', appli: 'zeste' }, { jeton: 'jeton-b' })).j, { ok: true, n: 1 });
  assert.equal((await liste('jeton-a')).length, 1);
  assert.equal((await liste('jeton-a', 'valora')).length, 1);
  assert.deepEqual(await liste('jeton-b'), []);
  // identifiant mal formé → refus net
  assert.equal((await appel({ action: 'supprimer', appli: 'zeste', id: 'pas valide !' }, { jeton: 'jeton-a' })).statut, 400);
});

// ---------------------------------------------------------------- session
test('session : compte renvoyé par GoTrue ≠ compte de la clé, ou vérification en panne → refus, aucun jeton', async () => {
  const auth = new Authentificateur();
  assert.equal((await inscrire(auth)).statut, 200);
  net.autreCompte = true;                    // generate_link aurait créé / trouvé un autre compte
  let r = await connecter(auth);
  assert.equal(r.statut, 502);
  assert.equal(r.j.erreur, 'session');
  assert.equal(r.j.access_token, undefined);
  assert.equal(net.verify, 0, 'le lien n\'est même pas vérifié');
  net.autreCompte = false; net.panneVerify = true;
  r = await connecter(auth);
  assert.equal(r.statut, 502);
  assert.equal(r.j.access_token, undefined);
  for (const secret of net.secrets) assert.ok(!r.brut.includes(secret));
  net.panneVerify = false;
  assert.equal((await connecter(auth)).statut, 200);
});

test('compte supprimé : ses clés et ses défis partent, la connexion est refusée', async () => {
  const C = '33333333-3333-4333-8333-333333333333';
  COMPTES['jeton-c'] = { id: C, email: 'c@test.local' };
  await creerUtilisateur(db, C, 'c@test.local');
  const auth = new Authentificateur();
  assert.equal((await inscrire(auth, { jeton: 'jeton-c' })).statut, 200);
  await appel({ action: 'inscription-options', appli: 'zeste' }, { jeton: 'jeton-c' });
  const o = await appel({ action: 'connexion-options', appli: 'zeste' });
  await db.query('delete from auth.users where id = $1', [C]);
  delete COMPTES['jeton-c'];
  assert.equal(await nb('passkeys'), 0);
  assert.equal(await nb('passkey_poignees'), 0);
  assert.equal(Number((await db.query(`select count(*)::int n from zeste.passkey_defis where type = 'inscription'`)).rows[0].n), 0);
  const signe = await auth.signer(o.j.options, ORIGINE);
  refusConnexion(await appel({ action: 'connexion', appli: 'zeste', ...signe }));
});

test('compte sans e-mail : la clé ne connecte pas (aucun lien fabriqué)', async () => {
  const auth = new Authentificateur();
  assert.equal((await inscrire(auth)).statut, 200);
  await db.query('update auth.users set email = null where id = $1', [A]);
  try { refusConnexion(await connecter(auth)); }
  finally { await db.query('update auth.users set email = $2 where id = $1', [A, 'a@test.local']); }
});

// ---------------------------------------------------------------- droits SQL
test('fonctions SQL refusées à anon et authenticated ; tables inaccessibles en direct', async () => {
  const defi = b64u(new Uint8Array(32).fill(1));
  const appels = [
    ['zeste_passkey_defi_creer', { p: { type: 'connexion', appli: 'zeste', defi } }],
    ['zeste_passkey_defi_consommer', { p_defi: defi, p_type: 'connexion', p_appli: 'zeste' }],
    ['zeste_passkey_enregistrer', { p: { uid: A, appli: 'zeste', cred_id: 'abc', cle: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } } }],
    ['zeste_passkey_lire', { p_id: 'abc', p_appli: 'zeste' }],
    ['zeste_passkey_utilisee', { p_id: 'abc', p_appli: 'zeste', p_compteur: 1 }],
    ['zeste_passkey_liste', { p_uid: A, p_appli: 'zeste' }],
    ['zeste_passkey_supprimer', { p_uid: A, p_appli: 'zeste' }],
  ];
  for (const [nom, args] of appels) {
    for (const qui of [{ role: 'anon' }, { role: 'authenticated', uid: A }]) {
      await assert.rejects(rpc(db, nom, args, qui), /permission denied/, `${nom} ouvert à ${qui.role}`);
    }
    await rpc(db, nom, args, { role: 'service_role' });   // l'edge function, elle, y a droit
  }
  assert.equal(Number((await db.query(`select count(*)::int n from pg_proc where proname like 'zeste\\_passkey\\_%'`)).rows[0].n), appels.length,
    'toute fonction zeste_passkey_* doit figurer dans ce test');
  for (const table of ['passkeys', 'passkey_defis', 'passkey_poignees']) {
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`begin; set local role ${role};`);
      await assert.rejects(db.query(`select * from zeste.${table}`), /permission denied/, `${table} lisible par ${role}`);
      await db.exec('rollback');
    }
  }
});

test('si l\'edge function n\'avait pas la clé de service, la base refuserait (500, rien ne fuit)', async () => {
  const env = { ...ENV, SERVICE_KEY: 'mauvaise-cle' };
  const r = await traiter(new Request('http://x', { method: 'POST', headers: { origin: ORIGINE }, body: JSON.stringify({ action: 'connexion-options', appli: 'zeste' }) }), env, net.f, T0);
  assert.equal(r.status, 500);
  const j = await r.json();
  assert.equal(j.erreur, 'serveur');
  assert.ok(!JSON.stringify(j).includes('permission'));
});

// ---------------------------------------------------------------- outils internes
test('décodeurs : base64url strict, CBOR, signature DER', () => {
  assert.equal(lireB64('AAAA', 10).length, 3);
  for (const x of ['', 'AA=A', 'AA+A', 'A', 'AAAAAAAAAAAA', 42, null]) assert.equal(lireB64(x, 10), null, String(x));
  const [v, fin] = lireCbor(cbor(new Map([[1, 2], [-7, 'texte'], ['t', [1, new Uint8Array([9, 9])]]])));
  assert.equal(v.get(1), 2);
  assert.equal(v.get(-7), 'texte');
  assert.deepEqual([...v.get('t')[1]], [9, 9]);
  assert.equal(fin, cbor(new Map([[1, 2], [-7, 'texte'], ['t', [1, new Uint8Array([9, 9])]]])).length);
  assert.throws(() => lireCbor(Uint8Array.of(0x5f, 0x41, 0x00, 0xff)));   // longueur indéfinie
  assert.throws(() => lireCbor(Uint8Array.of(0x58, 0x10, 0x00)));         // tronqué
  const brute = new Uint8Array(64).fill(0x80); brute[0] = 0; brute[1] = 0; brute[32] = 0x7f;
  assert.deepEqual([...signatureBrute(versDER(brute))], [...brute]);
  assert.equal(signatureBrute(Uint8Array.of(0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0x00)), null);   // octet en trop
  assert.equal(signatureBrute(new Uint8Array(70)), null);
});

// ---------------------------------------------------------------- retour arrière
test('retour arrière : zeste-passkey-retour.sql supprime tout, puis le script se rejoue', async () => {
  const autre = await nouvelleBase([]);
  await autre.exec(lireSql('zeste-passkey.sql'));
  await autre.exec(lireSql('zeste-passkey-retour.sql'));
  const reste = await autre.query(`select (select count(*)::int from pg_proc where proname like 'zeste\\_passkey\\_%') f,
    (select count(*)::int from pg_tables where schemaname = 'zeste' and tablename like 'passkey%') t`);
  assert.deepEqual(reste.rows[0], { f: 0, t: 0 });
  await autre.exec(lireSql('zeste-passkey-retour.sql'));   // rejouable
  await autre.exec(lireSql('zeste-passkey.sql'));
  await autre.close();
});
