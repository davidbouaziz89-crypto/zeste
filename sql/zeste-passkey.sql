-- ============================================================
--  Zeste 🍋 / VALORA — Connexion par Face ID (passkey WebAuthn)
--
--  ⚠️ NON APPLIQUÉ en production. À exécuter seulement après accord de David.
--
--  Le serveur d'authentification (GoTrue) ne connecte pas par passkey dans
--  notre configuration : l'edge function zeste-passkey vérifie WebAuthn
--  elle-même, puis ouvre une session. Ce script crée ce dont elle a besoin :
--   - zeste.passkeys         : les clés publiques enregistrées (une par appareil) ;
--   - zeste.passkey_poignees : l'identifiant aléatoire (« user handle ») propre à
--                              (compte, appli) — stable, pour qu'un nouvel
--                              enregistrement remplace l'ancien dans le trousseau
--                              au lieu d'y ajouter un doublon, et pour que Zeste
--                              et VALORA (même site) ne s'écrasent pas ;
--   - zeste.passkey_defis    : les défis à usage unique (5 minutes).
--
--  Sécurité : RLS activée SANS aucune policy (accès direct impossible, comme
--  zeste.spaces). Tout passe par des fonctions security definer réservées à
--  service_role (l'edge function) : ni anon ni authenticated ne peuvent les
--  appeler. L'horloge est celle de l'edge function (p_maintenant), la même à
--  la création et à la consommation d'un défi.
--
--  Idempotent : peut être rejoué sans risque. Retour : zeste-passkey-retour.sql
-- ============================================================

create schema if not exists zeste;

-- ---------- Identifiant aléatoire par (compte, appli) ----------
create table if not exists zeste.passkey_poignees (
  uid      uuid not null references auth.users(id) on delete cascade,
  appli    text not null,
  poignee  text not null unique,                 -- 16 octets aléatoires, base64url
  cree     timestamptz not null default now(),
  primary key (uid, appli),
  constraint passkey_poignees_appli  check (appli in ('zeste', 'valora')),
  constraint passkey_poignees_format check (poignee ~ '^[A-Za-z0-9_-]{22}$')
);
alter table zeste.passkey_poignees enable row level security;

-- ---------- Clés enregistrées ----------
create table if not exists zeste.passkeys (
  cred_id        text primary key,               -- credentialId, base64url
  uid            uuid not null references auth.users(id) on delete cascade,
  appli          text not null,
  poignee        text not null,                  -- user handle remis à l'appareil
  cle            jsonb not null,                 -- clé publique (JWK EC P-256)
  compteur       bigint not null default 0,      -- compteur de signatures (0 chez Apple)
  appareil       text,                           -- libellé libre (« iPhone de David »)
  cree           timestamptz not null default now(),
  dernier_usage  timestamptz,
  constraint passkeys_appli    check (appli in ('zeste', 'valora')),
  constraint passkeys_cred_id  check (cred_id ~ '^[A-Za-z0-9_-]+$' and length(cred_id) <= 1400),
  constraint passkeys_cle      check (cle ->> 'kty' = 'EC' and cle ->> 'crv' = 'P-256'
                                      and jsonb_typeof(cle -> 'x') = 'string' and jsonb_typeof(cle -> 'y') = 'string'),
  constraint passkeys_compteur check (compteur >= 0),
  constraint passkeys_appareil check (coalesce(length(appareil), 0) <= 60)
);
create index if not exists passkeys_compte on zeste.passkeys(uid, appli);
alter table zeste.passkeys enable row level security;

-- ---------- Défis à usage unique ----------
create table if not exists zeste.passkey_defis (
  defi    text primary key,                      -- 32 octets aléatoires, base64url
  type    text not null,
  uid     uuid references auth.users(id) on delete cascade,   -- null pour une connexion
  appli   text not null,
  cree    timestamptz not null default now(),
  expire  timestamptz not null,
  constraint passkey_defis_type   check (type in ('inscription', 'connexion')),
  constraint passkey_defis_appli  check (appli in ('zeste', 'valora')),
  constraint passkey_defis_format check (defi ~ '^[A-Za-z0-9_-]{43}$'),
  constraint passkey_defis_compte check ((type = 'inscription') = (uid is not null))
);
create index if not exists passkey_defis_expire on zeste.passkey_defis(expire);
create index if not exists passkey_defis_tri    on zeste.passkey_defis(type, cree);
alter table zeste.passkey_defis enable row level security;

revoke all on zeste.passkey_poignees, zeste.passkeys, zeste.passkey_defis from public;
do $$ begin
  execute 'revoke all on zeste.passkey_poignees, zeste.passkeys, zeste.passkey_defis from anon, authenticated';
exception when undefined_object then null; end $$;

-- ============================================================
--  Défis
-- ============================================================
-- Crée un défi. p = { type, appli, defi, maintenant, uid?, poignee? }
--  - purge les défis expirés ;
--  - inscription : au plus 5 défis vivants par compte (les plus anciens partent),
--    réserve la poignée de (compte, appli) si elle n'existe pas encore, renvoie
--    la poignée retenue et les clés déjà enregistrées ;
--  - connexion (sans compte) : plafond global de 2000 défis vivants ; au-delà
--    les plus ANCIENS partent (un afflux de demandes ne bloque donc pas la
--    connexion pendant 5 minutes, il ne fait que raccourcir la durée de vie).
create or replace function public.zeste_passkey_defi_creer(p jsonb)
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare
  v_type    text := p ->> 'type';
  v_appli   text := p ->> 'appli';
  v_defi    text := p ->> 'defi';
  v_uid     uuid;
  v_maint   timestamptz := coalesce(nullif(p ->> 'maintenant', '')::timestamptz, now());
  v_poignee text;
  v_cles    jsonb := '[]'::jsonb;
begin
  if v_type is null or v_type not in ('inscription', 'connexion')
     or v_appli is null or v_appli not in ('zeste', 'valora')
     or v_defi is null or v_defi !~ '^[A-Za-z0-9_-]{43}$' then
    return jsonb_build_object('ok', false, 'erreur', 'requete');
  end if;
  if coalesce(p ->> 'uid', '') ~ '^[0-9a-fA-F-]{36}$' then v_uid := (p ->> 'uid')::uuid; end if;
  if (v_type = 'inscription') <> (v_uid is not null) then
    return jsonb_build_object('ok', false, 'erreur', 'requete');
  end if;

  delete from zeste.passkey_defis where expire <= v_maint;

  if v_type = 'inscription' then
    if not exists (select 1 from auth.users where id = v_uid) then
      return jsonb_build_object('ok', false, 'erreur', 'compte');
    end if;
    if coalesce(p ->> 'poignee', '') !~ '^[A-Za-z0-9_-]{22}$' then
      return jsonb_build_object('ok', false, 'erreur', 'requete');
    end if;
    insert into zeste.passkey_poignees (uid, appli, poignee, cree)
      values (v_uid, v_appli, p ->> 'poignee', v_maint)
      on conflict (uid, appli) do nothing;
    select g.poignee into v_poignee from zeste.passkey_poignees g where g.uid = v_uid and g.appli = v_appli;
    delete from zeste.passkey_defis where defi in (
      select d.defi from zeste.passkey_defis d where d.type = 'inscription' and d.uid = v_uid
      order by d.cree desc, d.defi offset 4);
    select coalesce(jsonb_agg(k.cred_id order by k.cree, k.cred_id), '[]'::jsonb) into v_cles
      from zeste.passkeys k where k.uid = v_uid and k.appli = v_appli;
  else
    delete from zeste.passkey_defis where defi in (
      select d.defi from zeste.passkey_defis d where d.type = 'connexion'
      order by d.cree desc, d.defi offset 1999);
  end if;

  insert into zeste.passkey_defis (defi, type, uid, appli, cree, expire)
    values (v_defi, v_type, v_uid, v_appli, v_maint, v_maint + interval '5 minutes');
  return jsonb_build_object('ok', true, 'poignee', v_poignee, 'cles', v_cles);
end $$;

-- Consomme un défi : il est SUPPRIMÉ dans tous les cas (usage unique, y compris
-- après une tentative refusée) ; vrai seulement s'il existait, n'était pas
-- expiré, et correspond au type, à l'appli et (inscription) au compte attendus.
create or replace function public.zeste_passkey_defi_consommer(
  p_defi text, p_type text, p_appli text, p_uid uuid default null, p_maintenant timestamptz default null)
returns boolean language plpgsql security definer set search_path = zeste, public as $$
declare d zeste.passkey_defis;
begin
  delete from zeste.passkey_defis where defi = p_defi returning * into d;
  if not found then return false; end if;
  return coalesce(
    d.type = p_type and d.appli = p_appli and d.expire > coalesce(p_maintenant, now())
    and (d.type = 'connexion' or d.uid = p_uid), false);
end $$;

-- ============================================================
--  Clés
-- ============================================================
-- Enregistre une clé vérifiée. p = { uid, appli, cred_id, cle, compteur, appareil?, maintenant }
-- Refus (sans exception) : compte | existe | plafond (10 par compte et appli) | requete.
create or replace function public.zeste_passkey_enregistrer(p jsonb)
returns jsonb language plpgsql security definer set search_path = zeste, public as $$
declare
  v_uid     uuid;
  v_appli   text := p ->> 'appli';
  v_id      text := p ->> 'cred_id';
  v_maint   timestamptz := coalesce(nullif(p ->> 'maintenant', '')::timestamptz, now());
  v_poignee text;
begin
  if coalesce(p ->> 'uid', '') !~ '^[0-9a-fA-F-]{36}$' or v_appli is null or v_appli not in ('zeste', 'valora')
     or v_id is null or v_id !~ '^[A-Za-z0-9_-]+$' or length(v_id) > 1400 or jsonb_typeof(p -> 'cle') is distinct from 'object' then
    return jsonb_build_object('ok', false, 'erreur', 'requete');
  end if;
  v_uid := (p ->> 'uid')::uuid;
  -- une seule inscription à la fois par (compte, appli) : le plafond ne peut pas être dépassé
  perform pg_advisory_xact_lock(hashtextextended('zeste-passkey:' || v_uid::text || ':' || v_appli, 0));
  if not exists (select 1 from auth.users where id = v_uid) then
    return jsonb_build_object('ok', false, 'erreur', 'compte');
  end if;
  if exists (select 1 from zeste.passkeys where cred_id = v_id) then
    return jsonb_build_object('ok', false, 'erreur', 'existe');
  end if;
  if (select count(*) from zeste.passkeys where uid = v_uid and appli = v_appli) >= 10 then
    return jsonb_build_object('ok', false, 'erreur', 'plafond');
  end if;
  select g.poignee into v_poignee from zeste.passkey_poignees g where g.uid = v_uid and g.appli = v_appli;
  if v_poignee is null then
    return jsonb_build_object('ok', false, 'erreur', 'requete');
  end if;
  insert into zeste.passkeys (cred_id, uid, appli, poignee, cle, compteur, appareil, cree)
    values (v_id, v_uid, v_appli, v_poignee, p -> 'cle', greatest(coalesce((p ->> 'compteur')::bigint, 0), 0),
            nullif(left(btrim(coalesce(p ->> 'appareil', '')), 60), ''), v_maint)
    on conflict (cred_id) do nothing;
  if not found then
    return jsonb_build_object('ok', false, 'erreur', 'existe');
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- Clé d'une connexion : retrouvée par identifiant ET appli. L'e-mail vient de
-- auth.users (compte supprimé = plus de clé, grâce à la suppression en cascade).
create or replace function public.zeste_passkey_lire(p_id text, p_appli text)
returns jsonb language sql stable security definer set search_path = zeste, public as $$
  select jsonb_build_object('uid', k.uid, 'cle', k.cle, 'compteur', k.compteur, 'email', u.email)
  from zeste.passkeys k join auth.users u on u.id = k.uid
  where k.cred_id = p_id and k.appli = p_appli
$$;

-- Après une signature valide : contrôle du compteur et mise à jour, en une seule
-- instruction. Si l'ancien ou le nouveau compteur est > 0, le nouveau doit être
-- strictement supérieur (clé clonée sinon) ; 0 → 0 est accepté (passkeys Apple).
create or replace function public.zeste_passkey_utilisee(
  p_id text, p_appli text, p_compteur bigint, p_maintenant timestamptz default null)
returns boolean language plpgsql security definer set search_path = zeste, public as $$
begin
  update zeste.passkeys
     set compteur = p_compteur, dernier_usage = coalesce(p_maintenant, now())
   where cred_id = p_id and appli = p_appli and p_compteur >= 0
     and ((compteur = 0 and p_compteur = 0) or p_compteur > compteur);
  return found;
end $$;

create or replace function public.zeste_passkey_liste(p_uid uuid, p_appli text)
returns jsonb language sql stable security definer set search_path = zeste, public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', k.cred_id, 'appareil', k.appareil, 'cree', k.cree,
                                               'dernier_usage', k.dernier_usage) order by k.cree, k.cred_id), '[]'::jsonb)
  from zeste.passkeys k where k.uid = p_uid and k.appli = p_appli
$$;

-- Supprime les clés du compte p_uid pour l'appli : une seule (p_id) ou toutes.
-- Renvoie le nombre supprimé. La poignée reste (elle est réutilisée ensuite).
create or replace function public.zeste_passkey_supprimer(p_uid uuid, p_appli text, p_id text default null)
returns integer language plpgsql security definer set search_path = zeste, public as $$
declare n integer;
begin
  if p_uid is null or p_appli is null then return 0; end if;
  delete from zeste.passkeys where uid = p_uid and appli = p_appli and (p_id is null or cred_id = p_id);
  get diagnostics n = row_count;
  return n;
end $$;

-- ============================================================
--  Droits : rien pour public, anon, authenticated ; l'edge function seulement.
-- ============================================================
do $$
declare f text;
begin
  foreach f in array array[
    'public.zeste_passkey_defi_creer(jsonb)',
    'public.zeste_passkey_defi_consommer(text,text,text,uuid,timestamptz)',
    'public.zeste_passkey_enregistrer(jsonb)',
    'public.zeste_passkey_lire(text,text)',
    'public.zeste_passkey_utilisee(text,text,bigint,timestamptz)',
    'public.zeste_passkey_liste(uuid,text)',
    'public.zeste_passkey_supprimer(uuid,text,text)'
  ] loop
    execute format('revoke all on function %s from public', f);
    begin
      execute format('revoke all on function %s from anon, authenticated, service_role', f);
    exception when undefined_object then null; end;
    begin
      execute format('grant execute on function %s to service_role', f);
    exception when undefined_object then null; end;
  end loop;
end $$;

-- Vérification : select grantee, routine_name from information_schema.routine_privileges
--   where routine_name like 'zeste_passkey_%' and grantee in ('anon','authenticated','PUBLIC');  → 0 ligne
