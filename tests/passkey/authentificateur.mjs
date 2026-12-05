// Authentificateur WebAuthn LOGICIEL pour les tests (remplace Face ID) : clé P-256 WebCrypto,
// authenticatorData, attestationObject CBOR « none », signature ECDSA au format DER.
// Aucune dépendance. Réutilisable par les tests de l'edge function et par ceux du navigateur.
//
//   const a = new Authentificateur();                       // { uv, up, pasCompteur }
//   const r = await a.creer(options, origine);              // → { id, clientDataJSON, attestationObject, poignee }
//   const s = await a.signer(options, origine);             // → { id, clientDataJSON, authenticatorData, signature, userHandle }
// `options` = ce que renvoie l'edge function (binaires en base64url). Tous les retours sont en base64url.
// Le dernier argument (`s`) force une anomalie pour tester un refus : voir chaque méthode.

const te = new TextEncoder();
export const b64u = (o) => Buffer.from(o).toString('base64url');
export const deb64u = (s) => new Uint8Array(Buffer.from(String(s), 'base64url'));
export const sha256 = async (o) => new Uint8Array(await crypto.subtle.digest('SHA-256', o));
export function concat(...parts){
  const o = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { o.set(p, i); i += p.length; }
  return o;
}
export const DRAPEAUX = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40, ED: 0x80 };

// Encodeur CBOR minimal : entiers, octets, textes, tableaux, Map, objets simples (clés texte)
export function cbor(v){
  const tete = (majeur, n) => {
    if (n < 24) return Uint8Array.of(majeur << 5 | n);
    if (n < 256) return Uint8Array.of(majeur << 5 | 24, n);
    if (n < 65536) return Uint8Array.of(majeur << 5 | 25, n >> 8, n & 255);
    return Uint8Array.of(majeur << 5 | 26, n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255);
  };
  if (typeof v === 'number') return v >= 0 ? tete(0, v) : tete(1, -1 - v);
  if (v instanceof Uint8Array) return concat(tete(2, v.length), v);
  if (typeof v === 'string') { const o = te.encode(v); return concat(tete(3, o.length), o); }
  if (Array.isArray(v)) return concat(tete(4, v.length), ...v.map(cbor));
  const paires = v instanceof Map ? [...v] : Object.entries(v);
  return concat(tete(5, paires.length), ...paires.flatMap(([k, x]) => [cbor(k), cbor(x)]));
}

// Signature brute r||s (64 octets, format WebCrypto) → DER (format WebAuthn)
export function versDER(brute){
  const entier = (o) => {
    let i = 0;
    while (i < o.length - 1 && o[i] === 0) i++;
    let v = o.subarray(i);
    if (v[0] & 0x80) v = concat(Uint8Array.of(0), v);
    return concat(Uint8Array.of(0x02, v.length), v);
  };
  const corps = concat(entier(brute.subarray(0, 32)), entier(brute.subarray(32)));
  return concat(Uint8Array.of(0x30, corps.length), corps);
}

function erreur(nom, message){ const e = new Error(message); e.name = nom; return e; }

export class Authentificateur {
  // uv : Face ID confirmé ; up : présence ; pasCompteur : 0 = compteur toujours à 0 (comme Apple), 1 = +1 par signature
  constructor({ uv = true, up = true, pasCompteur = 0 } = {}){
    this.uv = uv; this.up = up; this.pasCompteur = pasCompteur;
    this.cles = new Map();   // id (base64url) → { paire, rpId, poignee, compteur }
  }

  drapeaux(extra = 0){ return (this.up ? DRAPEAUX.UP : 0) | (this.uv ? DRAPEAUX.UV : 0) | extra; }

  async authData(rpId, drapeaux, compteur, suite = new Uint8Array(0)){
    const c = new Uint8Array(4);
    new DataView(c.buffer).setUint32(0, compteur);
    return concat(await sha256(te.encode(rpId)), Uint8Array.of(drapeaux), c, suite);
  }

  clientData(type, defi, origine, s){
    return te.encode(JSON.stringify({ type: s.type ?? type, challenge: s.defi ?? defi, origin: s.origineDeclaree ?? origine,
      crossOrigin: s.crossOrigin ?? false }));
  }

  /* navigator.credentials.create. s (anomalies) : type, defi, origineDeclaree, crossOrigin, rpId, drapeaux,
     idDeclare (id envoyé ≠ credentialId), credId (octets imposés), cose (Map imposée), fmt, attStmt, compteur. */
  async creer(options, origine, s = {}){
    const rpId = options.rp.id;
    for (const x of options.excludeCredentials || []) {
      if (this.cles.has(x.id)) throw erreur('InvalidStateError', 'cet appareil a déjà une clé pour ce compte');
    }
    const paire = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', paire.publicKey);
    const credId = s.credId ?? crypto.getRandomValues(new Uint8Array(20));
    const id = b64u(credId);
    const cose = s.cose ?? new Map([[1, 2], [3, -7], [-1, 1], [-2, deb64u(jwk.x)], [-3, deb64u(jwk.y)]]);
    const lg = Uint8Array.of(credId.length >> 8, credId.length & 255);
    const ad = await this.authData(s.rpId ?? rpId, s.drapeaux ?? this.drapeaux(DRAPEAUX.AT), s.compteur ?? 0,
      concat(new Uint8Array(16), lg, credId, cbor(cose)));
    // une nouvelle clé pour la même poignée (même compte, même appli, même site) remplace l'ancienne, comme le trousseau
    for (const [k, v] of this.cles) if (v.rpId === rpId && v.poignee === options.user.id) this.cles.delete(k);
    this.cles.set(id, { paire, rpId, poignee: options.user.id, compteur: s.compteur ?? 0 });
    return {
      id: s.idDeclare ?? id,
      clientDataJSON: b64u(this.clientData('webauthn.create', options.challenge, origine, s)),
      attestationObject: b64u(cbor({ fmt: s.fmt ?? 'none', attStmt: s.attStmt ?? {}, authData: ad })),
      poignee: options.user.id,
    };
  }

  /* navigator.credentials.get. s (anomalies) : type, defi, origineDeclaree, crossOrigin, rpId, drapeaux,
     id (choisir une clé précise), compteur (valeur imposée), fausseSignature, autreCle (signer avec une autre clé privée). */
  async signer(options, origine, s = {}){
    const rpId = options.rpId;
    const permis = (options.allowCredentials || []).map((x) => x.id);
    const candidats = [...this.cles].filter(([id, v]) => v.rpId === rpId && (!permis.length || permis.includes(id)) && (!s.id || s.id === id));
    if (!candidats.length) throw erreur('NotAllowedError', 'aucune clé sur cet appareil pour ce site');
    const [id, cle] = candidats[0];
    cle.compteur = s.compteur ?? cle.compteur + this.pasCompteur;
    const ad = await this.authData(s.rpId ?? rpId, s.drapeaux ?? this.drapeaux(), cle.compteur);
    const cdj = this.clientData('webauthn.get', options.challenge, origine, s);
    let privee = cle.paire.privateKey;
    if (s.autreCle) privee = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])).privateKey;
    const brute = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privee, concat(ad, await sha256(cdj))));
    if (s.fausseSignature) brute[40] ^= 0x01;
    return { id, clientDataJSON: b64u(cdj), authenticatorData: b64u(ad), signature: b64u(versDER(brute)), userHandle: cle.poignee };
  }
}
