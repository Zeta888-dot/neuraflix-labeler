-- 0017_vlm_drafts.sql
--
-- V3: contributor drafts and per-turn translation rows.
--
-- Run after 0016_vlm_commit_fix.sql. This file is idempotent. It adds the item
-- kind, the closed vlm_translation_turns table, the edit distance helper, the
-- contributor work status, renews the claim RPC with a submit lock, records a
-- draft per submitted turn, makes Flag leave the contributor's queue, and
-- replaces vlm_commit_chunk so a caption import is stored as kind = 'caption'.
--
-- Item, translation, claim, skip and translation-turn tables stay closed to
-- direct table access. The app reaches them through security definer RPCs.

-- ----------------------------------------------------------------------------
-- 1. Sample kind
-- ----------------------------------------------------------------------------
alter table public.vlm_items add column if not exists kind text;
update public.vlm_items set kind = 'qa' where kind is null;
alter table public.vlm_items alter column kind set default 'qa';
alter table public.vlm_items alter column kind set not null;
alter table public.vlm_items drop constraint if exists vlm_items_kind_check;
alter table public.vlm_items
  add constraint vlm_items_kind_check check (kind in ('qa', 'caption'));

create index if not exists vlm_items_kind_status_idx
  on public.vlm_items (kind, status, created_at);

comment on column public.vlm_items.kind is
  'qa for question and answer samples, caption for caption samples. Existing V1 rows are qa.';

-- ----------------------------------------------------------------------------
-- 2. Per-turn translation rows
-- ----------------------------------------------------------------------------
create table if not exists public.vlm_translation_turns (
  id uuid primary key default gen_random_uuid(),
  translation_id uuid not null
    references public.vlm_translations (id) on delete cascade,
  turn_index integer not null check (turn_index >= 0),
  draft_text text check (
    draft_text is null or char_length(draft_text) <= 4000
  ),
  final_text text not null check (
    char_length(final_text) between 1 and 4000
  ),
  translation_source text not null
    check (translation_source in ('human', 'ai_draft_edited')),
  edit_distance integer not null default 0 check (edit_distance >= 0),
  created_at timestamptz not null default now(),
  unique (translation_id, turn_index)
);

comment on table public.vlm_translation_turns is
  'One row per translated turn. draft_text is null when the contributor typed the text without an AI draft.';

alter table public.vlm_translation_turns enable row level security;
revoke all on table public.vlm_translation_turns from public, anon, authenticated;

insert into public.vlm_translation_turns (
  translation_id,
  turn_index,
  draft_text,
  final_text,
  translation_source,
  edit_distance
)
select
  t.id,
  (entry.ord - 1)::integer,
  null,
  entry.turn ->> 'content',
  'human',
  0
from public.vlm_translations t
cross join lateral jsonb_array_elements(
  case
    when jsonb_typeof(t.turns) = 'array' then t.turns
    else '[]'::jsonb
  end
) with ordinality as entry(turn, ord)
where entry.turn ->> 'content' is not null
  and btrim(entry.turn ->> 'content') <> ''
  and char_length(entry.turn ->> 'content') <= 4000
on conflict (translation_id, turn_index) do nothing;

-- ----------------------------------------------------------------------------
-- 3. Edit distance helper
-- ----------------------------------------------------------------------------
-- PostgreSQL has no guarantee that fuzzystrmatch is installed, and its
-- levenshtein() caps inputs at 255 characters. This is a small exact
-- Levenshtein over two rows of integers, using only core functions.
create or replace function public.vlm_edit_distance(
  p_left text,
  p_right text
)
returns integer
language plpgsql
immutable
set search_path = public
as $$
declare
  v_left text := public.vlm_normalize(p_left);
  v_right text := public.vlm_normalize(p_right);
  v_left_len integer := char_length(public.vlm_normalize(p_left));
  v_right_len integer := char_length(public.vlm_normalize(p_right));
  v_previous integer[];
  v_current integer[];
  v_row integer;
  v_column integer;
  v_cost integer;
begin
  if v_left = v_right then
    return 0;
  end if;
  if v_left_len = 0 then
    return v_right_len;
  end if;
  if v_right_len = 0 then
    return v_left_len;
  end if;

  v_previous := array_fill(0::integer, array[v_right_len + 1]);
  for v_column in 0 .. v_right_len loop
    v_previous[v_column + 1] := v_column;
  end loop;

  for v_row in 1 .. v_left_len loop
    v_current := array_fill(0::integer, array[v_right_len + 1]);
    v_current[1] := v_row;

    for v_column in 1 .. v_right_len loop
      v_cost := case
        when substr(v_left, v_row, 1) = substr(v_right, v_column, 1)
          then 0
        else 1
      end;

      v_current[v_column + 1] := least(
        v_current[v_column] + 1,
        v_previous[v_column + 1] + 1,
        v_previous[v_column] + v_cost
      );
    end loop;

    v_previous := v_current;
  end loop;

  return v_previous[v_right_len + 1];
end;
$$;

comment on function public.vlm_edit_distance(text, text) is
  'NFC and whitespace normalized Levenshtein distance used by the review trail.';

revoke all on function public.vlm_edit_distance(text, text) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Contributor work status
-- ----------------------------------------------------------------------------
create or replace function public.vlm_work_status()
returns table (
  out_paused boolean,
  out_reason text,
  out_open_items integer,
  out_open_pause integer,
  out_storage_percent integer,
  out_submissions_last_hour integer,
  out_hourly_limit integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_db_paused boolean := false;
  v_storage_paused boolean := false;
  v_storage_percent integer := 0;
  v_open integer := 0;
  v_open_pause integer := 100;
  v_recent integer := 0;
  v_reason text := null;
begin
  if v_uid is null then
    raise exception 'vlm_work_status requires an authenticated session';
  end if;

  select p.db_paused into v_db_paused
    from public.upload_pause_state() p;

  select s.paused, s.percent
    into v_storage_paused, v_storage_percent
    from public.vlm_storage_status() s;

  select count(*)::integer into v_open
    from public.vlm_items i
   where i.status = 'open';

  v_open_pause := public.setting_int('upload_pause_open_vlm', 100);
  if v_open_pause < 1 then
    v_open_pause := 100;
  end if;

  select count(*)::integer into v_recent
    from public.vlm_translations t
   where t.contributor_id = v_uid
     and t.submitted_at >= now() - interval '1 hour';

  -- The open count is reported for the workspace, but it does not pause
  -- contributors. The open queue threshold pauses imports in vlm_commit_chunk;
  -- pausing claims here would stop the only way to drain that queue.
  if v_db_paused then
    v_reason := 'database';
  elsif v_storage_paused then
    v_reason := 'storage';
  elsif v_recent >= 60 then
    v_reason := 'rate';
  end if;

  return query
    select
      v_reason is not null,
      v_reason,
      v_open,
      v_open_pause,
      coalesce(v_storage_percent, 0),
      v_recent,
      60;
end;
$$;

comment on function public.vlm_work_status() is
  'Pause and submission status for the contributor VLM workspace. Pause sources: database, image storage and the hourly limit. It also reports the open queue, which pauses imports, not contributors.';

revoke all on function public.vlm_work_status() from public, anon;
grant execute on function public.vlm_work_status() to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Claim and renew
-- ----------------------------------------------------------------------------
-- The return type gains out_kind, so the V1 function must be dropped first.
drop function if exists public.claim_next_vlm();

create function public.claim_next_vlm()
returns table (
  out_item_id uuid,
  out_english jsonb,
  out_source text,
  out_image_path text,
  out_image_width integer,
  out_image_height integer,
  out_target_count integer,
  out_claimed_until timestamptz,
  out_kind text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_expires timestamptz := now() + interval '30 minutes';
  v_item_id uuid;
  v_paused boolean := false;
  v_reason text := null;
begin
  if v_uid is null then
    raise exception 'claim_next_vlm requires an authenticated session';
  end if;

  -- One claim transaction at a time. This closes the race where two accounts
  -- both see an item as unclaimed before either insert commits.
  perform pg_advisory_xact_lock(hashtext('vlm_claim_next')::bigint);

  select w.out_paused, w.out_reason
    into v_paused, v_reason
    from public.vlm_work_status() w;

  if v_paused then
    if v_reason = 'database' then
      raise exception 'VLM_PAUSE_DB';
    elsif v_reason = 'storage' then
      raise exception 'VLM_PAUSE_STORAGE';
    else
      raise exception 'VLM_RATE_LIMIT';
    end if;
  end if;

  -- Expired claims reserve nothing, including for their own holder.
  delete from public.vlm_claims c
   where c.contributor_id = v_uid
     and c.expires_at <= now();

  -- 1. Renew the caller's own live claim, unless the sample was skipped,
  --    flagged or already translated by them.
  select c.item_id
    into v_item_id
  from public.vlm_claims c
  join public.vlm_items i on i.id = c.item_id
  where c.contributor_id = v_uid
    and c.expires_at > now()
    and i.status = 'open'
    and not exists (
      select 1 from public.vlm_translations t
      where t.item_id = i.id and t.contributor_id = v_uid
    )
    and not exists (
      select 1 from public.vlm_skips s
      where s.item_id = i.id and s.contributor_id = v_uid
    )
  order by c.expires_at desc
  limit 1;

  if v_item_id is not null then
    insert into public.vlm_claims (item_id, contributor_id, expires_at)
    values (v_item_id, v_uid, v_expires)
    on conflict (item_id, contributor_id)
      do update set expires_at = excluded.expires_at;

    return query
      select i.id, i.english, i.source_name, i.image_path,
             i.image_width, i.image_height, i.target_count, v_expires,
             i.kind
        from public.vlm_items i
       where i.id = v_item_id;
    return;
  end if;

  -- 2. Drop the caller's claims that no longer qualify so they cannot block
  --    the pick below.
  delete from public.vlm_claims c
   where c.contributor_id = v_uid
     and (
       not exists (
         select 1 from public.vlm_items i
         where i.id = c.item_id and i.status = 'open'
       )
       or exists (
         select 1 from public.vlm_translations t
         where t.item_id = c.item_id and t.contributor_id = v_uid
       )
       or exists (
         select 1 from public.vlm_skips s
         where s.item_id = c.item_id and s.contributor_id = v_uid
       )
     );

  -- 3. Oldest open sample this user has not translated, skipped or lost to
  --    another live claim.
  select i.id
    into v_item_id
  from public.vlm_items i
  where i.status = 'open'
    and not exists (
      select 1 from public.vlm_translations t
      where t.item_id = i.id and t.contributor_id = v_uid
    )
    and not exists (
      select 1 from public.vlm_skips s
      where s.item_id = i.id and s.contributor_id = v_uid
    )
    and not exists (
      select 1 from public.vlm_claims c
      where c.item_id = i.id
        and c.contributor_id <> v_uid
        and c.expires_at > now()
    )
  order by i.created_at, i.id
  for update skip locked
  limit 1;

  if v_item_id is null then
    return;
  end if;

  insert into public.vlm_claims (item_id, contributor_id, expires_at)
  values (v_item_id, v_uid, v_expires)
  on conflict (item_id, contributor_id)
    do update set expires_at = excluded.expires_at;

  return query
    select i.id, i.english, i.source_name, i.image_path,
           i.image_width, i.image_height, i.target_count, v_expires,
           i.kind
      from public.vlm_items i
     where i.id = v_item_id;
end;
$$;

comment on function public.claim_next_vlm() is
  'Claims the next open VLM sample for the caller. Serialized with an advisory lock so two contributors never claim the same sample.';

revoke all on function public.claim_next_vlm() from public, anon;
grant execute on function public.claim_next_vlm() to authenticated;

create or replace function public.renew_vlm_claim(p_item_id uuid)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_expires timestamptz := now() + interval '30 minutes';
begin
  if v_uid is null then
    raise exception 'renew_vlm_claim requires an authenticated session';
  end if;

  perform pg_advisory_xact_lock(hashtext('vlm_claim_next')::bigint);

  if not exists (
    select 1 from public.vlm_items i
     where i.id = p_item_id and i.status = 'open'
  ) then
    raise exception 'CLAIM_EXPIRED';
  end if;

  if exists (
    select 1 from public.vlm_translations t
     where t.item_id = p_item_id and t.contributor_id = v_uid
  ) then
    raise exception 'ALREADY_SUBMITTED';
  end if;

  if exists (
    select 1 from public.vlm_skips s
     where s.item_id = p_item_id and s.contributor_id = v_uid
  ) then
    raise exception 'CLAIM_EXPIRED';
  end if;

  if exists (
    select 1 from public.vlm_claims c
     where c.item_id = p_item_id
       and c.contributor_id <> v_uid
       and c.expires_at > now()
  ) then
    raise exception 'CLAIMED_BY_OTHER';
  end if;

  insert into public.vlm_claims (item_id, contributor_id, expires_at)
  values (p_item_id, v_uid, v_expires)
  on conflict (item_id, contributor_id)
    do update set expires_at = excluded.expires_at
  returning expires_at into v_expires;

  return v_expires;
end;
$$;

comment on function public.renew_vlm_claim(uuid) is
  'Renews the caller claim after an image URL or the 30 minute claim expiry. Keeps the typed draft.';

revoke all on function public.renew_vlm_claim(uuid) from public, anon;
grant execute on function public.renew_vlm_claim(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 6. Submit with per-turn draft and source
-- ----------------------------------------------------------------------------
create or replace function public.submit_vlm_translation(
  p_item_id uuid,
  p_turns jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_item public.vlm_items%rowtype;
  v_english_turns jsonb;
  v_claim_expires timestamptz;
  v_already integer;
  v_expected integer;
  v_given integer;
  v_index integer;
  v_role_expected text;
  v_content text;
  v_english_content text;
  v_error text;
  v_turns_clean jsonb;
  v_recent integer;
  v_id uuid;
  v_submitted integer;
  v_paused boolean := false;
  v_pause_reason text := null;
  v_draft text;
  v_distance integer;
  v_source text;
begin
  if v_uid is null then
    raise exception 'submit_vlm_translation requires an authenticated session';
  end if;

  select w.out_paused, w.out_reason
    into v_paused, v_pause_reason
    from public.vlm_work_status() w;

  if v_paused then
    if v_pause_reason = 'database' then
      raise exception 'VLM_PAUSE_DB';
    elsif v_pause_reason = 'storage' then
      raise exception 'VLM_PAUSE_STORAGE';
    else
      raise exception 'VLM_RATE_LIMIT';
    end if;
  end if;

  if p_turns is null or jsonb_typeof(p_turns) <> 'array' then
    raise exception 'INVALID_TURNS: the turns payload must be a JSON array';
  end if;

  select * into v_item
    from public.vlm_items i
   where i.id = p_item_id
   for update;

  if not found then
    raise exception 'Unknown VLM item %', p_item_id;
  end if;

  v_english_turns := v_item.english -> 'turns';
  if v_english_turns is null or jsonb_typeof(v_english_turns) <> 'array' then
    raise exception 'Unknown VLM item %', p_item_id;
  end if;

  select count(*) into v_already
    from public.vlm_translations t
   where t.item_id = p_item_id
     and t.contributor_id = v_uid;

  if v_already > 0 then
    raise exception 'ALREADY_SUBMITTED';
  end if;

  select max(c.expires_at) into v_claim_expires
    from public.vlm_claims c
   where c.item_id = p_item_id
     and c.contributor_id = v_uid;

  if v_claim_expires is null or v_claim_expires <= now() then
    -- The claim may have expired while the contributor typed. That is fine
    -- while the sample is still open and untouched by this user.
    if v_item.status <> 'open' then
      raise exception 'CLAIM_EXPIRED';
    end if;
  end if;

  -- One rolling hour, 60 submissions per contributor, admins included.
  select count(*)::integer into v_recent
    from public.vlm_translations t
   where t.contributor_id = v_uid
     and t.submitted_at >= now() - interval '1 hour';

  if v_recent >= 60 then
    raise exception 'RATE_LIMIT';
  end if;

  v_expected := jsonb_array_length(v_english_turns);
  v_given := jsonb_array_length(p_turns);

  if v_expected = 0 then
    raise exception 'Unknown VLM item %', p_item_id;
  end if;

  if v_given <> v_expected then
    raise exception 'INVALID_TURNS: the sample has % turns, % were sent', v_expected, v_given;
  end if;

  for v_index in 0 .. v_expected - 1 loop
    v_role_expected := v_english_turns -> v_index ->> 'role';
    if p_turns -> v_index ->> 'role' is distinct from v_role_expected then
      raise exception 'INVALID_TURNS: turn % must keep the role %',
        v_index + 1, coalesce(v_role_expected, 'unknown');
    end if;

    v_content := p_turns -> v_index ->> 'content';
    v_english_content := v_english_turns -> v_index ->> 'content';

    if v_content is null or btrim(v_content) = '' then
      raise exception 'INVALID_TURNS: turn % is empty', v_index + 1;
    end if;

    if char_length(v_content) > 4000 then
      raise exception 'INVALID_TURNS: turn % is longer than 4000 characters', v_index + 1;
    end if;

    if public.vlm_token_sequence(v_content)
       <> public.vlm_token_sequence(v_english_content) then
      raise exception 'INVALID_TURNS: turn % changed the fixed tokens', v_index + 1;
    end if;

    -- The caption prompt is the Khowar setting, not text to translate. A
    -- client cannot rewrite it; only the English caption turn is editable.
    if v_item.kind = 'caption' and v_index = 0
       and v_content is distinct from v_english_content then
      raise exception 'INVALID_TURNS: turn % changed the fixed caption prompt',
        v_index + 1;
    end if;

    v_error := public.vlm_khowar_error(v_content);
    if v_error = 'empty' then
      raise exception 'INVALID_TURNS: turn % is empty', v_index + 1;
    elsif v_error = 'script' then
      raise exception 'KHOWAR_SCRIPT: turn % is not mainly Perso-Arabic', v_index + 1;
    elsif v_error = 'latin' then
      raise exception 'KHOWAR_LATIN: turn % has too many Latin letters', v_index + 1;
    end if;
  end loop;

  select jsonb_agg(
           jsonb_build_object(
             'role', e.turn ->> 'role',
             'content', e.turn ->> 'content'
           )
           order by e.ord
         )
    into v_turns_clean
    from jsonb_array_elements(p_turns) with ordinality as e(turn, ord);

  insert into public.vlm_translations (
    item_id,
    contributor_id,
    turns,
    status,
    submitted_at
  ) values (
    p_item_id,
    v_uid,
    v_turns_clean,
    'submitted',
    now()
  )
  returning id into v_id;

  -- The draft is an optional per-turn field on the same payload. An existing
  -- draft must be edited, otherwise it is rejected, not mislabelled human.
  for v_index in 0 .. v_expected - 1 loop
    v_draft := nullif(btrim(coalesce(p_turns -> v_index ->> 'draft', '')), '');
    v_content := p_turns -> v_index ->> 'content';

    if v_draft is not null then
      if char_length(v_draft) > 4000 then
        raise exception 'INVALID_TURNS: the draft for turn % is too long', v_index + 1;
      end if;

      v_distance := public.vlm_edit_distance(v_draft, v_content);
      if v_distance = 0 then
        raise exception 'DRAFT_UNCHANGED: turn % still matches the machine draft', v_index + 1;
      end if;

      v_source := 'ai_draft_edited';
    else
      v_distance := 0;
      v_source := 'human';
    end if;

    insert into public.vlm_translation_turns (
      translation_id,
      turn_index,
      draft_text,
      final_text,
      translation_source,
      edit_distance
    ) values (
      v_id,
      v_index,
      v_draft,
      v_content,
      v_source,
      v_distance
    );
  end loop;

  delete from public.vlm_claims c
   where c.item_id = p_item_id
     and c.contributor_id = v_uid;

  select count(*)::integer into v_submitted
    from public.vlm_translations t
   where t.item_id = p_item_id
     and t.status in ('submitted', 'approved');

  if v_submitted >= v_item.target_count then
    update public.vlm_items i
       set status = 'complete'
     where i.id = p_item_id
       and i.status = 'open';
  end if;

  return v_id;
end;
$$;

comment on function public.submit_vlm_translation(uuid, jsonb) is
  'Stores the final turns and one vlm_translation_turns row per turn. A present draft must differ after normalization or the submission is rejected.';

revoke all on function public.submit_vlm_translation(uuid, jsonb) from public, anon;
grant execute on function public.submit_vlm_translation(uuid, jsonb) to authenticated;

-- ----------------------------------------------------------------------------
-- 7. Flag leaves this contributor's queue
-- ----------------------------------------------------------------------------
create or replace function public.report_vlm_issue(
  p_item_id uuid,
  p_note text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_note text := btrim(coalesce(p_note, ''));
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'report_vlm_issue requires an authenticated session';
  end if;

  if char_length(v_note) < 3 or char_length(v_note) > 1000 then
    raise exception 'INVALID_NOTE';
  end if;

  if not exists (select 1 from public.vlm_items i where i.id = p_item_id) then
    raise exception 'report_vlm_issue: unknown item %', p_item_id;
  end if;

  insert into public.report_issues (kind, item_id, contributor_id, note)
  values ('vlm', p_item_id, v_uid, v_note)
  returning id into v_id;

  -- A flagged image leaves the flagger's queue for good, but stays open for
  -- other contributors and readable by staff through report_issues.
  insert into public.vlm_skips (item_id, contributor_id)
  values (p_item_id, v_uid)
  on conflict (item_id, contributor_id) do nothing;

  delete from public.vlm_claims c
   where c.item_id = p_item_id
     and c.contributor_id = v_uid;

  return v_id;
end;
$$;

comment on function public.report_vlm_issue(uuid, text) is
  'Records an image or sample report and skips the sample for that contributor. Staff read the report from report_issues.';

revoke all on function public.report_vlm_issue(uuid, text) from public, anon;
grant execute on function public.report_vlm_issue(uuid, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 8. Commit chunk with kind
-- ----------------------------------------------------------------------------
create or replace function public.vlm_commit_chunk(
  p_batch_id uuid,
  p_chunk_index integer,
  p_start_row bigint,
  p_end_row bigint,
  p_content_hash text,
  p_samples jsonb,
  p_errors jsonb default '[]'::jsonb,
  p_done boolean default false
)
returns table (
  out_loaded_samples integer,
  out_skipped_samples integer,
  out_invalid_rows integer,
  out_next_row bigint,
  out_status text,
  out_already_committed boolean,
  out_errors jsonb
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_batch public.vlm_batches%rowtype;
  v_chunk public.vlm_batch_chunks%rowtype;
  v_sample jsonb;
  v_ord bigint;
  v_row_index bigint;
  v_count integer;
  v_loaded integer := 0;
  v_skipped integer := 0;
  v_invalid integer := 0;
  v_errors jsonb := '[]'::jsonb;
  v_rows_read bigint;
  v_bytes bigint := 0;
  v_used bigint := 0;
  v_pause_bytes bigint := 0;
  v_db_paused boolean;
  v_open_vlm integer;
  v_pause_vlm integer;
  v_chunks_today integer;
  v_max_turns integer;
  v_max_chunk_bytes constant bigint := 5242880;
  v_prefix text;
  v_path text;
  v_ext text;
  v_sha text;
  v_turns jsonb;
  v_turn jsonb;
  v_t_index integer;
  v_role text;
  v_content text;
  v_expected_role text;
  v_turn_count integer;
  v_image_key text;
  v_hash text;
  v_item_id uuid;
  v_reason text;
  v_detail text;
  v_source_row_ids jsonb;
  v_image_ref text;
  v_error jsonb;
  v_error_row_index bigint;
  v_error_reason text;
  v_error_detail text;
  v_new_status text;
begin
  if v_uid is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  if p_batch_id is null then
    raise exception 'VLM_BATCH_NOT_FOUND';
  end if;

  if p_chunk_index is null or p_chunk_index < 0 then
    raise exception 'VLM_INVALID_CHUNK';
  end if;

  if p_start_row is null or p_start_row < 0 or p_end_row is null or p_end_row < p_start_row then
    raise exception 'VLM_INVALID_ROWS';
  end if;

  if p_content_hash is null or p_content_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'VLM_INVALID_CHUNK_HASH';
  end if;

  if p_samples is null or jsonb_typeof(p_samples) <> 'array' then
    raise exception 'VLM_INVALID_SAMPLES';
  end if;

  perform pg_advisory_xact_lock(hashtext('vlm_commit_chunk'));

  select *
    into v_batch
  from public.vlm_batches b
  where b.id = p_batch_id
  for update;

  if not found then
    raise exception 'VLM_BATCH_NOT_FOUND';
  end if;

  -- A retry of a committed chunk returns the stored result.
  select *
    into v_chunk
  from public.vlm_batch_chunks c
  where c.batch_id = p_batch_id
    and c.chunk_index = p_chunk_index;

  if found then
    if v_chunk.content_hash <> p_content_hash then
      raise exception 'VLM_CHUNK_CONFLICT';
    end if;

    return query select
      v_chunk.sample_count,
      0,
      v_chunk.invalid_rows,
      v_batch.next_row,
      v_batch.status,
      true,
      coalesce(
        (
          select jsonb_agg(
                   jsonb_build_object(
                     'row_index', e.row_index,
                     'reason', e.reason,
                     'detail', e.detail
                   )
                   order by e.row_index
                 )
          from (
            select x.row_index, x.reason, x.detail
            from public.vlm_batch_errors x
            where x.batch_id = p_batch_id
              and x.row_index > v_chunk.start_row
              and x.row_index <= v_chunk.end_row
            order by x.row_index
            limit 20
          ) e
        ),
        '[]'::jsonb
      );
    return;
  end if;

  if v_batch.status = 'paused' then
    raise exception 'VLM_PAUSED';
  end if;

  if v_batch.status = 'completed' then
    raise exception 'VLM_COMPLETED';
  end if;

  if v_batch.status <> 'active' then
    raise exception 'VLM_BATCH_CLOSED';
  end if;

  if p_chunk_index <> v_batch.next_chunk_index then
    raise exception 'VLM_CHUNK_OUT_OF_ORDER';
  end if;

  if p_start_row <> v_batch.next_row then
    raise exception 'VLM_ROW_MISMATCH';
  end if;

  v_rows_read := p_end_row - p_start_row;
  if v_rows_read > 5000 then
    raise exception 'VLM_CHUNK_TOO_LARGE';
  end if;

  select count(*)::integer
    into v_count
  from jsonb_array_elements(p_samples) e;

  if v_count > 40 then
    raise exception 'VLM_INVALID_SAMPLES';
  end if;

  -- A chunk where every row was rejected still has to advance, otherwise the
  -- file would stall on a bad run of rows. It needs at least one row error.
  if v_count < 1 and jsonb_array_length(p_errors) < 1 then
    raise exception 'VLM_INVALID_SAMPLES';
  end if;

  if v_count > v_batch.chunk_size then
    raise exception 'VLM_CHUNK_TOO_LARGE';
  end if;

  -- Pause rules. The daily chunk limit is for future non-admin importers;
  -- admins are exempt from it and from nothing else.
  select db_paused into v_db_paused from public.upload_pause_state();
  if v_db_paused then
    raise exception 'VLM_PAUSE_DB';
  end if;

  select count(*)::integer
    into v_open_vlm
  from public.vlm_items i
  where i.status = 'open';
  v_pause_vlm := public.setting_int('upload_pause_open_vlm', 100);
  if v_open_vlm >= v_pause_vlm then
    raise exception 'VLM_PAUSE_QUEUE';
  end if;

  if not public.is_admin() then
    select count(*)::integer
      into v_chunks_today
    from public.vlm_batch_chunks c
    join public.vlm_batches b on b.id = c.batch_id
    where b.created_by = v_uid
      and c.created_at >= now() - interval '24 hours';

    if v_chunks_today >= public.setting_int('vlm_daily_chunks', 40) then
      raise exception 'VLM_DAILY_LIMIT';
    end if;
  end if;

  -- Projected storage: new images only, so a retried path is not counted twice.
  select coalesce(sum((e.value ->> 'imageBytes')::bigint), 0)::bigint
    into v_bytes
  from jsonb_array_elements(p_samples) e
  where (e.value ->> 'imageBytes') ~ '^[0-9]+$';

  if v_bytes > v_max_chunk_bytes then
    raise exception 'VLM_CHUNK_TOO_LARGE';
  end if;

  select used_bytes, pause_bytes into v_used, v_pause_bytes
  from public.vlm_storage_status();

  if v_used + v_bytes > v_pause_bytes then
    raise exception 'VLM_STORAGE_FULL';
  end if;

  v_max_turns := public.setting_int('vlm_max_turns', 20);
  if v_max_turns < 2 or v_max_turns > 60 then
    v_max_turns := 20;
  end if;

  v_prefix := v_uid::text || '/' || p_batch_id::text || '/';

  -- Row errors the browser found before it built the samples: a missing image,
  -- a bad row, a pair past the turn cap. They are recorded so a reload keeps
  -- the same report, and they count as invalid rows for this chunk.
  if p_errors is null or jsonb_typeof(p_errors) <> 'array' then
    raise exception 'VLM_INVALID_ERRORS';
  end if;

  if jsonb_array_length(p_errors) > 500 then
    raise exception 'VLM_INVALID_ERRORS';
  end if;

  for v_error, v_ord in
    select e.value, e.ord
    from jsonb_array_elements(p_errors) with ordinality as e(value, ord)
  loop
    v_error_row_index := case
      when (v_error ->> 'rowIndex') ~ '^[0-9]+$' then (v_error ->> 'rowIndex')::bigint
      else null
    end;
    v_error_reason := left(nullif(btrim(coalesce(v_error ->> 'reason', '')), ''), 120);
    v_error_detail := left(nullif(btrim(coalesce(v_error ->> 'detail', '')), ''), 300);

    if v_error_row_index is null
       or v_error_row_index < 1
       or v_error_row_index <= p_start_row
       or v_error_row_index > p_end_row
       or v_error_reason is null then
      raise exception 'VLM_INVALID_ERRORS';
    end if;

    insert into public.vlm_batch_errors (batch_id, row_index, reason, detail)
    values (p_batch_id, v_error_row_index, v_error_reason, v_error_detail)
    on conflict (batch_id, row_index) do nothing;

    v_invalid := v_invalid + 1;

    if jsonb_array_length(v_errors) < 20 then
      v_errors := v_errors || jsonb_build_array(
        jsonb_build_object(
          'row_index', v_error_row_index,
          'reason', v_error_reason,
          'detail', v_error_detail
        )
      );
    end if;
  end loop;

  for v_sample, v_ord in
    select e.value, e.ord
    from jsonb_array_elements(p_samples) with ordinality as e(value, ord)
  loop
    v_reason := null;
    v_detail := null;
    v_row_index := null;
    v_path := null;
    v_turns := null;
    v_source_row_ids := '[]'::jsonb;
    v_image_ref := null;

    if jsonb_typeof(v_sample) <> 'object' then
      v_reason := 'not_an_object';
    else
      v_row_index := case
        when (v_sample ->> 'rowIndex') ~ '^[0-9]+$' then (v_sample ->> 'rowIndex')::bigint
        else null
      end;

      if v_row_index is null or v_row_index < 1 then
        v_reason := 'invalid_row_index';
      end if;
    end if;

    if v_reason is null then
      v_path := v_sample ->> 'imagePath';
      v_ext := v_sample ->> 'imageExt';
      v_sha := lower(coalesce(v_sample ->> 'imageSha256', ''));
      v_turns := v_sample -> 'turns';
      v_image_ref := v_sample ->> 'imageRef';

      if v_path is null
         or not starts_with(v_path, v_prefix)
         or v_path !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9]{6}\.(webp|jpg)$' then
        v_reason := 'invalid_image_path';
      elsif v_ext not in ('webp', 'jpg')
         or right(v_path, char_length(v_ext) + 1) <> '.' || v_ext then
        v_reason := 'invalid_image_ext';
      elsif split_part(v_path, '/', 3) <> (lpad(v_row_index::text, 6, '0') || '.' || v_ext) then
        v_reason := 'invalid_image_path';
      elsif v_sha !~ '^[0-9a-f]{64}$' then
        v_reason := 'invalid_image_sha256';
      elsif coalesce(v_sample ->> 'imageWidth', '') !~ '^[0-9]+$'
         or coalesce(v_sample ->> 'imageHeight', '') !~ '^[0-9]+$'
         or coalesce(v_sample ->> 'imageBytes', '') !~ '^[0-9]+$'
         or (v_sample ->> 'imageWidth')::integer < 1
         or (v_sample ->> 'imageHeight')::integer < 1
         or (v_sample ->> 'imageBytes')::integer < 1
         or (v_sample ->> 'imageBytes')::integer > v_max_chunk_bytes then
        v_reason := 'invalid_image_size';
      elsif v_image_ref is null or btrim(v_image_ref) = '' then
        v_reason := 'missing_image_identity';
      elsif jsonb_typeof(v_sample -> 'sourceRowIds') = 'array'
         and jsonb_array_length(v_sample -> 'sourceRowIds') > 500 then
        v_reason := 'source_row_ids_too_long';
      elsif v_turns is null or jsonb_typeof(v_turns) <> 'array' then
        v_reason := 'invalid_turns';
      end if;
    end if;

    if v_reason is null then
      v_turn_count := jsonb_array_length(v_turns);

      if v_turn_count < 2 then
        v_reason := 'too_few_turns';
      elsif v_turn_count > v_max_turns then
        v_reason := 'too_many_turns';
      elsif v_turn_count % 2 <> 0 then
        v_reason := 'must_end_assistant';
      end if;
    end if;

    if v_reason is null then
      for v_t_index in 0 .. v_turn_count - 1 loop
        v_turn := v_turns -> v_t_index;
        v_role := v_turn ->> 'role';
        v_content := v_turn ->> 'content';
        v_expected_role := case when v_t_index % 2 = 0 then 'user' else 'assistant' end;

        if v_role is distinct from v_expected_role then
          v_reason := 'roles_not_alternating';
          exit;
        end if;

        if v_content is null or btrim(v_content) = '' then
          v_reason := 'missing_content';
          exit;
        end if;

        if char_length(v_content) > 4000 then
          v_reason := 'content_too_long';
          exit;
        end if;
      end loop;
    end if;

    if v_reason is null then
      if jsonb_typeof(v_sample -> 'sourceRowIds') = 'array' then
        v_source_row_ids := v_sample -> 'sourceRowIds';
      end if;

      v_image_key := case
        when lower(coalesce(v_sample ->> 'imageSourceSha256', '')) ~ '^[0-9a-f]{64}$'
          then 'sha256:' || lower(v_sample ->> 'imageSourceSha256')
        else 'ref:' || lower(public.vlm_normalize(v_image_ref))
      end;

      v_hash := public.vlm_english_hash(v_image_key, v_turns);

      begin
        insert into public.vlm_items as i (
          english,
          english_hash,
          status,
          target_count,
          kind,
          image_path,
          image_ext,
          image_width,
          image_height,
          image_bytes,
          image_sha256,
          original_image_name,
          source_name,
          source_row_ids,
          source_item_id,
          image_url,
          image_source_sha256,
          license,
          attribution,
          batch_id,
          row_index
        ) values (
          jsonb_build_object('turns', v_turns),
          v_hash,
          'open',
          v_batch.target_count,
          case when v_sample ->> 'kind' = 'caption' then 'caption' else 'qa' end,
          v_path,
          v_ext,
          (v_sample ->> 'imageWidth')::integer,
          (v_sample ->> 'imageHeight')::integer,
          (v_sample ->> 'imageBytes')::integer,
          v_sha,
          left(nullif(btrim(coalesce(v_sample ->> 'originalImageName', '')), ''), 255),
          left(nullif(btrim(coalesce(v_sample ->> 'sourceName', '')), ''), 160),
          v_source_row_ids,
          left(nullif(btrim(coalesce(v_sample ->> 'sourceItemId', '')), ''), 120),
          left(nullif(btrim(coalesce(v_sample ->> 'imageUrl', '')), ''), 2000),
          case
            when lower(coalesce(v_sample ->> 'imageSourceSha256', '')) ~ '^[0-9a-f]{64}$'
              then lower(v_sample ->> 'imageSourceSha256')
            else null
          end,
          left(nullif(btrim(coalesce(v_sample ->> 'license', '')), ''), 120),
          left(nullif(btrim(coalesce(v_sample ->> 'attribution', '')), ''), 300),
          p_batch_id,
          v_row_index
        )
        on conflict (english_hash) do nothing
        returning i.id into v_item_id;

        if v_item_id is null then
          v_skipped := v_skipped + 1;

          insert into public.vlm_batch_errors (batch_id, row_index, reason, detail)
          values (p_batch_id, v_row_index, 'duplicate_hash', null)
          on conflict (batch_id, row_index) do nothing;

          if jsonb_array_length(v_errors) < 20 then
            v_errors := v_errors || jsonb_build_array(
              jsonb_build_object('row_index', v_row_index, 'reason', 'duplicate_hash', 'detail', null)
            );
          end if;
        else
          v_loaded := v_loaded + 1;
        end if;
      exception when others then
        v_invalid := v_invalid + 1;

        insert into public.vlm_batch_errors (batch_id, row_index, reason, detail)
        values (p_batch_id, v_row_index, 'insert_failed', left(sqlerrm, 300))
        on conflict (batch_id, row_index) do nothing;

        if jsonb_array_length(v_errors) < 20 then
          v_errors := v_errors || jsonb_build_array(
            jsonb_build_object('row_index', v_row_index, 'reason', 'insert_failed', 'detail', left(sqlerrm, 300))
          );
        end if;
      end;
    else
      v_invalid := v_invalid + 1;

      insert into public.vlm_batch_errors (batch_id, row_index, reason, detail)
      values (p_batch_id, coalesce(v_row_index, p_start_row + v_ord), left(v_reason, 120), left(v_detail, 300))
      on conflict (batch_id, row_index) do nothing;

      if jsonb_array_length(v_errors) < 20 then
        v_errors := v_errors || jsonb_build_array(
          jsonb_build_object(
            'row_index', coalesce(v_row_index, p_start_row + v_ord),
            'reason', v_reason,
            'detail', left(v_detail, 300)
          )
        );
      end if;
    end if;
  end loop;

  insert into public.vlm_batch_chunks (
    batch_id,
    chunk_index,
    start_row,
    end_row,
    content_hash,
    sample_count,
    rows_read,
    skipped_rows,
    invalid_rows
  ) values (
    p_batch_id,
    p_chunk_index,
    p_start_row,
    p_end_row,
    p_content_hash,
    v_loaded,
    v_rows_read,
    v_skipped,
    v_invalid
  );

  update public.vlm_batches b
     set next_row = p_end_row,
         next_chunk_index = p_chunk_index + 1,
         loaded_samples = b.loaded_samples + v_loaded,
         loaded_rows = b.loaded_rows + v_rows_read,
         skipped_rows = b.skipped_rows + v_skipped,
         invalid_rows = b.invalid_rows + v_invalid,
         status = case when coalesce(p_done, false) then 'completed' else b.status end,
         completed_at = case
           when coalesce(p_done, false) then coalesce(b.completed_at, now())
           else b.completed_at
         end,
         updated_at = now()
   where b.id = p_batch_id
   returning b.status into v_new_status;

  return query select
    v_loaded,
    v_skipped,
    v_invalid,
    p_end_row,
    v_new_status,
    false,
    v_errors;
end;
$$;

comment on function public.vlm_commit_chunk(uuid, integer, bigint, bigint, text, jsonb, jsonb, boolean) is
  'Validates and inserts one chunk of already grouped samples. Recomputes the English hash from the image identity and the turns, and stores the sample kind.';

revoke all on function public.vlm_commit_chunk(uuid, integer, bigint, bigint, text, jsonb, jsonb, boolean) from public, anon;
grant execute on function public.vlm_commit_chunk(uuid, integer, bigint, bigint, text, jsonb, jsonb, boolean) to authenticated;
