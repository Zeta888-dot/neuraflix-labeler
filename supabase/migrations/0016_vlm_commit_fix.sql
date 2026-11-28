-- 0016_vlm_commit_fix.sql
--
-- Fix the chunk commit function on databases that already applied 0015.
-- PostgreSQL has starts_with(text, text) but no ends_with(text, text), so the
-- original suffix check raised "function ends_with(text, text) does not exist"
-- and every chunk failed after its images had already been uploaded. The body
-- below is the same function with a portable right(...) suffix check.
--
-- The function is the only object replaced. No table, policy or bucket changes.
-- Run this file in the Supabase SQL editor once; it is safe to run again.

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
  'Validates and inserts one chunk of already grouped samples. Recomputes the English hash from the image identity and the turns.';

revoke all on function public.vlm_commit_chunk(uuid, integer, bigint, bigint, text, jsonb, jsonb, boolean) from public, anon;
grant execute on function public.vlm_commit_chunk(uuid, integer, bigint, bigint, text, jsonb, jsonb, boolean) to authenticated;
