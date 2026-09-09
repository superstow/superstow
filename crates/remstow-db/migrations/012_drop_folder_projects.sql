-- Drop the folder-to-project bindings table.
--
-- The user-facing project concept is deferred: projects were removed from the
-- UI and the binding/scoping machinery deleted (it was justified only by
-- project-scoped agent grants, which do not exist yet). The 007 table is no
-- longer read or written by any code, so it is dropped. The index is removed
-- with the table. If projects return, a fresh migration re-creates the store.
DROP TABLE IF EXISTS folder_projects;
