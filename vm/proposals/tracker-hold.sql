-- Review only. No role creation, grants, or backfill. See tracker-hold.md.
BEGIN;
CREATE FUNCTION public.paperclip_tracker_hold() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  prior boolean := false;
  marked boolean := coalesce(NEW.kv_labels->>'tracking-only' = 'true', false);
  legacy boolean := coalesce(NEW.description ILIKE '%tracking only, no automatic dispatch, retry or closure%', false);
BEGIN
  IF TG_OP = 'UPDATE' THEN
    prior := coalesce(OLD.kv_labels->>'tracking-only' = 'true', false)
      OR coalesce(OLD.description ILIKE '%tracking only, no automatic dispatch, retry or closure%', false);
    -- Terminal holds predate this trigger. No ordinary reopen, including via the release role.
    IF prior AND OLD.status IN ('done','cancelled') THEN
      RAISE EXCEPTION 'tracking-only issue cannot run, change owner or close' USING ERRCODE = '23514';
    END IF;
    IF prior AND NOT marked AND NOT legacy AND current_user = 'paperclip_tracker_releaser'
      AND NEW.status = 'backlog' AND NEW.execution_run_id IS NULL AND NEW.checkout_run_id IS NULL
      AND NEW.execution_locked_at IS NULL AND OLD.execution_run_id IS NULL
      AND OLD.checkout_run_id IS NULL AND OLD.execution_locked_at IS NULL
      AND NEW.assignee_agent_id IS NOT DISTINCT FROM OLD.assignee_agent_id
      AND NEW.assignee_user_id IS NOT DISTINCT FROM OLD.assignee_user_id THEN
      RETURN NEW;
    END IF;
    IF OLD.kv_labels->>'tracking-only' = 'true' AND NOT marked THEN
      RAISE EXCEPTION 'tracking-only release requires separate authorization' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF prior OR marked OR legacy THEN
    IF jsonb_typeof(NEW.kv_labels) IS DISTINCT FROM 'object' OR NEW.status NOT IN ('backlog','blocked')
      OR NEW.execution_run_id IS NOT NULL OR NEW.checkout_run_id IS NOT NULL OR NEW.execution_locked_at IS NOT NULL
      OR (prior AND (NEW.assignee_agent_id IS DISTINCT FROM OLD.assignee_agent_id
                     OR NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id)) THEN
      RAISE EXCEPTION 'tracking-only issue cannot run, change owner or close' USING ERRCODE = '23514';
    END IF;
    NEW.kv_labels := NEW.kv_labels || '{"tracking-only":"true"}'::jsonb;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER paperclip_tracker_hold BEFORE INSERT OR UPDATE ON public.issues
FOR EACH ROW EXECUTE FUNCTION public.paperclip_tracker_hold();
COMMIT;
