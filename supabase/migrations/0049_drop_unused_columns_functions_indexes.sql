-- 0049 — DESTRUCTIVE, NOT REVERSIBLE. Take a database dump first.
--
-- Drops what no code reads or writes any more (#360 M1–M3; checked against
-- `main` at 14f0c91, whose app code is the same as `Nick`, 2026-12-24):
--   * users.market, last_accumulated_at, spotify_id (and its unique constraint)
--   * artists.apple_id, deezer_id, updated_at
--   * saves.spotify_track_id            — the save route stopped writing it in #357
--   * rpc_bump_listened_play_counts, rpc_delete_feedback_v2 — no caller
--   * idx_saves_user_id                 — leads saves (user_id, artist_id) unique
--   * idx_user_challenges_user_week     — leads (user_id, week_start, challenge_key) unique
--   * the `any_%` branch of rpc_increment_challenge_progress: no challenge key
--     starts with "any". Stops with an error if such a row exists.
--
-- After this, rolling the app back to a build from before #357 breaks Save.
-- One transaction. Re-runnable (if exists / or replace throughout). Waits at most 5 s for a table lock.

begin;
set local lock_timeout = '5s';

do $$
begin
  if exists (select 1 from user_challenges where challenge_key like 'any_%') then
    raise exception '0049: user_challenges has any_%% rows; nothing was changed';
  end if;
end $$;

drop function if exists rpc_bump_listened_play_counts(uuid, uuid[], timestamptz);
drop function if exists rpc_delete_feedback_v2(uuid, uuid);

drop index if exists idx_saves_user_id;
drop index if exists idx_user_challenges_user_week;

alter table users
  drop column if exists market,
  drop column if exists last_accumulated_at,
  drop column if exists spotify_id;

alter table artists
  drop column if exists apple_id,
  drop column if exists deezer_id,
  drop column if exists updated_at;

alter table saves
  drop column if exists spotify_track_id;

-- 0026's function without the `any_` line. `create or replace` keeps the owner and the grants (0028).
create or replace function rpc_increment_challenge_progress(
  p_user_id uuid,
  p_week_start date,
  p_signal text,
  p_increment int default 1
) returns void
language plpgsql
as $$
declare
  v_row user_challenges%rowtype;
  v_matches boolean;
begin
  select * into v_row
  from user_challenges
  where user_id = p_user_id and week_start = p_week_start
  limit 1;

  if not found then
    return;
  end if;

  -- challenge_key starts with the signal that counts toward it (lib/challenges/engine.ts).
  v_matches := v_row.challenge_key like (p_signal || '_%');

  if not v_matches then
    return;
  end if;

  update user_challenges
  set
    progress = least(target_count, progress + p_increment),
    completed_at = case
      when completed_at is null and progress + p_increment >= target_count then now()
      else completed_at
    end
  where id = v_row.id;
end;
$$;

commit;
