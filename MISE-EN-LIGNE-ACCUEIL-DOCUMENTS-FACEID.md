# Mise en ligne — Accueil, dictée, Mes documents, Face ID (préparé le 05/12/2026, NON publié)

Branches : Zeste `accueil-faceid-documents`, VALORA `faceid`. Rien n'est appliqué en production.
À lancer par Claude, après le GO de David, **une seule conversation à la fois sur la base**.

## Ordre (chaque étape est sans effet sur l'appli en ligne tant que la suivante n'est pas faite)
1. **Sauvegarde** : `bash outils/sauvegarde-zeste.sh` puis `node outils/verifier-sauvegarde.mjs`.
2. **Base**, sous verrou de déploiement, en une transaction : `sql/zeste-documents.sql` puis `sql/zeste-passkey.sql`
   (créations seulement : 6 tables neuves, fonctions `zeste_doc_*` et `zeste_passkey_*` ; aucune table existante touchée).
   Contrôle : `select grantee, routine_name from information_schema.routine_privileges where routine_name like 'zeste_passkey_%' and grantee in ('anon','authenticated','PUBLIC')` → 0 ligne ;
   idem `zeste_doc_%` pour `anon` et `PUBLIC` → 0 ligne.
3. **Fonction** : `bash outils/deployer-fonctions.sh production zeste-passkey` (aucun redémarrage ; nouvelle fonction = prise tout de suite).
   Contrôle sans compte : `connexion-options` avec l'en-tête `Origin: https://davidbouaziz89-crypto.github.io` → 200 ; sans `Origin` → 403.
4. **Zeste** : fusion de `accueil-faceid-documents` dans `main` + push (GitHub Pages ; cache `zeste-v5`). Vérifier que
   `…/zeste/vendor/pdfjs/pdf.min.mjs` répond bien en `text/javascript`.
5. **VALORA** : fusion de `faceid` dans `main` + push (cache `valora-v4`).
6. **Essai de David sur l'iPhone** (voir plus bas).

## Retour arrière
- Applis : revenir au commit précédent de `main` (les tables et la fonction peuvent rester, inutilisées).
- Fonction : `bash outils/deployer-fonctions.sh retour production <dossier de sauvegarde affiché à l'étape 3>`.
- Base : `sql/zeste-passkey-retour.sql` (sans perte : les mots de passe marchent toujours) ;
  `sql/zeste-documents-retour.sql` **supprime les documents** → seulement avec l'accord de David.

## À vérifier sur le vrai iPhone (impossible à simuler)
- Face ID dans Safari ET dans l'appli installée sur l'écran d'accueil (Zeste puis VALORA) : activer, se déconnecter, se reconnecter.
- Dictée : dans Safari, puis dans l'appli installée (si le micro de l'appli ne répond pas, le message renvoie au micro du clavier).
- Documents : « Scanner » (appareil photo, 2 pages), photothèque, import depuis Fichiers, partage, téléchargement.
- Première vraie session Face ID : vérifier que GoTrue accepte `generate_link` + `verify` derrière Kong (testé seulement contre un faux serveur d'authentification).

## Journal — mise en ligne du 05/12/2026 (GO de David)

- Sauvegardes : serveur `~/sauvegardes/zeste-20261205-214719` (rechargée et identique, copie sur le Mac) et `~/sauvegardes/valora-20261205-214741`.
- Base (sous verrou, une transaction, essai à blanc d'abord) : 6 tables et 17 fonctions créées ; aucune fonction `zeste_passkey_*` ouverte à anon/authenticated/PUBLIC, aucune `zeste_doc_*` ouverte à anon/PUBLIC ; RLS partout, aucun droit direct sur les tables.
- Fonction `zeste-passkey` installée sans redémarrage (sauvegarde `.sauvegardes-zeste/20261205-225020`, elle n'existait pas) : 200 avec l'origine github.io, 403 sans origine ou origine étrangère, 401 sans session.
- Zeste `main` = afa8533 (étiquette de retour `zeste-avant-accueil-faceid` = 066d240), cache `zeste-v5` ; VALORA `main` = 5ca1039 (étiquette `valora-avant-faceid` = 7de942f), cache `valora-v4`. En ligne vers 21:51 UTC.
- Contrôles après publication : pages en ligne identiques au dépôt, pdf.js servi en `text/javascript`, les deux applis chargées en simulateur iPhone sans erreur, appels documents refusés en anonyme, service de connexion par mot de passe répondant normalement (code de connexion inchangé), données de Zeste et de VALORA identiques aux empreintes de la sauvegarde.
- Reste à David : essais sur iPhone (Face ID réel, dictée, photo et scan, documents).
