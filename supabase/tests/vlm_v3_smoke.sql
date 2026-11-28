-- vlm_v3_smoke.sql
--
-- V3 smoke test for 0017_vlm_drafts.sql. Run this in the Supabase SQL editor
-- after 0016 and 0017. Everything runs inside one transaction and is rolled
-- back, so it does not leave samples, claims, reports or settings behind.
--
-- The script uses the SQL editor's owner connection for setup, and sets the
-- request.jwt.claims value so auth.uid() sees a real profile. It does not
-- switch to the authenticated role; the security definer RPCs behave the same
-- because they read auth.uid().

begin;

do $$
declare
  v_user uuid;
  v_user2 uuid;
  v_batch uuid;
  v_batch2 uuid;
  v_item uuid;
  v_item2 uuid;
  v_item3 uuid;
  v_translation uuid;
  v_report uuid;
  v_claim record;
  v_status record;
  v_commit record;
  v_expires timestamptz;
  v_count integer;
  v_prompt text;
  v_image_key text;
  v_turns jsonb;
  v_final jsonb;
  v_bad jsonb;
  v_kind text;
  v_hash text;
begin
  select p.id into v_user
    from public.profiles p
   order by p.created_at, p.id
   limit 1;

  if v_user is null then
    raise exception 'VLM V3 smoke needs at least one profile. Sign in once, then run it again.';
  end if;

  select p.id into v_user2
    from public.profiles p
   where p.id <> v_user
   order by p.created_at, p.id
   limit 1;

  perform set_config('request.jwt.claim.sub', v_user::text, true);
  perform set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_user, 'role', 'authenticated')::text,
    true
  );

  -- Keep the smoke independent of the real quota and pause settings.
  insert into public.app_settings (key, value) values
    ('db_quota_mb', '100000'),
    ('upload_pause_db_percent', '100'),
    ('vlm_quota_mb', '100000'),
    ('upload_pause_vlm_percent', '100'),
    ('upload_pause_open_vlm', '100000')
  on conflict (key) do update
    set value = excluded.value,
        updated_at = now();

  select coalesce(
           nullif(btrim(s.value), ''),
           'دا انځور بیان کړئ.'
         )
    into v_prompt
    from public.app_settings s
   where s.key = 'vlm_caption_prompt';

  if v_prompt is null then
    v_prompt := 'دا انځور بیان کړئ.';
  end if;

  insert into public.vlm_batches (
    created_by,
    file_name,
    file_size,
    file_hash,
    source_name,
    status,
    chunk_size,
    target_count
  ) values (
    v_user,
    'v3 smoke.csv',
    1024,
    lpad(to_hex((random() * 1000000000)::bigint), 64, '0'),
    'v3 smoke',
    'active',
    5,
    1
  ) returning id into v_batch;

  -- A question and answer sample.
  v_turns := jsonb_build_array(
    jsonb_build_object('role', 'user', 'content', E'<image>\nWhat is this?'),
    jsonb_build_object('role', 'assistant', 'content', 'A market street.')
  );

  insert into public.vlm_items (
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
    source_name,
    source_row_ids,
    batch_id,
    row_index,
    created_at
  ) values (
    jsonb_build_object('turns', v_turns),
    public.vlm_english_hash('smoke:qa:1', v_turns),
    'open',
    1,
    'qa',
    v_user::text || '/' || v_batch::text || '/000001.webp',
    'webp',
    800,
    600,
    12345,
    repeat('a', 64),
    'v3 smoke',
    jsonb_build_array(1),
    v_batch,
    1,
    timestamptz '1990-01-01 00:00:00+00'
  ) returning id into v_item;

  -- A second question and answer sample, used for flag and claim conflicts.
  v_turns := jsonb_build_array(
    jsonb_build_object('role', 'user', 'content', E'<image>\nWhat colour is the door?'),
    jsonb_build_object('role', 'assistant', 'content', 'The door is blue.')
  );

  insert into public.vlm_items (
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
    source_name,
    source_row_ids,
    batch_id,
    row_index,
    created_at
  ) values (
    jsonb_build_object('turns', v_turns),
    public.vlm_english_hash('smoke:qa:2', v_turns),
    'open',
    1,
    'qa',
    v_user::text || '/' || v_batch::text || '/000002.webp',
    'webp',
    800,
    600,
    12345,
    repeat('b', 64),
    'v3 smoke',
    jsonb_build_array(2),
    v_batch,
    2,
    timestamptz '1990-01-01 00:00:01+00'
  ) returning id into v_item2;

  -- A caption sample. The user turn is the Khowar prompt from the setting.
  v_turns := jsonb_build_array(
    jsonb_build_object(
      'role',
      'user',
      'content',
      '<image>' || E'\n' || v_prompt
    ),
    jsonb_build_object('role', 'assistant', 'content', 'A market street in the morning.')
  );

  insert into public.vlm_items (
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
    source_name,
    source_row_ids,
    batch_id,
    row_index,
    created_at
  ) values (
    jsonb_build_object('turns', v_turns),
    public.vlm_english_hash('smoke:caption:1', v_turns),
    'open',
    1,
    'caption',
    v_user::text || '/' || v_batch::text || '/000003.webp',
    'webp',
    800,
    600,
    12345,
    repeat('c', 64),
    'v3 smoke',
    jsonb_build_array(3),
    v_batch,
    3,
    timestamptz '1990-01-01 00:00:02+00'
  ) returning id into v_item3;

  -- 1. Work status and claim. The claim is serialized and returns out_kind.
  select * into v_status from public.vlm_work_status();
  if v_status.out_paused then
    raise exception 'smoke: work status paused before any pause setting: %', v_status.out_reason;
  end if;
  if v_status.out_hourly_limit <> 60 then
    raise exception 'smoke: hourly limit is %, expected 60', v_status.out_hourly_limit;
  end if;

  select * into v_claim from public.claim_next_vlm();
  if not found then
    raise exception 'smoke: claim_next_vlm returned no sample while three are open';
  end if;
  if v_claim.out_kind not in ('qa', 'caption') then
    raise exception 'smoke: claim kind is %', v_claim.out_kind;
  end if;
  perform public.release_vlm_claim(v_claim.out_item_id);

  -- 2. Renew a specific claim.
  v_expires := public.renew_vlm_claim(v_item);
  if v_expires is null or v_expires <= now() then
    raise exception 'smoke: renew_vlm_claim returned an expired claim';
  end if;

  -- 3. An unchanged machine draft is rejected, not stored as human.
  v_bad := jsonb_build_array(
    jsonb_build_object(
      'role', 'user',
      'content', E'<image>\nدا څه دي؟',
      'draft', E'<image>\nدا څه دي؟'
    ),
    jsonb_build_object(
      'role', 'assistant',
      'content', 'دا یو بازار دی',
      'draft', 'دا یو بازار دی'
    )
  );

  begin
    perform public.submit_vlm_translation(v_item, v_bad);
    raise exception 'smoke: an unchanged machine draft was accepted';
  exception
    when others then
      if sqlerrm not like 'DRAFT_UNCHANGED%' then
        raise;
      end if;
  end;

  -- 4. An edited machine draft stores per-turn draft, source and distance.
  v_final := jsonb_build_array(
    jsonb_build_object(
      'role', 'user',
      'content', E'<image>\nدا څه دي؟',
      'draft', E'<image>\nدا څه دي؟!'
    ),
    jsonb_build_object(
      'role', 'assistant',
      'content', 'دا یو بازار دی',
      'draft', 'دا یو بازار'
    )
  );

  v_translation := public.submit_vlm_translation(v_item, v_final);
  if v_translation is null then
    raise exception 'smoke: submit_vlm_translation returned no id';
  end if;

  select count(*)::integer into v_count
    from public.vlm_translation_turns t
   where t.translation_id = v_translation;
  if v_count <> 2 then
    raise exception 'smoke: expected 2 translation turns, found %', v_count;
  end if;

  select count(*)::integer into v_count
    from public.vlm_translation_turns t
   where t.translation_id = v_translation
     and t.translation_source = 'ai_draft_edited'
     and t.edit_distance > 0
     and t.draft_text is not null;
  if v_count <> 2 then
    raise exception 'smoke: expected 2 edited draft turns, found %', v_count;
  end if;

  select status into v_kind from public.vlm_items where id = v_item;
  if v_kind <> 'complete' then
    raise exception 'smoke: submitted target was not completed, status %', v_kind;
  end if;

  select * into v_status from public.vlm_work_status();
  if v_status.out_submissions_last_hour < 1 then
    raise exception 'smoke: work status did not count the submission';
  end if;

  -- 5. A caption prompt is fixed. Changing it is rejected.
  v_expires := public.renew_vlm_claim(v_item3);

  v_bad := jsonb_build_array(
    jsonb_build_object(
      'role', 'user',
      'content', '<image>' || E'\n' || v_prompt || ' بل'
    ),
    jsonb_build_object('role', 'assistant', 'content', 'دا یو بازار دی')
  );

  begin
    perform public.submit_vlm_translation(v_item3, v_bad);
    raise exception 'smoke: a changed Khowar caption prompt was accepted';
  exception
    when others then
      if sqlerrm not like 'INVALID_TURNS: turn 1 changed the fixed caption prompt%' then
        raise;
      end if;
  end;

  v_final := jsonb_build_array(
    jsonb_build_object(
      'role', 'user',
      'content', '<image>' || E'\n' || v_prompt
    ),
    jsonb_build_object('role', 'assistant', 'content', 'دا یو بازار دی')
  );

  v_translation := public.submit_vlm_translation(v_item3, v_final);
  if v_translation is null then
    raise exception 'smoke: caption submission returned no id';
  end if;

  select count(*)::integer into v_count
    from public.vlm_translation_turns t
   where t.translation_id = v_translation
     and t.turn_index = 0
     and t.translation_source = 'human'
     and t.final_text = '<image>' || E'\n' || v_prompt;
  if v_count <> 1 then
    raise exception 'smoke: the fixed caption prompt was not stored as human text';
  end if;

  -- 6. A live claim cannot be renewed by a second contributor.
  v_expires := public.renew_vlm_claim(v_item2);

  if v_user2 is not null then
    perform set_config('request.jwt.claim.sub', v_user2::text, true);
    perform set_config(
      'request.jwt.claims',
      jsonb_build_object('sub', v_user2, 'role', 'authenticated')::text,
      true
    );

    begin
      perform public.renew_vlm_claim(v_item2);
      raise exception 'smoke: a second contributor renewed a live claim';
    exception
      when others then
        if sqlerrm not like 'CLAIMED_BY_OTHER%' then
          raise;
        end if;
    end;

    perform set_config('request.jwt.claim.sub', v_user::text, true);
    perform set_config(
      'request.jwt.claims',
      jsonb_build_object('sub', v_user, 'role', 'authenticated')::text,
      true
    );
  end if;

  -- 7. Flag records a report, skips the item for this contributor and releases
  --    the claim. The item stays open for other contributors.
  v_report := public.report_vlm_issue(v_item2, 'Image unclear or unsuitable');

  if v_report is null then
    raise exception 'smoke: report_vlm_issue returned no id';
  end if;

  select count(*)::integer into v_count
    from public.report_issues r
   where r.id = v_report
     and r.kind = 'vlm'
     and r.item_id = v_item2
     and r.contributor_id = v_user;
  if v_count <> 1 then
    raise exception 'smoke: the VLM report row is missing';
  end if;

  select count(*)::integer into v_count
    from public.vlm_skips s
   where s.item_id = v_item2
     and s.contributor_id = v_user;
  if v_count <> 1 then
    raise exception 'smoke: flag did not create the contributor skip';
  end if;

  select count(*)::integer into v_count
    from public.vlm_claims c
   where c.item_id = v_item2
     and c.contributor_id = v_user;
  if v_count <> 0 then
    raise exception 'smoke: flag did not release the claim';
  end if;

  select status into v_kind from public.vlm_items where id = v_item2;
  if v_kind <> 'open' then
    raise exception 'smoke: flag retired the item for everyone, status %', v_kind;
  end if;

  begin
    perform public.renew_vlm_claim(v_item2);
    raise exception 'smoke: a flagged item was claimed again';
  exception
    when others then
      if sqlerrm not like 'CLAIM_EXPIRED%' then
        raise;
      end if;
  end;

  -- Start over restores the queue entry.
  perform public.clear_vlm_skips();
  v_expires := public.renew_vlm_claim(v_item2);
  if v_expires is null then
    raise exception 'smoke: clear_vlm_skips did not restore the item';
  end if;
  perform public.release_vlm_claim(v_item2);

  -- 8. Kind aware commit chunk. The caller must be an admin for this RPC.
  update public.profiles set role = 'admin' where id = v_user;

  insert into public.vlm_batches (
    created_by,
    file_name,
    file_size,
    file_hash,
    source_name,
    status,
    chunk_size,
    target_count
  ) values (
    v_user,
    'v3 smoke commit.csv',
    1024,
    lpad(to_hex((random() * 1000000000)::bigint), 64, '0'),
    'v3 smoke commit',
    'active',
    5,
    1
  ) returning id into v_batch2;

  v_turns := jsonb_build_array(
    jsonb_build_object('role', 'user', 'content', '<image>' || E'\n' || v_prompt),
    jsonb_build_object('role', 'assistant', 'content', 'A market street in the morning.')
  );

  select * into v_commit
    from public.vlm_commit_chunk(
      v_batch2,
      0,
      0,
      1,
      repeat('d', 64),
      jsonb_build_array(
        jsonb_build_object(
          'rowIndex', 1,
          'imagePath', v_user::text || '/' || v_batch2::text || '/000001.webp',
          'imageExt', 'webp',
          'imageSha256', repeat('e', 64),
          'imageWidth', 800,
          'imageHeight', 600,
          'imageBytes', 12345,
          'imageRef', 'smoke:caption:commit',
          'sourceRowIds', jsonb_build_array(1),
          'sourceName', 'v3 smoke commit',
          'kind', 'caption',
          'turns', v_turns
        )
      ),
      '[]'::jsonb,
      true
    );

  if v_commit.out_loaded_samples <> 1 then
    raise exception 'smoke: commit loaded % samples, expected 1', v_commit.out_loaded_samples;
  end if;
  if v_commit.out_status <> 'completed' then
    raise exception 'smoke: commit status is %, expected completed', v_commit.out_status;
  end if;

  select count(*)::integer into v_count
    from public.vlm_items i
   where i.batch_id = v_batch2
     and i.kind = 'caption';
  if v_count <> 1 then
    raise exception 'smoke: commit did not store the caption kind';
  end if;

  -- 9. Pause reasons are readable and the claim is blocked.
  update public.app_settings set value = '0' where key = 'upload_pause_db_percent';
  select * into v_status from public.vlm_work_status();
  if not v_status.out_paused or v_status.out_reason <> 'database' then
    raise exception 'smoke: database pause was not reported';
  end if;

  begin
    perform public.claim_next_vlm();
    raise exception 'smoke: claim ignored the database pause';
  exception
    when others then
      if sqlerrm not like 'VLM_PAUSE_DB%' then
        raise;
      end if;
  end;

  update public.app_settings set value = '100' where key = 'upload_pause_db_percent';
  update public.app_settings set value = '1' where key = 'vlm_quota_mb';
  update public.app_settings set value = '1' where key = 'upload_pause_vlm_percent';
  select * into v_status from public.vlm_work_status();
  if not v_status.out_paused or v_status.out_reason <> 'storage' then
    raise exception 'smoke: storage pause was not reported';
  end if;

  begin
    perform public.claim_next_vlm();
    raise exception 'smoke: claim ignored the storage pause';
  exception
    when others then
      if sqlerrm not like 'VLM_PAUSE_STORAGE%' then
        raise;
      end if;
  end;

  update public.app_settings set value = '100000' where key = 'vlm_quota_mb';
  update public.app_settings set value = '100' where key = 'upload_pause_vlm_percent';
  update public.app_settings set value = '1' where key = 'upload_pause_open_vlm';
  select * into v_status from public.vlm_work_status();
  if v_status.out_paused then
    raise exception 'smoke: the open import queue paused contributors';
  end if;
  if v_status.out_open_pause <> 1 then
    raise exception 'smoke: work status did not report the open queue threshold';
  end if;

  raise notice 'VLM V3 smoke passed';
end;
$$;

rollback;
