-- Zeste 🍋 — retour arrière de zeste-documents.sql.
-- ⚠️ SUPPRIME tous les documents enregistrés (chiffrés) et les coffres. À ne lancer qu'après une sauvegarde
-- (outils/sauvegarde-zeste.sh) et avec l'accord explicite de David.
drop function if exists public.zeste_doc_coffre_lire();
drop function if exists public.zeste_doc_coffre_enregistrer(text,integer,text,text);
drop function if exists public.zeste_doc_cats_enregistrer(text);
drop function if exists public.zeste_doc_liste();
drop function if exists public.zeste_doc_creer(jsonb);
drop function if exists public.zeste_doc_bloc_ecrire(uuid,integer,text);
drop function if exists public.zeste_doc_terminer(uuid);
drop function if exists public.zeste_doc_bloc_lire(uuid,integer);
drop function if exists public.zeste_doc_modifier(uuid,text,text);
drop function if exists public.zeste_doc_supprimer(uuid);
drop table if exists zeste.document_blocs;
drop table if exists zeste.documents;
drop table if exists zeste.doc_coffre;
drop function if exists zeste.doc_uid();
drop function if exists zeste.doc_limites();
