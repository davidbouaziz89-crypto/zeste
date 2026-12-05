-- ============================================================
--  Zeste 🍋 / VALORA — RETOUR ARRIÈRE de sql/zeste-passkey.sql
--  Supprime tout ce que crée ce script : les 7 fonctions zeste_passkey_* et
--  les 3 tables zeste.passkey*. Les clés Face ID enregistrées sont perdues
--  (les comptes, eux, ne sont pas touchés : la connexion par e-mail / Google
--  continue de fonctionner). Réactiver = rejouer sql/zeste-passkey.sql, puis
--  chaque appareil réenregistre Face ID. Tout ou rien.
-- ============================================================
begin;
do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.proname like 'zeste\_passkey\_%' loop
    execute format('drop function %s', f);
  end loop;
end $$;
drop table if exists zeste.passkey_defis;
drop table if exists zeste.passkeys;
drop table if exists zeste.passkey_poignees;
commit;
-- Vérification :
--   select count(*) from pg_proc where proname like 'zeste\_passkey\_%';                                  → 0
--   select count(*) from pg_tables where schemaname = 'zeste' and tablename like 'passkey%';              → 0
