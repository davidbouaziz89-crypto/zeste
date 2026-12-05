-- Zeste 🍋 — « Mes documents » : coffre personnel de documents (carte d'identité, passeport, ordonnances…).
--
-- Ce que le serveur stocke : UNIQUEMENT du contenu déjà chiffré par l'appareil (AES-GCM 256, clé maîtresse
-- tirée au hasard sur l'appareil, elle-même enveloppée par une clé dérivée du « code des documents » que le
-- serveur ne reçoit jamais). Nom, catégorie, aperçu et fichier sont illisibles ici, même pour un administrateur.
--
-- Accès : aucune lecture directe (RLS activée SANS policy, volontaire, comme le reste du schéma zeste) ;
-- tout passe par les fonctions zeste_doc_* (security definer, auth.uid()), réservées aux comptes connectés.
-- Aucune adresse publique, aucun espace de stockage partagé : le fichier vit en base, par blocs.
-- Retour arrière : zeste-documents-retour.sql (⚠️ supprime les documents).

create table if not exists zeste.doc_coffre (
  uid uuid primary key references auth.users(id) on delete cascade,
  sel text not null,                     -- sel de dérivation (base64)
  iterations int not null,               -- PBKDF2-SHA256
  cle text not null,                     -- clé maîtresse enveloppée (base64 : iv + chiffré)
  cats text,                             -- catégories, chiffrées avec la clé maîtresse
  cree timestamptz not null default now(),
  maj timestamptz not null default now()
);
create table if not exists zeste.documents (
  id uuid primary key,                   -- choisi par l'appareil
  uid uuid not null references auth.users(id) on delete cascade,
  meta text not null,                    -- nom, catégorie, type, pages… chiffrés
  vignette text,                         -- aperçu miniature chiffré
  taille bigint not null,                -- taille du fichier chiffré (octets)
  blocs int not null,                    -- nombre de blocs attendus
  complet boolean not null default false,
  cree timestamptz not null default now(),
  maj timestamptz not null default now()
);
create index if not exists documents_uid on zeste.documents(uid);
create table if not exists zeste.document_blocs (
  doc uuid not null references zeste.documents(id) on delete cascade,
  n int not null,
  data bytea not null,
  primary key (doc, n)
);
alter table zeste.doc_coffre enable row level security;
alter table zeste.documents enable row level security;
alter table zeste.document_blocs enable row level security;
revoke all on zeste.doc_coffre, zeste.documents, zeste.document_blocs from public;
do $$ begin
  execute 'revoke all on zeste.doc_coffre, zeste.documents, zeste.document_blocs from anon, authenticated';
exception when undefined_object then null; end $$;

-- Plafonds (une seule définition, relue par l'appli via zeste_doc_coffre_lire)
create or replace function zeste.doc_limites() returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'bloc', 262144,                      -- 256 Kio par bloc
    'fichier', 41943040,                 -- 40 Mio par document
    'total', 2147483648,                 -- 2 Gio par compte
    'documents', 3000) $$;

create or replace function zeste.doc_uid() returns uuid language plpgsql stable as $$
declare u uuid := auth.uid();
begin
  if u is null then raise exception 'Documents : connexion requise'; end if;
  return u;
end $$;

-- ---------- coffre (clé enveloppée + catégories) ----------
create or replace function public.zeste_doc_coffre_lire()
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare u uuid := zeste.doc_uid(); c zeste.doc_coffre;
begin
  select * into c from zeste.doc_coffre where uid = u;
  return jsonb_build_object('limites', zeste.doc_limites(),
    'coffre', case when found then jsonb_build_object('sel', c.sel, 'iterations', c.iterations, 'cle', c.cle, 'cats', c.cats) end);
end $$;

-- Création (p_ancienne null) ou changement de code (p_ancienne = clé enveloppée actuelle, sinon refus :
-- un appareil en retard ne peut pas écraser la clé posée par un autre).
create or replace function public.zeste_doc_coffre_enregistrer(p_sel text, p_iterations int, p_cle text, p_ancienne text default null)
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare u uuid := zeste.doc_uid(); c zeste.doc_coffre;
begin
  if coalesce(length(p_sel), 0) not between 16 and 200 or coalesce(length(p_cle), 0) not between 40 and 400
     or p_iterations is null or p_iterations not between 100000 and 5000000 then
    raise exception 'Documents : coffre invalide';
  end if;
  select * into c from zeste.doc_coffre where uid = u for update;
  if not found then
    if p_ancienne is not null then raise exception 'Documents : aucun coffre à modifier'; end if;
    insert into zeste.doc_coffre(uid, sel, iterations, cle) values (u, p_sel, p_iterations, p_cle);
  else
    if p_ancienne is null then raise exception 'Documents : le coffre existe déjà'; end if;
    if p_ancienne <> c.cle then raise exception 'Documents : le code a été changé sur un autre appareil'; end if;
    update zeste.doc_coffre set sel = p_sel, iterations = p_iterations, cle = p_cle, maj = now() where uid = u;
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.zeste_doc_cats_enregistrer(p_cats text)
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare u uuid := zeste.doc_uid();
begin
  if coalesce(length(p_cats), 0) not between 1 and 40000 then raise exception 'Documents : catégories invalides'; end if;
  update zeste.doc_coffre set cats = p_cats, maj = now() where uid = u;
  if not found then raise exception 'Documents : coffre absent'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- ---------- documents ----------
create or replace function public.zeste_doc_liste()
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare u uuid := zeste.doc_uid();
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'meta', d.meta, 'vignette', d.vignette,
      'taille', d.taille, 'blocs', d.blocs, 'cree', d.cree, 'maj', d.maj) order by d.cree desc)
    from zeste.documents d where d.uid = u and d.complet), '[]'::jsonb);
end $$;

-- Ouvre un envoi : le document reste invisible tant que zeste_doc_terminer n'a pas contrôlé tous ses blocs.
create or replace function public.zeste_doc_creer(p jsonb)
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare u uuid := zeste.doc_uid(); l jsonb := zeste.doc_limites();
  v_id uuid; v_taille bigint; v_blocs int; v_meta text; v_vig text; v_total bigint; v_nb int; ex zeste.documents;
begin
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'Documents : données invalides'; end if;
  begin v_id := (p->>'id')::uuid; v_taille := (p->>'taille')::bigint; v_blocs := (p->>'blocs')::int;
  exception when others then raise exception 'Documents : données invalides'; end;
  v_meta := p->>'meta'; v_vig := p->>'vignette';
  if v_id is null or v_taille is null or v_blocs is null then raise exception 'Documents : données invalides'; end if;
  if coalesce(length(v_meta), 0) not between 1 and 6000 then raise exception 'Documents : fiche invalide'; end if;
  if length(coalesce(v_vig, '')) > 60000 then raise exception 'Documents : aperçu trop lourd'; end if;
  if v_taille < 1 or v_taille > (l->>'fichier')::bigint then raise exception 'Documents : fichier trop lourd (40 Mo au maximum)'; end if;
  if v_blocs <> ceil(v_taille::numeric / (l->>'bloc')::int) then raise exception 'Documents : découpage invalide'; end if;
  if not exists (select 1 from zeste.doc_coffre where uid = u) then raise exception 'Documents : coffre absent'; end if;

  -- envois abandonnés depuis plus d'un jour : nettoyés
  delete from zeste.documents where uid = u and not complet and cree < now() - interval '1 day';

  select * into ex from zeste.documents where id = v_id;
  if found then
    if ex.uid <> u or ex.complet then raise exception 'Documents : identifiant déjà utilisé'; end if;
    delete from zeste.documents where id = v_id;       -- reprise d'un envoi interrompu
  end if;
  select coalesce(sum(taille), 0), count(*) into v_total, v_nb from zeste.documents where uid = u;
  if v_nb >= (l->>'documents')::int then raise exception 'Documents : nombre maximum de documents atteint'; end if;
  if v_total + v_taille > (l->>'total')::bigint then raise exception 'Documents : espace plein (2 Go)'; end if;
  insert into zeste.documents(id, uid, meta, vignette, taille, blocs) values (v_id, u, v_meta, v_vig, v_taille, v_blocs);
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function public.zeste_doc_bloc_ecrire(p_id uuid, p_n int, p_data text)
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare u uuid := zeste.doc_uid(); d zeste.documents; b bytea;
begin
  select * into d from zeste.documents where id = p_id and uid = u;
  if not found then raise exception 'Documents : document introuvable'; end if;
  if d.complet then raise exception 'Documents : document déjà enregistré'; end if;
  if p_n is null or p_n < 0 or p_n >= d.blocs then raise exception 'Documents : bloc hors limites'; end if;
  begin b := decode(p_data, 'base64');
  exception when others then raise exception 'Documents : bloc invalide'; end;
  if b is null or length(b) < 1 or length(b) > (zeste.doc_limites()->>'bloc')::int then raise exception 'Documents : bloc invalide'; end if;
  insert into zeste.document_blocs(doc, n, data) values (p_id, p_n, b)
  on conflict (doc, n) do update set data = excluded.data;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.zeste_doc_terminer(p_id uuid)
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare u uuid := zeste.doc_uid(); d zeste.documents; v_nb int; v_oct bigint;
begin
  select * into d from zeste.documents where id = p_id and uid = u for update;
  if not found then raise exception 'Documents : document introuvable'; end if;
  if d.complet then return jsonb_build_object('ok', true); end if;
  select count(*), coalesce(sum(length(data)), 0) into v_nb, v_oct from zeste.document_blocs where doc = p_id;
  if v_nb <> d.blocs or v_oct <> d.taille then raise exception 'Documents : envoi incomplet, recommence'; end if;
  update zeste.documents set complet = true, maj = now() where id = p_id;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.zeste_doc_bloc_lire(p_id uuid, p_n int)
returns text language plpgsql security definer set search_path = zeste, public as $$
declare u uuid := zeste.doc_uid(); r text;
begin
  select translate(encode(b.data, 'base64'), E'\n', '') into r
  from zeste.document_blocs b join zeste.documents d on d.id = b.doc
  where b.doc = p_id and b.n = p_n and d.uid = u and d.complet;
  if r is null then raise exception 'Documents : document introuvable'; end if;
  return r;
end $$;

create or replace function public.zeste_doc_modifier(p_id uuid, p_meta text, p_vignette text default null)
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare u uuid := zeste.doc_uid();
begin
  if coalesce(length(p_meta), 0) not between 1 and 6000 then raise exception 'Documents : fiche invalide'; end if;
  if length(coalesce(p_vignette, '')) > 60000 then raise exception 'Documents : aperçu trop lourd'; end if;
  update zeste.documents set meta = p_meta, vignette = coalesce(p_vignette, vignette), maj = now()
  where id = p_id and uid = u and complet;
  if not found then raise exception 'Documents : document introuvable'; end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.zeste_doc_supprimer(p_id uuid)
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare u uuid := zeste.doc_uid();
begin
  delete from zeste.documents where id = p_id and uid = u;
  if not found then raise exception 'Documents : document introuvable'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- ---------- droits : comptes connectés seulement ----------
do $$
declare f text;
begin
  foreach f in array array[
    'public.zeste_doc_coffre_lire()', 'public.zeste_doc_coffre_enregistrer(text,integer,text,text)',
    'public.zeste_doc_cats_enregistrer(text)', 'public.zeste_doc_liste()', 'public.zeste_doc_creer(jsonb)',
    'public.zeste_doc_bloc_ecrire(uuid,integer,text)', 'public.zeste_doc_terminer(uuid)',
    'public.zeste_doc_bloc_lire(uuid,integer)', 'public.zeste_doc_modifier(uuid,text,text)', 'public.zeste_doc_supprimer(uuid)'
  ] loop
    execute format('revoke all on function %s from public', f);
    begin execute format('revoke all on function %s from anon, authenticated, service_role', f);
    exception when undefined_object then null; end;
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
