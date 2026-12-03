-- Fix the shop_skills revision trigger (3 Dec 2026).
--
-- shop_skill_revisions in production is the table from 20261103000000_shop_skills_p0.sql.
-- The phase-5 migration's CREATE TABLE IF NOT EXISTS was skipped, so the table has no
-- change_reason / changed_by columns, but the phase-5 trigger function writes change_reason.
-- Every UPDATE of shop_skills that changes instruction, knowledge_body, trigger_keywords or
-- version therefore failed with "column change_reason ... does not exist", including
-- activating, editing and rolling back a skill from the dashboard.
--
-- The function now writes only columns the table has, and skips a version that already has
-- a revision (the activate route writes the new version's revision itself; the table has
-- UNIQUE (skill_id, version)), so the update is never blocked by its own history.
--
-- Safe to run more than once.

CREATE OR REPLACE FUNCTION public.create_skill_revision()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.version IS DISTINCT FROM NEW.version
     OR OLD.knowledge_body IS DISTINCT FROM NEW.knowledge_body
     OR OLD.instruction IS DISTINCT FROM NEW.instruction
     OR OLD.trigger_keywords IS DISTINCT FROM NEW.trigger_keywords THEN
    INSERT INTO public.shop_skill_revisions (
      skill_id, shop_id, version, skill_type, category,
      trigger_keywords, knowledge_body, instruction, gold_conversations
    ) VALUES (
      OLD.id, OLD.shop_id, OLD.version, OLD.skill_type, OLD.category,
      OLD.trigger_keywords, OLD.knowledge_body, OLD.instruction, OLD.gold_conversations
    )
    ON CONFLICT (skill_id, version) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_skill_revision_on_update ON public.shop_skills;
CREATE TRIGGER trg_skill_revision_on_update
  BEFORE UPDATE ON public.shop_skills
  FOR EACH ROW EXECUTE FUNCTION public.create_skill_revision();
