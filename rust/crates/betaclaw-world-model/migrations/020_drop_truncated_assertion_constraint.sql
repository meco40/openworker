-- Migration 020: Drop the legacy unique constraint of world_model_assertions from 001.
-- It is superseded by idx_wm_assertions_active_identity (005), which is unique for
-- active assertions only. Migration 004 tried to drop it by a name that PostgreSQL
-- never generated (auto-names are shortened per column, not cut at 63 bytes), so it
-- stayed and rejected a fact that recurs after its earlier assertion was superseded.

ALTER TABLE world_model_assertions
  DROP CONSTRAINT IF EXISTS world_model_assertions_user_id_persona_id_workspace_id_subj_key;
