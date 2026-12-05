// Zeste 🍋 / VALORA — Edge function « zeste-passkey » : connexion par Face ID (passkey WebAuthn).
//
// Le serveur d'authentification ne connecte pas par passkey dans notre configuration :
// cette fonction vérifie WebAuthn elle-même (WebCrypto uniquement, aucune dépendance),
// puis ouvre une session GoTrue pour le compte propriétaire de la clé.
//
// POST JSON { action, appli, … } — appli : 'zeste' ou 'valora'. Binaires en base64url sans remplissage.
//   inscription-options (jeton)  → { ok, options }            à passer à navigator.credentials.create
//   inscription         (jeton)  → { ok, id }                 { id, clientDataJSON, attestationObject, appareil? }
//   connexion-options   (public) → { ok, options }            { id? } à passer à navigator.credentials.get
//   connexion           (public) → { ok, access_token, refresh_token, expires_in }
//                                                             { id, clientDataJSON, authenticatorData, signature }
//   liste               (jeton)  → { ok, cles:[{ id, appareil, cree, dernier_usage }] }
//   supprimer           (jeton)  → { ok, n }                  { id? } : une clé, ou toutes celles de l'appli
// Refus : { ok:false, erreur:'<code>', message:'<phrase>' } avec un statut HTTP adapté.
//
// Sécurité :
//  - défi de 32 octets, en base, 5 minutes, USAGE UNIQUE (supprimé à la première tentative,
//    même refusée), lié au type, à l'appli et, pour l'inscription, au compte ;
//  - origine du navigateur dans la liste autorisée ; rpId = nom d'hôte de cette origine ;
//  - présence (UP) et vérification de l'utilisateur (UV = Face ID) obligatoires ;
//  - clé retrouvée par identifiant ET appli ; signature ECDSA P-256 / SHA-256 ; compteur ;
//  - la session est fabriquée côté serveur (lien magique généré avec la clé de service puis
//    vérifié aussitôt) : le jeton à usage unique ne sort JAMAIS vers le navigateur ;
//  - les refus de connexion sont volontairement identiques (on ne révèle pas si une clé existe).
// FUNCTIONS_VERIFY_JWT=false côté serveur : la fonction contrôle elle-même le jeton quand il en faut un.
//
// Base : sql/zeste-passkey.sql (fonctions zeste_passkey_*, réservées à service_role).
// Testé hors Deno par tests/passkey/edge.test.mjs (la logique est dans traiter()).

export type Env = { SUPABASE_URL: string; ANON_KEY: string; SERVICE_KEY: string; ORIGINES?: string[] };
type Fetch = typeof fetch;

export const ORIGINES_DEFAUT = ["https://davidbouaziz89-crypto.github.io"];
export const APPLIS: Record<string, string> = { zeste: "Zeste", valora: "VALORA" };
export const DELAI_MS = 60_000;      // délai laissé au navigateur pour Face ID
export const MAX_CLES = 10;          // par (compte, appli) — même plafond que la base
const UP = 0x01, UV = 0x04, AT = 0x40, ED = 0x80; // drapeaux d'authenticatorData

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

// Refus métier : renvoyé tel quel au navigateur (toute autre erreur = 500 « serveur »).
class Refus extends Error {
  code: string; statut: number;
  constructor(code: string, statut: number, message: string) { super(message); this.code = code; this.statut = statut; }
}
const requeteInvalide = (quoi: string) => new Refus("requete", 400, `Demande invalide (${quoi}).`);
const verificationRefusee = (quoi: string) => new Refus("verification", 400, `Face ID n'a pas pu être vérifié (${quoi}).`);
const REFUS_CONNEXION = () => new Refus("refus", 401, "Connexion par Face ID refusée. Recommencez, ou connectez-vous autrement.");

// ---------- Outils binaires ----------
const te = new TextEncoder();
export function b64u(o: Uint8Array): string {
  let s = "";
  for (const x of o) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
// base64url strict (sans remplissage) → octets ; null si invalide ou trop long
export function deb64u(s: unknown, maxCaracteres: number): Uint8Array | null {
  if (typeof s !== "string" || !s.length || s.length > maxCaracteres || !/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
    const o = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i);
    return o;
  } catch { return null; }
}
async function sha256(o: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", o as BufferSource));
}
function egaux(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
function alea(n: number): Uint8Array {
  const o = new Uint8Array(n);
  crypto.getRandomValues(o);
  return o;
}

/* Petit décodeur CBOR (RFC 8949), suffisant pour attestationObject et la clé COSE :
   entiers, octets, textes, tableaux, tables (→ Map), étiquettes (ignorées), valeurs simples.
   Longueurs indéfinies refusées. Renvoie [valeur, position suivante]. */
export function cbor(o: Uint8Array, debut = 0, profondeur = 0): [unknown, number] {
  if (profondeur > 8) throw verificationRefusee("données trop imbriquées");
  let pos = debut;
  const lire = (n: number) => {
    if (n < 0 || pos + n > o.length) throw verificationRefusee("données tronquées");
    const v = o.subarray(pos, pos + n);
    pos += n;
    return v;
  };
  const tete = lire(1)[0], majeur = tete >> 5, info = tete & 31;
  let n = info;
  if (info >= 24) {
    if (info > 27) throw verificationRefusee("format CBOR non géré");
    n = 0;
    for (const x of lire(1 << (info - 24))) n = n * 256 + x;
    if (!Number.isSafeInteger(n)) throw verificationRefusee("nombre CBOR trop grand");
  }
  switch (majeur) {
    case 0: return [n, pos];
    case 1: return [-1 - n, pos];
    case 2: return [lire(n).slice(), pos];
    case 3: return [new TextDecoder("utf-8", { fatal: true }).decode(lire(n)), pos];
    case 4: {
      const t: unknown[] = [];
      for (let i = 0; i < n; i++) { const [v, p] = cbor(o, pos, profondeur + 1); t.push(v); pos = p; }
      return [t, pos];
    }
    case 5: {
      const m = new Map<unknown, unknown>();
      for (let i = 0; i < n; i++) {
        const [k, p] = cbor(o, pos, profondeur + 1);
        const [v, q] = cbor(o, p, profondeur + 1);
        m.set(k, v); pos = q;
      }
      return [m, pos];
    }
    case 6: return cbor(o, pos, profondeur + 1);       // étiquette : on garde la valeur
    default:                                           // 7 : valeurs simples et flottants (non utilisés)
      return [info === 20 ? false : info === 21 ? true : null, pos];
  }
}

type AuthData = { rpIdHash: Uint8Array; drapeaux: number; compteur: number; credId?: Uint8Array; cose?: unknown };
/* authenticatorData : sha256(rpId) (32) | drapeaux (1) | compteur (4, gros-boutiste)
   puis, si le drapeau AT est levé : aaguid (16) | longueur (2) | credentialId | clé COSE (CBOR) ;
   puis, si ED : extensions (CBOR). Rien d'autre n'est toléré après. */
export function lireAuthData(a: Uint8Array): AuthData {
  if (a.length < 37) throw verificationRefusee("données de l'appareil trop courtes");
  const r: AuthData = {
    rpIdHash: a.subarray(0, 32), drapeaux: a[32],
    compteur: new DataView(a.buffer, a.byteOffset, a.byteLength).getUint32(33),
  };
  let pos = 37;
  if (r.drapeaux & AT) {
    if (a.length < 55) throw verificationRefusee("données de l'appareil tronquées");
    const lg = (a[53] << 8) | a[54];
    if (lg < 1 || lg > 1023 || 55 + lg > a.length) throw verificationRefusee("identifiant de clé invalide");
    r.credId = a.slice(55, 55 + lg);
    [r.cose, pos] = cbor(a, 55 + lg);
  }
  if (r.drapeaux & ED) [, pos] = cbor(a, pos);
  if (pos !== a.length) throw verificationRefusee("données de l'appareil inattendues");
  return r;
}

type Jwk = { kty: "EC"; crv: "P-256"; x: string; y: string };
// Clé COSE → JWK : uniquement EC2 (kty 2), ES256 (alg -7), courbe P-256 (crv 1)
export function jwkDepuisCose(cose: unknown): Jwk {
  if (!(cose instanceof Map)) throw verificationRefusee("clé illisible");
  const x = cose.get(-2), y = cose.get(-3);
  if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1
    || !(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) {
    throw verificationRefusee("type de clé non accepté");
  }
  return { kty: "EC", crv: "P-256", x: b64u(x), y: b64u(y) };
}
// importKey refuse un point qui n'est pas sur la courbe
async function importerCle(jwk: Jwk): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch { throw verificationRefusee("clé invalide"); }
}

// Signature ECDSA au format DER (SEQUENCE de deux INTEGER) → format brut r||s (64 octets) ; null si invalide
export function signatureBrute(der: Uint8Array): Uint8Array | null {
  let pos = 0;
  const longueur = (): number => {
    if (pos >= der.length) return -1;
    const l = der[pos++];
    if (l < 0x80) return l;
    if (l !== 0x81 || pos >= der.length) return -1;
    return der[pos++];
  };
  const entier = (): Uint8Array | null => {
    if (der[pos++] !== 0x02) return null;
    const l = longueur();
    if (l < 1 || pos + l > der.length) return null;
    let v = der.subarray(pos, pos + l);
    pos += l;
    if (v[0] & 0x80) return null;                       // négatif
    while (v.length > 1 && v[0] === 0) v = v.subarray(1);
    if (v.length > 32) return null;
    const o = new Uint8Array(32);
    o.set(v, 32 - v.length);
    return o;
  };
  if (der.length < 8 || der[pos++] !== 0x30) return null;
  const l = longueur();
  if (l < 0 || pos + l !== der.length) return null;
  const r = entier();
  const s = r && entier();
  if (!r || !s || pos !== der.length) return null;
  const brut = new Uint8Array(64);
  brut.set(r, 0); brut.set(s, 32);
  return brut;
}

type ClientData = { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
function lireClientData(o: Uint8Array): ClientData {
  try {
    const j = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(o));
    if (j && typeof j === "object" && !Array.isArray(j)) return j as ClientData;
  } catch { /* refus ci-dessous */ }
  throw verificationRefusee("réponse du navigateur illisible");
}

// Origine autorisée → son nom d'hôte (= rpId) ; null sinon
function rpDepuisOrigine(origine: unknown, autorisees: string[]): string | null {
  if (typeof origine !== "string" || !autorisees.includes(origine)) return null;
  try { return new URL(origine).hostname; } catch { return null; }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFI = /^[A-Za-z0-9_-]{43}$/;

export async function traiter(req: Request, env: Env, f: Fetch = fetch, maintenant = Date.now()): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, erreur: "methode", message: "Méthode non autorisée." }, 405);

  let action = "";
  try {
    let corps: Record<string, unknown>;
    try {
      const texte = await req.text();
      if (texte.length > 60_000) throw 0;
      corps = JSON.parse(texte);
      if (!corps || typeof corps !== "object" || Array.isArray(corps)) throw 0;
    } catch { throw requeteInvalide("format"); }
    action = String(corps.action ?? "");
    const appli = String(corps.appli ?? "");
    if (!["inscription-options", "inscription", "connexion-options", "connexion", "liste", "supprimer"].includes(action)) {
      throw new Refus("action", 400, "Action inconnue.");
    }
    if (!Object.prototype.hasOwnProperty.call(APPLIS, appli)) throw new Refus("appli", 400, "Application inconnue.");
    const origines = env.ORIGINES && env.ORIGINES.length ? env.ORIGINES : ORIGINES_DEFAUT;
    const iso = new Date(maintenant).toISOString();

    // appels à la base : toujours avec la clé de service (les fonctions sont fermées à tout autre rôle)
    const rpc = async (nom: string, args: unknown) => {
      const r = await f(`${env.SUPABASE_URL}/rest/v1/rpc/${nom}`, {
        method: "POST",
        headers: { apikey: env.SERVICE_KEY, Authorization: `Bearer ${env.SERVICE_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      if (!r.ok) throw new Error(`${nom} : HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
      const t = await r.text();
      return t ? JSON.parse(t) : null;
    };

    // compte connecté (jeton de session vérifié par le serveur d'authentification)
    const utilisateur = async (): Promise<{ id: string; email: string }> => {
      const refus = new Refus("connexion_requise", 401, "Connectez-vous d'abord.");
      const jeton = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (!jeton || jeton === env.ANON_KEY || jeton === env.SERVICE_KEY) throw refus;
      const r = await f(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.ANON_KEY, Authorization: `Bearer ${jeton}` } });
      if (!r.ok) throw refus;
      const u = await r.json().catch(() => null);
      if (!u || typeof u.id !== "string" || !UUID.test(u.id)) throw refus;
      return { id: u.id.toLowerCase(), email: typeof u.email === "string" ? u.email.trim() : "" };
    };

    // origine de la page (en-tête Origin) pour les demandes d'options
    const rpDeLaRequete = (): string => {
      const rp = rpDepuisOrigine(req.headers.get("origin"), origines);
      if (!rp) throw new Refus("origine", 403, "Cette page n'est pas autorisée à utiliser Face ID.");
      return rp;
    };

    const creerDefi = async (p: Record<string, unknown>) => {
      const defi = b64u(alea(32));
      const r = await rpc("zeste_passkey_defi_creer", { p: { ...p, appli, defi, maintenant: iso } });
      if (!r?.ok) throw new Error("création du défi refusée : " + String(r?.erreur));
      return { defi, poignee: r.poignee as string | null, cles: (Array.isArray(r.cles) ? r.cles : []) as string[] };
    };
    const consommerDefi = async (defi: unknown, type: string, uid: string | null): Promise<boolean> => {
      if (typeof defi !== "string" || !DEFI.test(defi)) return false;
      return await rpc("zeste_passkey_defi_consommer", { p_defi: defi, p_type: type, p_appli: appli, p_uid: uid, p_maintenant: iso }) === true;
    };

    // ============ Enregistrer Face ID (compte connecté) ============
    if (action === "inscription-options") {
      const u = await utilisateur();
      if (!u.email) throw new Refus("compte", 400, "Ce compte n'a pas d'adresse e-mail : Face ID ne peut pas y être associé.");
      const rp = rpDeLaRequete();
      const d = await creerDefi({ type: "inscription", uid: u.id, poignee: b64u(alea(16)) });
      if (!d.poignee) throw new Error("poignée absente");
      if (d.cles.length >= MAX_CLES) {
        throw new Refus("plafond", 409, `Ce compte a déjà ${MAX_CLES} appareils enregistrés : supprimez-en un d'abord.`);
      }
      return json({
        ok: true,
        options: {
          challenge: d.defi,
          rp: { id: rp, name: APPLIS[appli] },
          user: { id: d.poignee, name: u.email, displayName: APPLIS[appli] },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          timeout: DELAI_MS,
          attestation: "none",
          authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "preferred", userVerification: "required" },
          excludeCredentials: d.cles.map((id) => ({ type: "public-key", id })),
        },
      });
    }

    if (action === "inscription") {
      const u = await utilisateur();
      const id = typeof corps.id === "string" && deb64u(corps.id, 1400) ? corps.id : null;
      const cdj = deb64u(corps.clientDataJSON, 8000), att = deb64u(corps.attestationObject, 24000);
      if (!id || !cdj || !att) throw requeteInvalide("champs manquants");
      const cd = lireClientData(cdj);
      // le défi est consommé AVANT tout autre contrôle : une tentative, réussie ou non, le brûle
      if (!await consommerDefi(cd.challenge, "inscription", u.id)) {
        throw new Refus("defi", 400, "Demande expirée ou déjà utilisée : recommencez l'activation de Face ID.");
      }
      if (cd.type !== "webauthn.create") throw verificationRefusee("type de réponse");
      const rp = rpDepuisOrigine(cd.origin, origines);
      if (!rp || cd.crossOrigin === true) throw new Refus("origine", 403, "Cette page n'est pas autorisée à utiliser Face ID.");
      const [objet, fin] = cbor(att);
      const brut = objet instanceof Map ? objet.get("authData") : null;
      if (!(brut instanceof Uint8Array) || fin !== att.length) throw verificationRefusee("attestation illisible");
      const a = lireAuthData(brut);   // attestation « none » : fmt et attStmt sont ignorés
      if (!egaux(a.rpIdHash, await sha256(te.encode(rp)))) throw verificationRefusee("site inattendu");
      if (!(a.drapeaux & UP)) throw verificationRefusee("présence non confirmée");
      if (!(a.drapeaux & UV)) throw verificationRefusee("Face ID non confirmé");
      if (!(a.drapeaux & AT) || !a.credId) throw verificationRefusee("clé absente");
      if (b64u(a.credId) !== id) throw verificationRefusee("identifiant de clé incohérent");
      const cle = jwkDepuisCose(a.cose);
      await importerCle(cle);
      const appareil = String(corps.appareil ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || null;
      const r = await rpc("zeste_passkey_enregistrer", { p: { uid: u.id, appli, cred_id: id, cle, compteur: a.compteur, appareil, maintenant: iso } });
      if (!r?.ok) {
        if (r?.erreur === "existe") throw new Refus("deja_enregistree", 409, "Cet appareil est déjà enregistré.");
        if (r?.erreur === "plafond") throw new Refus("plafond", 409, `Ce compte a déjà ${MAX_CLES} appareils enregistrés : supprimez-en un d'abord.`);
        throw new Error("enregistrement refusé : " + String(r?.erreur));
      }
      return json({ ok: true, id });
    }

    // ============ Se connecter avec Face ID (public) ============
    if (action === "connexion-options") {
      const rp = rpDeLaRequete();
      let id: string | null = null;
      if (corps.id != null && corps.id !== "") {
        if (typeof corps.id !== "string" || !deb64u(corps.id, 1400)) throw requeteInvalide("identifiant");
        id = corps.id;   // repris tel quel, sans regarder s'il existe
      }
      const d = await creerDefi({ type: "connexion" });
      return json({
        ok: true,
        options: {
          challenge: d.defi, rpId: rp, timeout: DELAI_MS, userVerification: "required",
          allowCredentials: id ? [{ type: "public-key", id }] : [],
        },
      });
    }

    if (action === "connexion") {
      const id = typeof corps.id === "string" && deb64u(corps.id, 1400) ? corps.id : null;
      const cdj = deb64u(corps.clientDataJSON, 8000), ad = deb64u(corps.authenticatorData, 4000), sig = deb64u(corps.signature, 200);
      if (!id || !cdj || !ad || !sig) throw requeteInvalide("champs manquants");
      const cd = lireClientData(cdj);
      if (!await consommerDefi(cd.challenge, "connexion", null)) throw REFUS_CONNEXION();
      if (cd.type !== "webauthn.get" || cd.crossOrigin === true) throw REFUS_CONNEXION();
      const rp = rpDepuisOrigine(cd.origin, origines);
      if (!rp) throw REFUS_CONNEXION();
      const a = lireAuthData(ad);
      if (!egaux(a.rpIdHash, await sha256(te.encode(rp)))) throw REFUS_CONNEXION();
      if (!(a.drapeaux & UP) || !(a.drapeaux & UV)) throw REFUS_CONNEXION();
      const k = await rpc("zeste_passkey_lire", { p_id: id, p_appli: appli });
      if (!k || typeof k.uid !== "string" || !k.cle) throw REFUS_CONNEXION();
      const brute = signatureBrute(sig);
      if (!brute) throw REFUS_CONNEXION();
      const hache = await sha256(cdj);
      const signe = new Uint8Array(ad.length + hache.length);
      signe.set(ad, 0); signe.set(hache, ad.length);
      const cle = await importerCle(k.cle as Jwk);
      if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, cle, brute as BufferSource, signe as BufferSource)) throw REFUS_CONNEXION();
      // compteur contrôlé et mis à jour en une seule instruction (clé clonée → refus)
      if (await rpc("zeste_passkey_utilisee", { p_id: id, p_appli: appli, p_compteur: a.compteur, p_maintenant: iso }) !== true) throw REFUS_CONNEXION();
      const email = typeof k.email === "string" ? k.email.trim() : "";
      if (!email) throw REFUS_CONNEXION();
      return json({ ok: true, ...(await ouvrirSession(env, f, String(k.uid).toLowerCase(), email)) });
    }

    // ============ Gérer ses appareils (compte connecté) ============
    if (action === "liste") {
      const u = await utilisateur();
      return json({ ok: true, cles: (await rpc("zeste_passkey_liste", { p_uid: u.id, p_appli: appli })) || [] });
    }

    // supprimer
    const u = await utilisateur();
    let id: string | null = null;
    if (corps.id != null && corps.id !== "") {
      if (typeof corps.id !== "string" || !deb64u(corps.id, 1400)) throw requeteInvalide("identifiant");
      id = corps.id;
    }
    const n = await rpc("zeste_passkey_supprimer", { p_uid: u.id, p_appli: appli, p_id: id });
    return json({ ok: true, n: Number(n) || 0 });
  } catch (e) {
    if (e instanceof Refus) {
      // connexion : tout refus de vérification est rendu identique (ne rien révéler sur les clés)
      const r = action === "connexion" && !["requete", "session", "refus"].includes(e.code) ? REFUS_CONNEXION() : e;
      return json({ ok: false, erreur: r.code, message: r.message }, r.statut);
    }
    console.error("zeste-passkey", action, e);
    return json({ ok: false, erreur: "serveur", message: "Service momentanément indisponible. Réessayez dans un instant." }, 500);
  }
}

/* Session GoTrue pour le compte uid, sans mot de passe et sans e-mail envoyé :
   1. POST /auth/v1/admin/generate_link (clé de service) { type:'magiclink', email } → hashed_token ;
   2. POST /auth/v1/verify (clé anon) { type:'magiclink', token_hash } → access_token, refresh_token.
   Le jeton à usage unique reste ici. Le compte renvoyé par GoTrue doit être celui de la clé :
   si l'e-mail était inconnu, generate_link créerait un NOUVEAU compte — on refuse alors. */
async function ouvrirSession(env: Env, f: Fetch, uid: string, email: string) {
  const echec = (quoi: string) => {
    console.error("zeste-passkey session", quoi);
    return new Refus("session", 502, "Face ID est reconnu, mais la session n'a pas pu être ouverte. Réessayez dans un instant.");
  };
  const g = await f(`${env.SUPABASE_URL}/auth/v1/admin/generate_link`, {
    method: "POST",
    headers: { apikey: env.SERVICE_KEY, Authorization: `Bearer ${env.SERVICE_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ type: "magiclink", email }),
  });
  if (!g.ok) throw echec(`generate_link HTTP ${g.status}`);
  const lien = await g.json().catch(() => null);
  if (!lien || typeof lien.hashed_token !== "string" || !lien.hashed_token) throw echec("generate_link sans hashed_token");
  if (String(lien.id ?? "").toLowerCase() !== uid) throw echec("generate_link : autre compte");
  const v = await f(`${env.SUPABASE_URL}/auth/v1/verify`, {
    method: "POST",
    headers: { apikey: env.ANON_KEY, Authorization: `Bearer ${env.ANON_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ type: "magiclink", token_hash: lien.hashed_token }),
  });
  if (!v.ok) throw echec(`verify HTTP ${v.status}`);
  const s = await v.json().catch(() => null);
  if (!s || typeof s.access_token !== "string" || !s.access_token || typeof s.refresh_token !== "string" || !s.refresh_token) {
    throw echec("verify sans jetons");
  }
  if (String(s.user?.id ?? "").toLowerCase() !== uid) throw echec("verify : autre compte");
  return { access_token: s.access_token as string, refresh_token: s.refresh_token as string, expires_in: Number(s.expires_in) || undefined };
}

// @ts-ignore — Deno n'existe que dans le runtime des edge functions
if (typeof Deno !== "undefined") {
  // @ts-ignore
  const origines = String(Deno.env.get("PASSKEY_ORIGINES") || "").split(",").map((s: string) => s.trim()).filter(Boolean);
  // @ts-ignore
  const env: Env = { SUPABASE_URL: Deno.env.get("SUPABASE_URL")!, ANON_KEY: Deno.env.get("SUPABASE_ANON_KEY")!,
    // @ts-ignore
    SERVICE_KEY: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, ORIGINES: origines.length ? origines : undefined };
  // @ts-ignore
  Deno.serve((req: Request) => traiter(req, env));
}
