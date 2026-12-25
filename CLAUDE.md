# zeste — Tâches & Courses (PWA personnelle)

Application web **PWA** ultra simple et colorée, pensée pour **iPhone** :
tâches à faire, liste de courses, films à voir.

⚠️ **Séparation du 19/11/2026 — PUBLIÉE le 19/11/2026** (tag de retour : `zeste-avant-valora`) : les onglets **Prêts** et
**Or** sont transférés dans l'appli **VALORA** (`~/projects/valora`, son propre `CLAUDE.md`). Zeste ne les
affiche plus mais **garde les prêts dans sa sauvegarde** (`S.debts`, copie figée, jamais supprimée) ; les
fonctions de calcul des prêts restent dans `index.html` car la synchro (conflits, copies de secours) les lit.
Le **backend de l'Or reste dans ce dépôt et dans le schéma `zeste`** (`sql/zeste-or*.sql`, `zeste.or_*`,
`supabase/functions/zeste-or-cours`) : il est utilisé par VALORA. **Ne jamais le supprimer** en « nettoyant Zeste ».
Les tests `tests/or/calculs` et `catalogue` lisent l'écran Or dans `../valora/index.html` (`VALORA_INDEX`).
**Prêts figés côté serveur** (`sql/zeste-prets-figes.sql`, en production) : `zeste_save_mine_v2` refuse tout
enregistrement qui modifie `debts` — ne jamais retirer ce contrôle sans revenir aussi à l'ancien Zeste (retour : `-retour.sql`).
Dépôt : `github.com/davidbouaziz89-crypto/zeste`, branche `main`.

⚠️ **Ce n'est pas un logiciel du portail de gestion.** C'est une app perso,
indépendante de `gestion.proformationplus.fr`. Elle partage seulement le
**serveur Supabase**, dans son propre schéma `zeste`.

## Nature du projet

**Une seule page HTML autonome, sans étape de build.** `index.html` (~155 Ko)
embarque tout : style, logique, données de référence. Pas de bundler, pas de
framework, pas de `npm install`. Les librairies sont chargées **depuis un CDN**
(`supabase-js`, `ZXing` pour le code-barres).

**N'introduis jamais d'étape de compilation** — l'app est servie telle quelle.

| Fichier | Rôle |
|---|---|
| `index.html` | toute l'application |
| `sw.js` | service worker (hors-ligne + cache) |
| `manifest.json` | installation PWA (thème jaune `#ffd23f`) |
| `sql/zeste-setup.sql` | schéma `zeste` + fonctions RPC de partage |
| `sql/zeste-auth.sql`, `sql/zeste-push.sql` | authentification, notifications |
| `supabase/functions/zeste-push/index.ts` | edge function d'envoi des rappels push |
| `icon-192.png`, `icon-512.png`, `favicon-32.png`, `apple-touch-icon.png` | icônes |
| `GOOGLE-SETUP.md`, `PUSH-SETUP.md` | procédures d'installation |
| `sql/zeste-sync-v2.sql`, `sql/zeste-securite.sql`, `sql/zeste-or.sql` (+ `*-retour.sql`) | synchro à numéro de version, fermeture des accès anon, onglet Or — ordre et procédure : `MISE-EN-LIGNE.md` |
| `sql/zeste-or-catalogue.sql` (+ `-retour`) | catalogue de 81 pièces d'or vérifiées (pays, années, poids légaux, source) — DOIT rester identique à `OR_TYPES` d'`index.html` (test) ; procédure : `MISE-EN-LIGNE-OR-CATALOGUE.md` |
| `supabase/functions/zeste-or-cours/` | cours de l'or : **Swissquote** en source principale (cotation publique XAU/EUR, sans clé, cache 15 min), GoldAPI en secours seulement ; GoldAPI : clé dans le coffre Vault, secret `zeste_goldapi`, posée par la petite appli Mac `outils/cle-goldapi/` (`fabriquer-appli.sh TEST|PRODUCTION` → ~/Applications + alias Bureau ; David n'utilise jamais le Terminal ; quota de 300/mois commun : un seul environnement à la fois, `bascule-quota.sh`) — aucun redémarrage ; quota protégé) |
| onglet **🧹 Ménage** (`index.html`, bloc « MÉNAGE ») | listes de tâches pour la femme de ménage : `S.menage` (dans la sauvegarde synchronisée, aucune table), traduction FR→EN par `supabase/functions/zeste-menage-traduction` (Claude Haiku `claude-haiku-5-5`, clé `ANTHROPIC_API_KEY` du serveur — seule fonction Zeste sur Claude ; comptes connectés, même contrôle que `zeste-suggest`), PDF « Cleaning Tasks » via jsPDF (déjà chargé à la demande pour les cartons), partage natif / WhatsApp / SMS ; tests : `tests/menage/edge.test.mjs` ; faux traducteur dans `tests/essai/serveur-essai.mjs` (`/essai/traduction?panne=1`) |
| **Accueil** (`index.html`, bloc « ACCUEIL ») | grille d'icônes à la place de la barre d'onglets du bas (05/12/2026) : une entrée par rubrique dans `APPS`, `openTab(id, icône)` ouvre une rubrique, bouton « Accueil » flottant ; les boutons `.tab` restent dans la page (masqués) car le code y navigue encore |
| **Dictée** des tâches (`micStart`) | reconnaissance vocale du navigateur (`webkitSpeechRecognition`, fr-FR) ; si elle manque (appli installée sur iPhone possible) : repli sur le micro du clavier, jamais de promesse |
| **📁 Mes documents** (`index.html`, bloc « MES DOCUMENTS », `sql/zeste-documents.sql` + `-retour`) | coffre de documents **chiffrés sur l'appareil** (AES-GCM, clé maîtresse enveloppée par le « code des documents », PBKDF2 600 000) : le serveur ne voit ni fichier, ni nom, ni aperçu ; fichiers en base par blocs de 256 Kio (`zeste_doc_*`, comptes connectés, aucune adresse publique, aucun bucket) ; scan = photos réunies en PDF (jsPDF) ; aperçu PDF = pdf.js **embarqué** dans `vendor/pdfjs/` (pas de CDN) ; code perdu = documents perdus (voulu) ; tests : `tests/documents/sql.test.mjs` |
| **Face ID** (`index.html`, bloc « FACE ID », `supabase/functions/zeste-passkey/`, `sql/zeste-passkey.sql` + `-retour`) | passkey WebAuthn vérifiée par NOTRE fonction (GoTrue 2.189 a des routes passkey natives mais coupées : les activer = redémarrer l'auth commune), puis session par lien à usage unique consommé côté serveur ; sert Zeste ET VALORA (`appli`, clés séparées) ; origines autorisées : `PASSKEY_ORIGINES` (défaut github.io) ; défi demandé AVANT l'appui (Safari exige le geste) ; tests : `tests/passkey/edge.test.mjs` (authentificateur logiciel) ; procédure : `MISE-EN-LIGNE-ACCUEIL-DOCUMENTS-FACEID.md` |
| `outils/sauvegarde-zeste.sh`, `outils/verifier-sauvegarde.mjs` | sauvegarde du schéma `zeste` (lecture seule) et vérification par rechargement |
| `outils/controle-production.sh`, `outils/deployer-fonctions.sh` | contrôle de la production en lecture seule (avant/après mise en ligne) ; installation des fonctions serveur avec sauvegarde et retour — procédure : `MISE-EN-LIGNE.md` |
| branche `retour-securise` | retour arrière SANS rouvrir de faille : version du 02/11 (sans canal public) branchée sur la synchro v2 ; le verrou des anciennes versions reste |
| `tests/` | bancs de tests (voir « Vérifier son travail ») |

## Backend

Supabase **auto-hébergé** : `https://api.srv.proformationplus.fr`
(Hetzner 49.13.72.204, stack dans `/opt/supabase`), schéma **`zeste`**.

⚠️ **`PUSH-SETUP.md` est périmé sur un point** : il indique de déployer la
fonction avec `--project-ref lrslisyydbiejqzpsoxc`. Ce projet managé est une
**copie morte** depuis la migration du 11/08/2026. Tout déploiement se fait
**sur le serveur**. De même, le **MCP Supabase interroge le managé** : ne
l'utilise pas pour constater l'état réel. Pour voir la vraie base :

    ssh engco
    cd /opt/supabase && sudo docker compose exec -T db psql -U supabase_admin -d postgres

### Modèle de données — particularité importante

Le partage de foyer repose sur **une seule table** `zeste.spaces`, où **tout
l'état tient dans une colonne JSON** (`data jsonb`). Un foyer = une ligne.

**La table a la RLS activée SANS aucune policy pour `anon`** : c'est
**volontaire**, l'accès direct est impossible. Tout passe par **3 fonctions RPC
`security definer`** (`zeste_new_space`, etc.). La sécurité repose sur le fait
de **connaître le code du foyer** (un uuid).

→ N'ajoute **jamais** une policy `anon` sur `zeste.spaces` pour « débloquer »
quelque chose : ça ouvrirait les foyers de tout le monde. Passe par une
nouvelle fonction RPC.

## Services externes utilisés

- **Google Agenda** (OAuth, scope `calendar.events`) — ajout de tâches au calendrier
- **TMDB** — recherche de films/séries, affiches, bandes-annonces, plateformes
- **OpenFoodFacts** — scan de code-barres produit
- **Web Push (VAPID)** — rappels même app fermée, déclenchés par `pg_cron`

⚠️ Le **service worker ignore volontairement les requêtes externes** (TMDB,
YouTube, OpenFoodFacts) au lieu de les mettre en cache — c'est le correctif d'un
bug vécu. Ne le « répare » pas en cachant ces appels. **Si tu modifies `sw.js`,
incrémente le numéro de version du cache**, sinon les utilisateurs gardent
l'ancienne version.

## Conventions

- **Français partout** : interface, commentaires, messages de commit.
- Dates `JJ/MM/AAAA`. Ton volontairement **simple et coloré**, avec emoji.
- **Priorité iPhone** : gestion du clavier virtuel (variable `--kb`), fenêtres
  d'ajout façon iOS (contenu défilant, bouton fixé en pied), mode portrait.
- Toute chaîne visible reste en français, jamais d'anglais dans l'interface.

## Vérifier son travail

Avant de pousser :

```bash
~/.bun/bin/bun build index.html                     # syntaxe JS
node --test tests/or/calculs.test.mjs               # calculs de l'onglet Or (sans dépendance)
# bases locales jetables : pglite 0.5.9 installé HORS du dépôt, dossier passé dans PGLITE_DIR, lancer avec node
PGLITE_DIR=… node --test tests/or/sql.test.mjs tests/sync/serveur.test.mjs
PGLITE_DIR=… node --experimental-strip-types --test tests/or/edge.test.mjs
node --experimental-strip-types --test tests/menage/edge.test.mjs   # traduction Ménage (faux Claude)
PGLITE_DIR=… node --experimental-strip-types tests/essai/serveur-essai.mjs 8766   # appli complète en local, 2 appareils
```

Environnement de TEST isolé sur le serveur (base, auth, API à part, données fictives, non indexé) :
`~/zeste-test` → https://zeste-test.srv.proformationplus.fr (pas de temps réel ni de fonctions serveur).
`tests/sync/test-acces-reel.sh` y vérifie les refus d'accès entre deux comptes sur la vraie pile.

**Synchro = fusion automatique** (`index.html`, bloc « FUSION AUTOMATIQUE », 25/12/2026) : plus aucun écran de conflit. Fusion à trois
versions (dernier état commun gardé dans `zeste_base`, cet appareil, serveur), élément par élément puis champ par champ ; `save()` n'envoie
rien si rien n'a changé. Tout nouvel élément de `S` doit avoir un `id`. Tests : `node --test tests/sync/fusion.test.mjs` et
`tests/sync/deux-appareils.mjs` (vraie appli, Chrome + WebKit iPhone, serveur d'essai).

⚠️ La synchro n'utilise plus de canal temps réel (l'ancien canal `zeste-user-<uid>` était public) :
n'en réintroduis jamais un sans canal privé autorisé côté serveur.

Puis contrôle réel **sur iPhone** (c'est la cible) : installation PWA, clavier,
mode hors-ligne.

---

# Règles de travail — à respecter à chaque intervention

**Règle d'or : tu travailles UNIQUEMENT sur ce projet.** Tu ne touches à aucun
autre dossier ni à aucun autre logiciel de David, même si tu penses que ce
serait utile. Si le besoin déborde sur un autre projet, dis-le et arrête-toi.

## Autonomie maximale

**Tout ce que tu es capable de faire toi-même, fais-le, sans me le demander.**
Ne me demande pas de faire des choses que tu peux faire seul, et ne me demande
pas la permission pour des actions courantes et réversibles. Réserve tes
questions à **deux cas seulement** :

- **(a)** ce que **moi seul** peux faire (créer un compte, effectuer un
  paiement, obtenir une clé API, cliquer dans un service externe, faire un
  choix business) ;
- **(b)** les **validations déjà prévues dans ces règles** (proposer un plan
  avant une tâche non triviale, et ne rien supprimer / déployer / publier sans
  mon accord).

En dehors de ces deux cas, **agis directement au lieu de me demander**.

## Je suis débutant : explique-moi pas à pas

Quand il y a quelque chose que **je** dois faire moi-même, pars toujours du
principe que je suis **DÉBUTANT et non technique**. Explique-moi chaque étape,
dans l'ordre, très précisément, **sans jargon**. Donne-moi le maximum de
**liens directs** et dis-moi exactement où cliquer (« va sur ce lien, clique
ici, puis là »). Ne suppose jamais que je sais faire une manipulation
technique. Si je dois copier, choisir ou coller quelque chose, montre-moi
exactement **quoi** et **où**.

## Avant toute modification

- **Explore et comprends** le code concerné avant d'agir. Ne te base jamais sur
  une supposition : va vérifier dans le code réel.
- **Respecte la techno déjà en place** (langage, framework, base de données,
  gestionnaire de paquets). N'introduis **aucune** nouvelle technologie ni
  librairie sans demander d'abord.
- **S'il te manque une information** (un chemin, une intention, un nom), pose la
  question à David. **Ne devine pas.**

## Méthode obligatoire

- **Un seul objectif à la fois**, par **petites étapes vérifiables**.
- Pour toute tâche non triviale : **propose d'abord un plan**, attends la
  validation de David, **ensuite seulement tu codes**.
- **Teste après chaque étape** et dis précisément **comment vérifier** le
  résultat.

## Interdits (sauf accord explicite de David)

- Ne **supprime**, ne **renomme**, n'**écrase** aucun fichier sans demander.
- Ne **réécris pas** de grandes portions de code qui fonctionnent déjà.
- Ne crée **pas de doublon** : vérifie si la chose existe déjà et réutilise-la.
- Ne modifie **que ce qui est strictement nécessaire** à la demande. Ne touche à
  rien en dehors du périmètre demandé.
- Ne change **pas** la configuration, les variables d'environnement, les ports
  ni la base de données sans prévenir et expliquer pourquoi.

## Sécurité et sauvegarde

- Avant un changement important, assure-toi que l'état actuel est **bien
  sauvegardé sur git** (commit), pour qu'on puisse revenir en arrière.
- Ne **déploie / ne publie rien** sans l'accord de David.
- Ne touche pas aux **secrets et clés** (fichiers `.env`), et ne les affiche
  jamais.

## En cas de problème

- Si quelque chose casse, **explique la cause réelle** dans le code, ne la
  contourne pas, **corrige proprement**. Assume l'erreur au lieu de la rejeter.

## À la fin de chaque intervention

- Fais un **récapitulatif simple** : ce que tu as changé, dans quels fichiers,
  pourquoi, comment le tester, et ce qu'il reste à faire.

## Exécution des tâches techniques — David n'est pas technique

David ne sait pas / ne peut pas utiliser le terminal (Git Bash, commandes SQL, ouverture de fichiers de préviz).

**RÈGLE :** si une étape peut être exécutée par TOI (Claude Code) — exécuter un `.sql` sur le serveur, lancer une commande, un `git`, un build, générer un aperçu — tu la **FAIS toi-même**. Tu ne demandes **JAMAIS** à David de taper quoi que ce soit dans un terminal.

**Sécurité conservée :** avant une modification de base ou une publication, tu expliques et tu attends son « go » ; après un `.sql`, tu **VÉRIFIES** qu'il est appliqué et tu le confirmes simplement ; tu ne publies rien sans son accord.

**David décide (oui/non), TOI tu exécutes.**
