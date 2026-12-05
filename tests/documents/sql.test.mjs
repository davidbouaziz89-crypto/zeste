// « Mes documents » : fonctions serveur (sql/zeste-documents.sql) sur base locale jetable.
// Lancer : PGLITE_DIR=<dossier pglite> node --test tests/documents/sql.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { nouvelleBase, creerUtilisateur, rpc, comme, lireSql } from '../or/pg-local.mjs';

const A = 'aaaaaaaa-1111-4111-8111-111111111111', B = 'bbbbbbbb-2222-4222-8222-222222222222';
const asA = { uid: A }, asB = { uid: B }, anon = { role: 'anon' };
const refuse = async (p, motif) => assert.rejects(p, e => { assert.match(String(e.message), motif); return true; });
const b64 = (n, c = 7) => Buffer.alloc(n, c).toString('base64');
const SEL = b64(16), CLE = b64(60), CLE2 = b64(60, 9);
const BLOC = 262144;

async function base(){
  const db = await nouvelleBase();
  if (!(await db.query(`select 1 from pg_proc where proname = 'zeste_doc_liste'`)).rows.length) await db.exec(lireSql('zeste-documents.sql'));
  await creerUtilisateur(db, A, 'a@t'); await creerUtilisateur(db, B, 'b@t');
  return db;
}
const coffre = (db, qui = asA) => rpc(db, 'zeste_doc_coffre_enregistrer', { p_sel: SEL, p_iterations: 600000, p_cle: CLE }, qui);
async function envoyer(db, id, octets, qui = asA){
  const blocs = Math.ceil(octets / BLOC);
  await rpc(db, 'zeste_doc_creer', { p: { id, meta: 'META', vignette: 'VIG', taille: octets, blocs } }, qui);
  for (let n = 0; n < blocs; n++) await rpc(db, 'zeste_doc_bloc_ecrire', { p_id: id, p_n: n, p_data: b64(Math.min(BLOC, octets - n * BLOC), n + 1) }, qui);
  return rpc(db, 'zeste_doc_terminer', { p_id: id }, qui);
}
const ID1 = '11111111-aaaa-4aaa-8aaa-111111111111', ID2 = '22222222-aaaa-4aaa-8aaa-222222222222';

test('script rejouable et retour arrière propre', async () => {
  const db = await base();
  await db.exec(lireSql('zeste-documents.sql'));
  await db.exec(lireSql('zeste-documents-retour.sql'));
  assert.equal((await db.query(`select count(*)::int n from pg_proc where proname like 'zeste_doc_%' or proname like 'doc_%'`)).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int n from pg_tables where schemaname = 'zeste' and tablename like 'doc%'`)).rows[0].n, 0);
});

test('coffre : création unique, changement de code contrôlé, catégories', async () => {
  const db = await base();
  assert.equal((await rpc(db, 'zeste_doc_coffre_lire', {}, asA)).coffre, null);
  await coffre(db);
  await refuse(coffre(db), /existe déjà/);                                  // jamais d'écrasement de la clé
  await refuse(rpc(db, 'zeste_doc_coffre_enregistrer', { p_sel: SEL, p_iterations: 600000, p_cle: CLE2, p_ancienne: b64(60, 3) }, asA), /autre appareil/);
  await rpc(db, 'zeste_doc_coffre_enregistrer', { p_sel: SEL, p_iterations: 600000, p_cle: CLE2, p_ancienne: CLE }, asA);
  await rpc(db, 'zeste_doc_cats_enregistrer', { p_cats: 'CATS' }, asA);
  const c = await rpc(db, 'zeste_doc_coffre_lire', {}, asA);
  assert.equal(c.coffre.cle, CLE2); assert.equal(c.coffre.cats, 'CATS'); assert.equal(c.limites.bloc, BLOC);
  await refuse(rpc(db, 'zeste_doc_coffre_enregistrer', { p_sel: 'x', p_iterations: 600000, p_cle: CLE }, asB), /invalide/);
  await refuse(rpc(db, 'zeste_doc_coffre_enregistrer', { p_sel: SEL, p_iterations: 10, p_cle: CLE }, asB), /invalide/);
  await refuse(rpc(db, 'zeste_doc_cats_enregistrer', { p_cats: 'CATS' }, asB), /coffre absent/);
});

test('envoi par blocs : invisible tant qu\'il n\'est pas complet, relu à l\'identique', async () => {
  const db = await base(); await coffre(db);
  const octets = BLOC * 2 + 1000;
  await rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: 'META', vignette: 'VIG', taille: octets, blocs: 3 } }, asA);
  await rpc(db, 'zeste_doc_bloc_ecrire', { p_id: ID1, p_n: 0, p_data: b64(BLOC, 1) }, asA);
  assert.deepEqual(await rpc(db, 'zeste_doc_liste', {}, asA), []);
  await refuse(rpc(db, 'zeste_doc_bloc_lire', { p_id: ID1, p_n: 0 }, asA), /introuvable/);
  await refuse(rpc(db, 'zeste_doc_terminer', { p_id: ID1 }, asA), /incomplet/);
  await refuse(rpc(db, 'zeste_doc_bloc_ecrire', { p_id: ID1, p_n: 3, p_data: b64(10) }, asA), /hors limites/);
  await refuse(rpc(db, 'zeste_doc_bloc_ecrire', { p_id: ID1, p_n: 1, p_data: b64(BLOC + 1) }, asA), /bloc invalide/);
  await refuse(rpc(db, 'zeste_doc_bloc_ecrire', { p_id: ID1, p_n: 1, p_data: '%%%pas du base64' }, asA), /bloc invalide/);
  await rpc(db, 'zeste_doc_bloc_ecrire', { p_id: ID1, p_n: 1, p_data: b64(BLOC, 2) }, asA);
  await rpc(db, 'zeste_doc_bloc_ecrire', { p_id: ID1, p_n: 2, p_data: b64(999, 3) }, asA);
  await refuse(rpc(db, 'zeste_doc_terminer', { p_id: ID1 }, asA), /incomplet/);          // taille annoncée ≠ reçue
  await rpc(db, 'zeste_doc_bloc_ecrire', { p_id: ID1, p_n: 2, p_data: b64(1000, 3) }, asA); // bloc renvoyé : remplacé
  await rpc(db, 'zeste_doc_terminer', { p_id: ID1 }, asA);
  const l = await rpc(db, 'zeste_doc_liste', {}, asA);
  assert.equal(l.length, 1); assert.equal(l[0].meta, 'META'); assert.equal(l[0].vignette, 'VIG'); assert.equal(l[0].blocs, 3);
  const lu = await rpc(db, 'zeste_doc_bloc_lire', { p_id: ID1, p_n: 2 }, asA);
  assert.equal(lu, b64(1000, 3)); assert.ok(!lu.includes('\n'));
  await refuse(rpc(db, 'zeste_doc_bloc_ecrire', { p_id: ID1, p_n: 0, p_data: b64(10) }, asA), /déjà enregistré/);
  await refuse(rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: 'M', taille: 10, blocs: 1 } }, asA), /déjà utilisé/);
});

test('contrôles à la création', async () => {
  const db = await base();
  await refuse(rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: 'M', taille: 10, blocs: 1 } }, asA), /coffre absent/);
  await coffre(db);
  await refuse(rpc(db, 'zeste_doc_creer', { p: { id: 'pas-un-uuid', meta: 'M', taille: 10, blocs: 1 } }, asA), /invalides/);
  await refuse(rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: '', taille: 10, blocs: 1 } }, asA), /fiche invalide/);
  await refuse(rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: 'M', taille: 0, blocs: 0 } }, asA), /trop lourd/);
  await refuse(rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: 'M', taille: 41943041, blocs: 161 } }, asA), /trop lourd/);
  await refuse(rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: 'M', taille: BLOC + 1, blocs: 1 } }, asA), /découpage/);
  await refuse(rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: 'M', vignette: 'x'.repeat(60001), taille: 10, blocs: 1 } }, asA), /aperçu/);
  // espace plein : on simule un compte presque rempli
  await db.query(`insert into zeste.documents(id, uid, meta, taille, blocs, complet) values ($1, $2, 'M', 2147483648 - 5, 1, true)`, [ID2, A]);
  await refuse(rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: 'M', taille: 10, blocs: 1 } }, asA), /espace plein/);
});

test('modifier, supprimer ; un envoi interrompu se reprend', async () => {
  const db = await base(); await coffre(db);
  await rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: 'M', taille: 20, blocs: 1 } }, asA);
  await rpc(db, 'zeste_doc_bloc_ecrire', { p_id: ID1, p_n: 0, p_data: b64(5) }, asA);
  await envoyer(db, ID1, 20);                                                 // même identifiant, envoi repris de zéro
  await rpc(db, 'zeste_doc_modifier', { p_id: ID1, p_meta: 'META2' }, asA);
  let l = await rpc(db, 'zeste_doc_liste', {}, asA);
  assert.equal(l[0].meta, 'META2'); assert.equal(l[0].vignette, 'VIG');       // aperçu gardé
  await rpc(db, 'zeste_doc_modifier', { p_id: ID1, p_meta: 'META3', p_vignette: 'VIG2' }, asA);
  assert.equal((await rpc(db, 'zeste_doc_liste', {}, asA))[0].vignette, 'VIG2');
  await rpc(db, 'zeste_doc_supprimer', { p_id: ID1 }, asA);
  assert.deepEqual(await rpc(db, 'zeste_doc_liste', {}, asA), []);
  assert.equal((await db.query(`select count(*)::int n from zeste.document_blocs`)).rows[0].n, 0);
  await refuse(rpc(db, 'zeste_doc_supprimer', { p_id: ID1 }, asA), /introuvable/);
});

test('étanchéité : un autre compte, un visiteur et l\'accès direct aux tables sont refusés', async () => {
  const db = await base(); await coffre(db); await coffre(db, asB);
  await envoyer(db, ID1, 500);
  assert.deepEqual(await rpc(db, 'zeste_doc_liste', {}, asB), []);
  await refuse(rpc(db, 'zeste_doc_bloc_lire', { p_id: ID1, p_n: 0 }, asB), /introuvable/);
  await refuse(rpc(db, 'zeste_doc_modifier', { p_id: ID1, p_meta: 'PIRATE' }, asB), /introuvable/);
  await refuse(rpc(db, 'zeste_doc_supprimer', { p_id: ID1 }, asB), /introuvable/);
  await refuse(rpc(db, 'zeste_doc_bloc_ecrire', { p_id: ID1, p_n: 0, p_data: b64(5) }, asB), /introuvable/);
  await refuse(rpc(db, 'zeste_doc_creer', { p: { id: ID1, meta: 'M', taille: 10, blocs: 1 } }, asB), /déjà utilisé/);
  assert.equal((await rpc(db, 'zeste_doc_coffre_lire', {}, asB)).coffre.cle, CLE);     // chacun son coffre
  for (const f of ['zeste_doc_liste', 'zeste_doc_coffre_lire']) await refuse(rpc(db, f, {}, anon), /permission denied/);
  await refuse(rpc(db, 'zeste_doc_bloc_lire', { p_id: ID1, p_n: 0 }, anon), /permission denied/);
  await refuse(rpc(db, 'zeste_doc_supprimer', { p_id: ID1 }, anon), /permission denied/);
  for (const t of ['documents', 'document_blocs', 'doc_coffre'])
    for (const qui of [asA, anon]) await refuse(comme(db, qui, `select * from zeste.${t}`), /permission denied/);
  assert.equal((await rpc(db, 'zeste_doc_liste', {}, asA)).length, 1);
});

test('compte supprimé : ses documents partent avec lui', async () => {
  const db = await base(); await coffre(db); await envoyer(db, ID1, 500);
  await db.query(`delete from auth.users where id = $1`, [A]);
  assert.equal(Number((await db.query(`select (select count(*) from zeste.documents) + (select count(*) from zeste.document_blocs) + (select count(*) from zeste.doc_coffre) as n`)).rows[0].n), 0);
});
