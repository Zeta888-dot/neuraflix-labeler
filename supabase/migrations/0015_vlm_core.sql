-- ============================================================================
-- NeuraFlix Labeler: VLM (image + text) core (Phase V1)
-- ============================================================================
-- How to run
--   1. Open your Supabase project dashboard.
--   2. Go to SQL Editor, create a new query, paste this whole file, and Run.
--   3. It is safe to run again (IF NOT EXISTS / CREATE OR REPLACE / guarded
--      drops and inserts).
--   4. Nothing in this repo runs it for you.
--
-- What this file changes
--   - vlm_batches, vlm_batch_chunks, vlm_batch_errors: the chunked import of a
--     prepared dataset. One image is one sample and may carry many turns.
--   - vlm_items: one row per image. Source provenance columns keep the dataset
--     name, source row ids, image url, source sha256, license and attribution.
--   - vlm_translations, vlm_claims, vlm_skips, vlm_deletions.
--   - The private vlm-images bucket and its policies.
--   - vlm_quota_mb (default 250), chunk, turn and pause settings.
--   - Admin import and delete RPCs, plus the contributor queue:
--     claim_next_vlm, skip_vlm_item, clear_vlm_skips, skipped_vlm_count,
--     release_vlm_claim, submit_vlm_translation, report_vlm_issue.
--
-- Important
--   - No OCR, instruction or conversation table is altered. review_log and the
--     review functions are changed later, in 0018_vlm_review.sql.
--   - Direct table access is revoked. The security definer RPCs are the only
--     writers, and the only readers of item rows.
--   - An image is one object. Re-importing the same image reuses the same
--     object path (batch id plus row index), never a second copy.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 1. Import tracking
-- ----------------------------------------------------------------------------
create table if not exists public.vlm_batches (
  id uuid primary key default gen_random_uuid(),
  created_by uuid not null references public.profiles (id) on delete cascade,
  file_name text not null check (char_length(file_name) between 1 and 255),
  file_size bigint not null check (file_size > 0),
  file_hash text not null check (file_hash ~ '^[0-9a-f]{64}$'),
  source_name text check (source_name is null or char_length(source_name) between 1 and 160),
  status text not null default 'active'
    check (status in ('active', 'paused', 'completed', 'failed', 'abandoned')),
  chunk_size integer not null default 20 check (chunk_size between 5 and 40),
  target_count integer not null default 1 check (target_count between 1 and 5),
  next_chunk_index integer not null default 0 check (next_chunk_index >= 0),
  next_row bigint not null default 0 check (next_row >= 0),
  loaded_rows bigint not null default 0 check (loaded_rows >= 0),
  loaded_samples integer not null default 0 check (loaded_samples >= 0),
  skipped_rows bigint not null default 0 check (skipped_rows >= 0),
  invalid_rows bigint not null default 0 check (invalid_rows >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);

comment on table public.vlm_batches is
  'One browser import session for one prepared file. file_hash makes reselecting the same file resume it.';

create unique index if not exists vlm_batches_file_hash_key
  on public.vlm_batches (file_hash);

create index if not exists vlm_batches_created_idx
  on public.vlm_batches (created_at desc, id desc);

create table if not exists public.vlm_batch_chunks (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.vlm_batches (id) on delete cascade,
  chunk_index integer not null check (chunk_index >= 0),
  start_row bigint not null check (start_row >= 0),
  end_row bigint not null check (end_row >= start_row),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  sample_count integer not null default 0 check (sample_count >= 0),
  rows_read bigint not null default 0 check (rows_read >= 0),
  skipped_rows bigint not null default 0 check (skipped_rows >= 0),
  invalid_rows bigint not null default 0 check (invalid_rows >= 0),
  created_at timestamptz not null default now()
);

comment on table public.vlm_batch_chunks is
  'Committed row range. start_row and end_row are 0 based and end_row is exclusive. A retry with the same chunk_index and content_hash returns the stored counts.';

create unique index if not exists vlm_batch_chunks_index_key
  on public.vlm_batch_chunks (batch_id, chunk_index);

create index if not exists vlm_batch_chunks_created_idx
  on public.vlm_batch_chunks (created_at desc);

create table if not exists public.vlm_batch_errors (
  id bigint generated always as identity primary key,
  batch_id uuid not null references public.vlm_batches (id) on delete cascade,
  row_index bigint not null check (row_index >= 1),
  reason text not null check (char_length(reason) between 1 and 120),
  detail text check (detail is null or char_length(detail) <= 300),
  created_at timestamptz not null default now()
);

comment on table public.vlm_batch_errors is
  'One row per rejected source row, or per pair dropped by the turn cap. detail is short, never the whole row.';

create unique index if not exists vlm_batch_errors_row_key
  on public.vlm_batch_errors (batch_id, row_index);

create index if not exists vlm_batch_errors_batch_idx
  on public.vlm_batch_errors (batch_id, row_index);


-- ----------------------------------------------------------------------------
-- 2. Items and translations
-- ----------------------------------------------------------------------------
create table if not exists public.vlm_items (
  id uuid primary key default gen_random_uuid(),
  english jsonb not null,
  english_hash text not null,
  status text not null default 'open'
    check (status in ('open', 'complete', 'retired')),
  target_count integer not null default 1 check (target_count >= 1),
  image_path text not null,
  image_ext text not null check (image_ext in ('webp', 'jpg')),
  image_width integer not null check (image_width > 0),
  image_height integer not null check (image_height > 0),
  image_bytes integer not null check (image_bytes between 1 and 5242880),
  image_sha256 text not null check (image_sha256 ~ '^[0-9a-f]{64}$'),
  original_image_name text check (original_image_name is null or char_length(original_image_name) <= 255),
  image_exported_at timestamptz,
  image_purged_at timestamptz,
  source_name text check (source_name is null or char_length(source_name) <= 160),
  source_row_ids jsonb not null default '[]'::jsonb,
  source_item_id text check (source_item_id is null or char_length(source_item_id) <= 120),
  image_url text check (image_url is null or char_length(image_url) <= 2000),
  image_source_sha256 text
    check (image_source_sha256 is null or image_source_sha256 ~ '^[0-9a-f]{64}$'),
  license text check (license is null or char_length(license) <= 120),
  attribution text check (attribution is null or char_length(attribution) <= 300),
  batch_id uuid not null references public.vlm_batches (id) on delete cascade,
  row_index bigint not null check (row_index >= 1),
  created_at timestamptz not null default now()
);

comment on table public.vlm_items is
  'One image and its English turns. english_hash covers the image identity and the turn sequence, so the same text under a different image is a different sample.';

create unique index if not exists vlm_items_english_hash_key
  on public.vlm_items (english_hash);

create unique index if not exists vlm_items_image_path_key
  on public.vlm_items (image_path);

create unique index if not exists vlm_items_batch_row_key
  on public.vlm_items (batch_id, row_index);

create index if not exists vlm_items_status_idx
  on public.vlm_items (status, created_at, id);

create index if not exists vlm_items_batch_idx
  on public.vlm_items (batch_id);

create index if not exists vlm_items_unpurged_idx
  on public.vlm_items (image_purged_at)
  where image_purged_at is null;

create table if not exists public.vlm_translations (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.vlm_items (id) on delete cascade,
  contributor_id uuid not null references public.profiles (id) on delete cascade,
  turns jsonb not null,
  status text not null default 'draft'
    check (status in ('draft', 'submitted', 'approved', 'rejected')),
  reviewer_id uuid references public.profiles (id) on delete set null,
  review_note text,
  reviewer_edited boolean not null default false,
  created_at timestamptz not null default now(),
  submitted_at timestamptz,
  approved_at timestamptz,
  exported_at timestamptz
);

comment on table public.vlm_translations is
  'Khowar turns with the same roles and count as the English item. Only submit_vlm_translation inserts rows.';

create unique index if not exists vlm_translations_item_contributor_key
  on public.vlm_translations (item_id, contributor_id);

create index if not exists vlm_translations_status_idx
  on public.vlm_translations (status, submitted_at desc);

create index if not exists vlm_translations_contributor_idx
  on public.vlm_translations (contributor_id, status);

create table if not exists public.vlm_claims (
  item_id uuid not null references public.vlm_items (id) on delete cascade,
  contributor_id uuid not null references public.profiles (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  primary key (item_id, contributor_id)
);

comment on table public.vlm_claims is
  'A 30 minute claim on one sample. Isolated from the instruction and conversation claims on purpose.';

create index if not exists vlm_claims_contributor_idx
  on public.vlm_claims (contributor_id, expires_at desc);

create table if not exists public.vlm_skips (
  item_id uuid not null references public.vlm_items (id) on delete cascade,
  contributor_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (item_id, contributor_id)
);

comment on table public.vlm_skips is
  'Samples a contributor skipped. claim_next_vlm excludes them until Start over.';

create index if not exists vlm_skips_contributor_idx
  on public.vlm_skips (contributor_id);

create table if not exists public.vlm_deletions (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid,
  file_name text,
  actor_id uuid not null references public.profiles (id) on delete cascade,
  include_work boolean not null default false,
  deleted_items integer not null default 0 check (deleted_items >= 0),
  deleted_translations integer not null default 0 check (deleted_translations >= 0),
  deleted_exported integer not null default 0 check (deleted_exported >= 0),
  deleted_claims integer not null default 0 check (deleted_claims >= 0),
  deleted_reviews integer not null default 0 check (deleted_reviews >= 0),
  remaining_items integer not null default 0 check (remaining_items >= 0),
  batch_removed boolean not null default false,
  image_paths jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

comment on table public.vlm_deletions is
  'Admin deletion audit for VLM batches and single samples. Survives the batch on purpose.';

create index if not exists vlm_deletions_created_idx
  on public.vlm_deletions (created_at desc, id desc);


-- ----------------------------------------------------------------------------
-- 3. Settings
-- ----------------------------------------------------------------------------
insert into public.app_settings (key, value) values
  ('vlm_quota_mb', '250'),
  ('vlm_chunk_samples', '20'),
  ('vlm_max_rows_per_chunk', '200'),
  ('vlm_max_turns', '20'),
  ('vlm_daily_chunks', '40'),
  ('upload_pause_open_vlm', '100'),
  ('upload_pause_vlm_percent', '80'),
  ('vlm_caption_prompt', 'دا انځور بیان کړئ.')
on conflict (key) do nothing;


-- ----------------------------------------------------------------------------
-- 4. Internal helpers. Not executable by app users; the security definer RPCs
--    below call them as their owner.
-- ----------------------------------------------------------------------------

-- The same whitespace normalization used by the other hash helpers.
create or replace function public.vlm_normalize(p_value text)
returns text
language sql
immutable
set search_path = public
as $$
  select btrim(
    regexp_replace(normalize(coalesce(p_value, ''), NFC), '[[:space:]]+', ' ', 'g')
  );
$$;

comment on function public.vlm_normalize(text) is
  'NFC, whitespace runs collapsed to one space, trimmed. Mirrors normalizeWhitespace in src/lib/khowar.ts.';

-- The image identity plus the turn sequence, hashed. Mirrors vlmHashSource in
-- src/lib/vlm/hash.ts: image_key || blank line || (role || newline || content,
-- turns joined by a blank line).
create or replace function public.vlm_english_hash(
  p_image_key text,
  p_turns jsonb
)
returns text
language sql
immutable
set search_path = public
as $$
  select encode(
    sha256(
      convert_to(
        public.vlm_normalize(p_image_key)
        || E'\n\n'
        || coalesce(
             (
               select string_agg(
                        public.vlm_normalize(e.turn ->> 'role')
                        || E'\n' ||
                        public.vlm_normalize(e.turn ->> 'content'),
                        E'\n\n'
                        order by e.ord
                      )
                 from jsonb_array_elements(
                        case
                          when jsonb_typeof(p_turns) = 'array' then p_turns
                          else '[]'::jsonb
                        end
                      ) with ordinality as e(turn, ord)
             ),
             ''
           ),
        'UTF8'
      )
    ),
    'hex'
  );
$$;

comment on function public.vlm_english_hash(text, jsonb) is
  'sha256 of the image identity and the normalized turns. Mirrored by src/lib/vlm/hash.ts.';

-- The fixed token sequence of one turn, joined with |, so two turns can be
-- compared without splitting the text again. Tokens match <[A-Za-z0-9_|:/-]+>,
-- which covers <image>, <|endoftext|> and </s>.
create or replace function public.vlm_token_sequence(p_content text)
returns text
language sql
immutable
set search_path = public
as $$
  select coalesce(
    string_agg(m.match[1], '|' order by m.ord),
    ''
  )
  from regexp_matches(
         coalesce(p_content, ''),
         '<[A-Za-z0-9_|:/-]+>',
         'g'
       ) with ordinality as m(match, ord);
$$;

comment on function public.vlm_token_sequence(text) is
  'Special tokens in order, joined with |. Mirrors tokenSequence in src/lib/vlm/tokens.ts.';

-- Script check used by submit_vlm_translation. Returns a short reason code or
-- null. Special tokens are removed first, because <image> is structure and its
-- Latin letters must not count against the text. Arabic ranges U+0600 to U+06FF
-- and U+0750 to U+077F, Latin A to Z. Accented Latin letters are not counted,
-- which only makes the check more lenient. src/lib/khowar.ts stays the
-- authoritative check on the app side.
create or replace function public.vlm_khowar_error(p_content text)
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  v_text text;
  v_arabic integer;
  v_latin integer;
  v_letters integer;
begin
  v_text := regexp_replace(
    coalesce(p_content, ''),
    '<[A-Za-z0-9_|:/-]+>',
    ' ',
    'g'
  );

  if btrim(v_text) = '' then
    return 'empty';
  end if;

  v_arabic := regexp_count(v_text, '[ء-ۿݐ-ݿ]');
  v_latin := regexp_count(v_text, '[A-Za-z]');
  v_letters := v_arabic + v_latin;

  if v_letters = 0 or (v_arabic::numeric / v_letters) < 0.6 then
    return 'script';
  end if;

  if (v_latin::numeric / v_letters) > 0.2 then
    return 'latin';
  end if;

  return null;
end;
$$;

comment on function public.vlm_khowar_error(text) is
  'Blocking script rules for one Khowar turn, with special tokens removed first. Mirrors khowarTextError in src/lib/khowar.ts.';

-- Storage status. Used bytes count images that are not purged yet.
create or replace function public.vlm_storage_status()
returns table (
  used_bytes bigint,
  quota_bytes bigint,
  percent integer,
  warn_bytes bigint,
  pause_bytes bigint,
  warning boolean,
  paused boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_used bigint := 0;
  v_quota_mb integer;
  v_quota_bytes bigint;
  v_warn_percent integer;
  v_pause_percent integer;
  v_percent integer;
begin
  select coalesce(sum(i.image_bytes), 0)::bigint
    into v_used
  from public.vlm_items i
  where i.image_purged_at is null;

  v_quota_mb := public.setting_int('vlm_quota_mb', 250);
  if v_quota_mb < 1 then
    v_quota_mb := 250;
  end if;
  v_quota_bytes := v_quota_mb::bigint * 1048576;

  v_warn_percent := public.setting_int('upload_warn_percent', 60);
  v_pause_percent := public.setting_int('upload_pause_vlm_percent', 80);
  if v_warn_percent < 1 or v_warn_percent > 100 then
    v_warn_percent := 60;
  end if;
  if v_pause_percent < 1 or v_pause_percent > 100 then
    v_pause_percent := 80;
  end if;

  v_percent := case
    when v_quota_bytes <= 0 then 100
    else least(100, round(v_used * 100.0 / v_quota_bytes)::integer)
  end;

  return query select
    v_used,
    v_quota_bytes,
    v_percent,
    (v_quota_bytes * v_warn_percent) / 100,
    (v_quota_bytes * v_pause_percent) / 100,
    v_percent >= v_warn_percent,
    v_percent >= v_pause_percent;
end;
$$;

comment on function public.vlm_storage_status() is
  'Image bytes in the bucket that are not purged, against vlm_quota_mb. Warn at 60 percent, block at 80.';

-- Storage policy helper: the uploader, staff, or a contributor with a live
-- claim on the item may read the object.
create or replace function public.vlm_can_read_image(p_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    return false;
  end if;

  if public.is_reviewer() then
    return true;
  end if;

  if split_part(p_name, '/', 1) = v_uid::text then
    return true;
  end if;

  return exists (
    select 1
    from public.vlm_items i
    join public.vlm_claims c on c.item_id = i.id
    where i.image_path = p_name
      and c.contributor_id = v_uid
      and c.expires_at > now()
  );
end;
$$;

comment on function public.vlm_can_read_image(text) is
  'True for the uploader prefix, staff, or a contributor holding a live claim on that item.';


-- ----------------------------------------------------------------------------
-- 5. Create or resume a batch
-- ----------------------------------------------------------------------------
create or replace function public.vlm_create_batch(
  p_file_name text,
  p_file_size bigint,
  p_file_hash text,
  p_source_name text,
  p_chunk_samples integer,
  p_target_count integer
)
returns table (
  out_batch_id uuid,
  out_file_name text,
  out_file_size bigint,
  out_file_hash text,
  out_source_name text,
  out_status text,
  out_chunk_size integer,
  out_target_count integer,
  out_next_chunk_index integer,
  out_next_row bigint,
  out_loaded_samples integer,
  out_loaded_rows bigint,
  out_skipped_rows bigint,
  out_invalid_rows bigint,
  out_resumed boolean,
  out_last_chunk_index integer,
  out_last_chunk_start bigint,
  out_last_chunk_end bigint,
  out_last_chunk_hash text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_existing public.vlm_batches%rowtype;
  v_chunk_size integer := p_chunk_samples;
  v_last record;
begin
  if v_uid is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  if btrim(coalesce(p_file_name, '')) = '' or char_length(btrim(p_file_name)) > 255 then
    raise exception 'VLM_INVALID_FILE_NAME';
  end if;

  if p_file_size is null or p_file_size < 1 or p_file_size > 524288000 then
    raise exception 'VLM_INVALID_FILE_SIZE';
  end if;

  if p_file_hash is null or p_file_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'VLM_INVALID_FILE_HASH';
  end if;

  if p_source_name is not null
     and (char_length(btrim(p_source_name)) = 0 or char_length(btrim(p_source_name)) > 160) then
    raise exception 'VLM_INVALID_SOURCE_NAME';
  end if;

  if v_chunk_size is null or v_chunk_size < 5 or v_chunk_size > 40 then
    v_chunk_size := public.setting_int('vlm_chunk_samples', 20);
  end if;
  if v_chunk_size < 5 or v_chunk_size > 40 then
    v_chunk_size := 20;
  end if;

  if p_target_count is null or p_target_count < 1 or p_target_count > 5 then
    raise exception 'VLM_INVALID_TARGET_COUNT';
  end if;

  perform pg_advisory_xact_lock(hashtext('vlm_create_batch'));

  select *
    into v_existing
  from public.vlm_batches b
  where b.file_hash = p_file_hash;

  if found then
    select null::integer, null::bigint, null::bigint, null::text
      into v_last;

    select c.chunk_index, c.start_row, c.end_row, c.content_hash
      into v_last
    from public.vlm_batch_chunks c
    where c.batch_id = v_existing.id
    order by c.chunk_index desc
    limit 1;

    return query select
      v_existing.id,
      v_existing.file_name,
      v_existing.file_size,
      v_existing.file_hash,
      v_existing.source_name,
      v_existing.status,
      v_existing.chunk_size,
      v_existing.target_count,
      v_existing.next_chunk_index,
      v_existing.next_row,
      v_existing.loaded_samples,
      v_existing.loaded_rows,
      v_existing.skipped_rows,
      v_existing.invalid_rows,
      (v_existing.status in ('active', 'paused') and v_existing.next_row > 0) as resumed,
      v_last.chunk_index,
      v_last.start_row,
      v_last.end_row,
      v_last.content_hash;
    return;
  end if;

  return query
  with created as (
    insert into public.vlm_batches (
      created_by,
      file_name,
      file_size,
      file_hash,
      source_name,
      chunk_size,
      target_count
    ) values (
      v_uid,
      btrim(p_file_name),
      p_file_size,
      p_file_hash,
      nullif(btrim(coalesce(p_source_name, '')), ''),
      v_chunk_size,
      p_target_count
    )
    returning *
  )
  select
    c.id,
    c.file_name,
    c.file_size,
    c.file_hash,
    c.source_name,
    c.status,
    c.chunk_size,
    c.target_count,
    c.next_chunk_index,
    c.next_row,
    c.loaded_samples,
    c.loaded_rows,
    c.skipped_rows,
    c.invalid_rows,
    false,
    null::integer,
    null::bigint,
    null::bigint,
    null::text
  from created c;
end;
$$;

comment on function public.vlm_create_batch(text, bigint, text, text, integer, integer) is
  'Creates a batch, or returns the existing one for the same file hash with its last chunk anchor.';


-- ----------------------------------------------------------------------------
-- 6. Resume anchor check
-- ----------------------------------------------------------------------------
create or replace function public.vlm_verify_resume(
  p_batch_id uuid,
  p_chunk_index integer,
  p_start_row bigint,
  p_end_row bigint,
  p_content_hash text
)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  return exists (
    select 1
    from public.vlm_batch_chunks c
    where c.batch_id = p_batch_id
      and c.chunk_index = p_chunk_index
      and c.start_row = p_start_row
      and c.end_row = p_end_row
      and c.content_hash = p_content_hash
  );
end;
$$;


-- ----------------------------------------------------------------------------
-- 7. Commit one chunk. The whole chunk is one transaction. A bad sample is
--    logged and skipped, and never rolls back the valid samples.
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


-- ----------------------------------------------------------------------------
-- 8. Admin reads
-- ----------------------------------------------------------------------------
create or replace function public.vlm_set_batch_status(
  p_batch_id uuid,
  p_status text
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_batch public.vlm_batches%rowtype;
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  if p_status not in ('active', 'paused', 'completed', 'failed', 'abandoned') then
    raise exception 'VLM_INVALID_STATUS';
  end if;

  select * into v_batch
    from public.vlm_batches b
   where b.id = p_batch_id
   for update;

  if not found then
    raise exception 'VLM_BATCH_NOT_FOUND';
  end if;

  if v_batch.status in ('abandoned', 'failed') then
    raise exception 'VLM_BATCH_CLOSED';
  end if;

  update public.vlm_batches b
     set status = p_status,
         completed_at = case
           when p_status = 'completed' then coalesce(b.completed_at, now())
           else b.completed_at
         end,
         updated_at = now()
   where b.id = p_batch_id;

  return p_status;
end;
$$;

create or replace function public.vlm_batch_status(p_batch_id uuid)
returns table (
  out_batch_id uuid,
  out_file_name text,
  out_source_name text,
  out_status text,
  out_chunk_size integer,
  out_next_chunk_index integer,
  out_next_row bigint,
  out_loaded_samples integer,
  out_loaded_rows bigint,
  out_skipped_rows bigint,
  out_invalid_rows bigint,
  out_chunk_count integer,
  out_created_at timestamptz,
  out_updated_at timestamptz,
  out_completed_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  return query
    select
      b.id,
      b.file_name,
      b.source_name,
      b.status,
      b.chunk_size,
      b.next_chunk_index,
      b.next_row,
      b.loaded_samples,
      b.loaded_rows,
      b.skipped_rows,
      b.invalid_rows,
      (select count(*)::integer from public.vlm_batch_chunks c where c.batch_id = b.id),
      b.created_at,
      b.updated_at,
      b.completed_at
    from public.vlm_batches b
    where b.id = p_batch_id;
end;
$$;

create or replace function public.vlm_batches(p_limit integer default 20)
returns table (
  out_batch_id uuid,
  out_file_name text,
  out_source_name text,
  out_status text,
  out_chunk_size integer,
  out_next_chunk_index integer,
  out_next_row bigint,
  out_loaded_samples integer,
  out_loaded_rows bigint,
  out_skipped_rows bigint,
  out_invalid_rows bigint,
  out_chunk_count integer,
  out_created_at timestamptz,
  out_updated_at timestamptz,
  out_completed_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 20), 100));
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  return query
    select
      b.id,
      b.file_name,
      b.source_name,
      b.status,
      b.chunk_size,
      b.next_chunk_index,
      b.next_row,
      b.loaded_samples,
      b.loaded_rows,
      b.skipped_rows,
      b.invalid_rows,
      (select count(*)::integer from public.vlm_batch_chunks c where c.batch_id = b.id),
      b.created_at,
      b.updated_at,
      b.completed_at
    from public.vlm_batches b
    order by b.created_at desc, b.id desc
    limit v_limit;
end;
$$;

create or replace function public.vlm_batch_errors(
  p_batch_id uuid,
  p_offset integer default 0,
  p_limit integer default 50
)
returns table (
  out_total bigint,
  out_row_index bigint,
  out_reason text,
  out_detail text,
  out_created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_offset integer := greatest(0, coalesce(p_offset, 0));
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 500));
  v_total bigint;
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  select count(*) into v_total
    from public.vlm_batch_errors e
   where e.batch_id = p_batch_id;

  return query
    select v_total, e.row_index, e.reason, e.detail, e.created_at
    from public.vlm_batch_errors e
    where e.batch_id = p_batch_id
    order by e.row_index
    offset v_offset
    limit v_limit;
end;
$$;

create or replace function public.vlm_admin_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_pause record;
  v_storage record;
  v_open_items integer := 0;
  v_open_pause integer := 100;
  v_chunks_today integer := 0;
  v_items_open integer := 0;
  v_items_complete integer := 0;
  v_items_retired integer := 0;
  v_translations_submitted integer := 0;
  v_translations_approved integer := 0;
  v_translations_rejected integer := 0;
  v_batches_active integer := 0;
  v_batches_completed integer := 0;
  v_images_stored integer := 0;
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  select * into v_pause from public.upload_pause_state();
  select * into v_storage from public.vlm_storage_status();

  select count(*)::integer into v_open_items
    from public.vlm_items i where i.status = 'open';
  v_open_pause := public.setting_int('upload_pause_open_vlm', 100);

  select count(*)::integer into v_chunks_today
    from public.vlm_batch_chunks c
   where c.created_at >= now() - interval '24 hours';

  select
    count(*) filter (where i.status = 'open'),
    count(*) filter (where i.status = 'complete'),
    count(*) filter (where i.status = 'retired'),
    count(*) filter (where i.image_purged_at is null)
    into v_items_open, v_items_complete, v_items_retired, v_images_stored
  from public.vlm_items i;

  select
    count(*) filter (where t.status = 'submitted'),
    count(*) filter (where t.status = 'approved'),
    count(*) filter (where t.status = 'rejected')
    into v_translations_submitted, v_translations_approved, v_translations_rejected
  from public.vlm_translations t;

  select
    count(*) filter (where b.status = 'active'),
    count(*) filter (where b.status = 'completed')
    into v_batches_active, v_batches_completed
  from public.vlm_batches b;

  return jsonb_build_object(
    'generated_at', now(),
    'db', jsonb_build_object(
      'used_bytes', v_pause.db_used_bytes,
      'quota_bytes', v_pause.db_quota_bytes,
      'percent', v_pause.db_percent,
      'warning', v_pause.db_warning,
      'paused', v_pause.db_paused
    ),
    'ocr', jsonb_build_object(
      'used_bytes', v_pause.ocr_used_bytes,
      'quota_bytes', v_pause.ocr_quota_bytes,
      'percent', v_pause.ocr_percent,
      'warning', v_pause.ocr_warning,
      'paused', v_pause.ocr_paused
    ),
    'vlm', jsonb_build_object(
      'used_bytes', v_storage.used_bytes,
      'quota_bytes', v_storage.quota_bytes,
      'percent', v_storage.percent,
      'warn_bytes', v_storage.warn_bytes,
      'pause_bytes', v_storage.pause_bytes,
      'warning', v_storage.warning,
      'paused', v_storage.paused,
      'images_stored', v_images_stored
    ),
    'queue', jsonb_build_object(
      'open', v_open_items,
      'pause_at', v_open_pause,
      'warning', v_open_items >= (v_open_pause * public.setting_int('upload_warn_open_percent', 80)) / 100,
      'paused', v_open_items >= v_open_pause
    ),
    'items', jsonb_build_object(
      'open', v_items_open,
      'complete', v_items_complete,
      'retired', v_items_retired
    ),
    'translations', jsonb_build_object(
      'submitted', v_translations_submitted,
      'approved', v_translations_approved,
      'rejected', v_translations_rejected
    ),
    'batches', jsonb_build_object(
      'active', v_batches_active,
      'completed', v_batches_completed,
      'chunks_today', v_chunks_today
    ),
    'settings', jsonb_build_object(
      'chunk_samples', public.setting_int('vlm_chunk_samples', 20),
      'max_rows_per_chunk', public.setting_int('vlm_max_rows_per_chunk', 200),
      'max_turns', public.setting_int('vlm_max_turns', 20),
      'daily_chunks', public.setting_int('vlm_daily_chunks', 40),
      'caption_prompt', coalesce(
        (select s.value from public.app_settings s where s.key = 'vlm_caption_prompt'),
        'دا انځور بیان کړئ.'
      )
    )
  );
end;
$$;


-- ----------------------------------------------------------------------------
-- 9. Delete preview and delete. Storage objects are removed by the app action
--    before it calls these functions, so a Storage failure leaves the rows.
-- ----------------------------------------------------------------------------
create or replace function public.vlm_delete_preview(p_batch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_batch public.vlm_batches%rowtype;
  v_total integer := 0;
  v_open integer := 0;
  v_translated integer := 0;
  v_claimed integer := 0;
  v_reviewed integer := 0;
  v_exported integer := 0;
  v_safe integer := 0;
  v_paths jsonb := '[]'::jsonb;
  v_safe_paths jsonb := '[]'::jsonb;
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  select * into v_batch from public.vlm_batches b where b.id = p_batch_id;
  if not found then
    raise exception 'VLM_BATCH_NOT_FOUND';
  end if;

  select
    count(*),
    count(*) filter (where i.status = 'open'),
    count(*) filter (where exists (
      select 1 from public.vlm_translations t where t.item_id = i.id
    )),
    count(*) filter (where exists (
      select 1 from public.vlm_claims c where c.item_id = i.id
    )),
    count(*) filter (where exists (
      select 1 from public.review_log r where r.kind = 'vlm' and r.item_id = i.id
    )),
    count(*) filter (
      where i.status = 'open'
        and not exists (select 1 from public.vlm_translations t where t.item_id = i.id)
        and not exists (select 1 from public.vlm_claims c where c.item_id = i.id)
        and not exists (
          select 1 from public.review_log r where r.kind = 'vlm' and r.item_id = i.id
        )
    )
    into v_total, v_open, v_translated, v_claimed, v_reviewed, v_safe
  from public.vlm_items i
  where i.batch_id = p_batch_id;

  select count(*)::integer into v_exported
    from public.vlm_translations t
    join public.vlm_items i on i.id = t.item_id
   where i.batch_id = p_batch_id
     and t.exported_at is not null;

  -- Every image path of the batch, and the subset a safe delete would remove.
  -- The action removes the matching objects first, then calls the delete RPC,
  -- so a Storage failure leaves the rows in place.
  select coalesce(jsonb_agg(i.image_path order by i.row_index), '[]'::jsonb)
    into v_paths
  from public.vlm_items i
  where i.batch_id = p_batch_id;

  select coalesce(jsonb_agg(i.image_path order by i.row_index), '[]'::jsonb)
    into v_safe_paths
  from public.vlm_items i
  where i.batch_id = p_batch_id
    and i.status = 'open'
    and not exists (select 1 from public.vlm_translations t where t.item_id = i.id)
    and not exists (select 1 from public.vlm_claims c where c.item_id = i.id)
    and not exists (
      select 1 from public.review_log r where r.kind = 'vlm' and r.item_id = i.id
    );

  return jsonb_build_object(
    'batch_id', v_batch.id,
    'file_name', v_batch.file_name,
    'file_hash', v_batch.file_hash,
    'source_name', v_batch.source_name,
    'status', v_batch.status,
    'total_items', v_total,
    'open_items', v_open,
    'translated_items', v_translated,
    'claimed_items', v_claimed,
    'reviewed_items', v_reviewed,
    'exported_items', v_exported,
    'safe_items', v_safe,
    'protected_items', v_total - v_safe,
    'image_paths', v_paths,
    'safe_image_paths', v_safe_paths
  );
end;
$$;

create or replace function public.vlm_batch_items(
  p_batch_id uuid,
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  out_item_id uuid,
  out_status text,
  out_preview text,
  out_image_path text,
  out_image_purged boolean,
  out_translation_count integer,
  out_claim_count integer,
  out_review_count integer,
  out_exported_count integer,
  out_can_delete boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 200));
  v_offset integer := greatest(0, coalesce(p_offset, 0));
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  if not exists (select 1 from public.vlm_batches b where b.id = p_batch_id) then
    raise exception 'VLM_BATCH_NOT_FOUND';
  end if;

  return query
    select
      i.id,
      i.status,
      left(
        coalesce(
          (
            select string_agg(t.value ->> 'content', ' ' order by t.ord)
            from jsonb_array_elements(i.english -> 'turns') with ordinality as t(value, ord)
          ),
          ''
        ),
        160
      ),
      i.image_path,
      i.image_purged_at is not null,
      (select count(*)::integer from public.vlm_translations t where t.item_id = i.id),
      (select count(*)::integer from public.vlm_claims c where c.item_id = i.id),
      (select count(*)::integer from public.review_log r
        where r.kind = 'vlm' and r.item_id = i.id),
      (select count(*)::integer from public.vlm_translations t
        where t.item_id = i.id and t.exported_at is not null),
      (
        i.status = 'open'
        and not exists (select 1 from public.vlm_translations t where t.item_id = i.id)
        and not exists (select 1 from public.vlm_claims c where c.item_id = i.id)
        and not exists (
          select 1 from public.review_log r where r.kind = 'vlm' and r.item_id = i.id
        )
      )
    from public.vlm_items i
    where i.batch_id = p_batch_id
    order by i.row_index, i.id
    limit v_limit offset v_offset;
end;
$$;

create or replace function public.vlm_delete_batch(
  p_batch_id uuid,
  p_include_work boolean default false,
  p_confirm text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_batch public.vlm_batches%rowtype;
  v_ids uuid[] := array[]::uuid[];
  v_paths jsonb := '[]'::jsonb;
  v_deleted_items integer := 0;
  v_deleted_translations integer := 0;
  v_deleted_exported integer := 0;
  v_deleted_claims integer := 0;
  v_deleted_reviews integer := 0;
  v_remaining integer := 0;
  v_removed boolean := false;
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  select * into v_batch from public.vlm_batches b where b.id = p_batch_id;
  if not found then
    raise exception 'VLM_BATCH_NOT_FOUND';
  end if;

  if coalesce(p_include_work, false) then
    if btrim(coalesce(p_confirm, '')) <> 'DELETE'
       and btrim(coalesce(p_confirm, '')) <> v_batch.file_name then
      raise exception 'DELETE_CONFIRM_REQUIRED';
    end if;

    select coalesce(array_agg(i.id), array[]::uuid[])
      into v_ids
    from public.vlm_items i
    where i.batch_id = p_batch_id;
  else
    select coalesce(array_agg(i.id), array[]::uuid[])
      into v_ids
    from public.vlm_items i
    where i.batch_id = p_batch_id
      and i.status = 'open'
      and not exists (select 1 from public.vlm_translations t where t.item_id = i.id)
      and not exists (select 1 from public.vlm_claims c where c.item_id = i.id)
      and not exists (
        select 1 from public.review_log r where r.kind = 'vlm' and r.item_id = i.id
      );
  end if;

  select coalesce(jsonb_agg(i.image_path order by i.row_index), '[]'::jsonb)
    into v_paths
  from public.vlm_items i
  where i.id = any(v_ids);

  select count(*) into v_deleted_translations
    from public.vlm_translations t where t.item_id = any(v_ids);
  select count(*) into v_deleted_exported
    from public.vlm_translations t
   where t.item_id = any(v_ids) and t.exported_at is not null;
  select count(*) into v_deleted_claims
    from public.vlm_claims c where c.item_id = any(v_ids);
  select count(*) into v_deleted_reviews
    from public.review_log r where r.kind = 'vlm' and r.item_id = any(v_ids);

  delete from public.vlm_claims c where c.item_id = any(v_ids);
  delete from public.vlm_skips s where s.item_id = any(v_ids);
  delete from public.review_log r where r.kind = 'vlm' and r.item_id = any(v_ids);

  delete from public.vlm_items i where i.id = any(v_ids);
  v_deleted_items := coalesce(array_length(v_ids, 1), 0);

  select count(*) into v_remaining
    from public.vlm_items i where i.batch_id = p_batch_id;

  if v_remaining = 0 then
    delete from public.vlm_batches b where b.id = p_batch_id;
    v_removed := true;
  else
    update public.vlm_batches b
       set loaded_samples = v_remaining,
           updated_at = now()
     where b.id = p_batch_id;
  end if;

  insert into public.vlm_deletions (
    batch_id, file_name, actor_id, include_work,
    deleted_items, deleted_translations, deleted_exported,
    deleted_claims, deleted_reviews, remaining_items, batch_removed, image_paths
  ) values (
    p_batch_id, v_batch.file_name, auth.uid(), coalesce(p_include_work, false),
    v_deleted_items, v_deleted_translations, v_deleted_exported,
    v_deleted_claims, v_deleted_reviews, v_remaining, v_removed, v_paths
  );

  return jsonb_build_object(
    'deleted_items', v_deleted_items,
    'deleted_translations', v_deleted_translations,
    'deleted_exported', v_deleted_exported,
    'deleted_claims', v_deleted_claims,
    'deleted_reviews', v_deleted_reviews,
    'remaining_items', v_remaining,
    'batch_removed', v_removed,
    'image_paths', v_paths
  );
end;
$$;

create or replace function public.vlm_item_delete_preview(p_item_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_item public.vlm_items%rowtype;
  v_batch_file text;
  v_translations integer := 0;
  v_exported integer := 0;
  v_claims integer := 0;
  v_reviews integer := 0;
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  select * into v_item from public.vlm_items i where i.id = p_item_id;
  if not found then
    raise exception 'VLM_ITEM_NOT_FOUND';
  end if;

  select b.file_name into v_batch_file
    from public.vlm_batches b where b.id = v_item.batch_id;

  select count(*) into v_translations
    from public.vlm_translations t where t.item_id = p_item_id;
  select count(*) into v_exported
    from public.vlm_translations t
   where t.item_id = p_item_id and t.exported_at is not null;
  select count(*) into v_claims
    from public.vlm_claims c where c.item_id = p_item_id;
  select count(*) into v_reviews
    from public.review_log r where r.kind = 'vlm' and r.item_id = p_item_id;

  return jsonb_build_object(
    'item_id', v_item.id,
    'batch_id', v_item.batch_id,
    'file_name', v_batch_file,
    'status', v_item.status,
    'image_path', v_item.image_path,
    'image_purged', v_item.image_purged_at is not null,
    'translation_count', v_translations,
    'exported_count', v_exported,
    'claim_count', v_claims,
    'review_count', v_reviews,
    'can_delete_safe', v_item.status = 'open'
      and v_translations = 0 and v_claims = 0 and v_reviews = 0
  );
end;
$$;

create or replace function public.vlm_delete_item(
  p_item_id uuid,
  p_include_work boolean default false,
  p_confirm text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item public.vlm_items%rowtype;
  v_batch_file text;
  v_translations integer := 0;
  v_exported integer := 0;
  v_claims integer := 0;
  v_reviews integer := 0;
  v_remaining integer := 0;
  v_removed boolean := false;
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  select * into v_item from public.vlm_items i where i.id = p_item_id for update;
  if not found then
    raise exception 'VLM_ITEM_NOT_FOUND';
  end if;

  select b.file_name into v_batch_file
    from public.vlm_batches b where b.id = v_item.batch_id;

  select count(*) into v_translations
    from public.vlm_translations t where t.item_id = p_item_id;
  select count(*) into v_exported
    from public.vlm_translations t
   where t.item_id = p_item_id and t.exported_at is not null;
  select count(*) into v_claims
    from public.vlm_claims c where c.item_id = p_item_id;
  select count(*) into v_reviews
    from public.review_log r where r.kind = 'vlm' and r.item_id = p_item_id;

  if not coalesce(p_include_work, false) then
    if v_item.status <> 'open'
       or v_translations > 0
       or v_claims > 0
       or v_reviews > 0 then
      raise exception 'VLM_ITEM_PROTECTED';
    end if;
  else
    if btrim(coalesce(p_confirm, '')) <> 'DELETE'
       and btrim(coalesce(p_confirm, '')) <> coalesce(v_batch_file, '') then
      raise exception 'DELETE_CONFIRM_REQUIRED';
    end if;
  end if;

  delete from public.vlm_claims c where c.item_id = p_item_id;
  delete from public.vlm_skips s where s.item_id = p_item_id;
  delete from public.review_log r where r.kind = 'vlm' and r.item_id = p_item_id;
  delete from public.vlm_items i where i.id = p_item_id;

  select count(*) into v_remaining
    from public.vlm_items i where i.batch_id = v_item.batch_id;

  if v_remaining = 0 then
    delete from public.vlm_batches b where b.id = v_item.batch_id;
    v_removed := true;
  else
    update public.vlm_batches b
       set loaded_samples = v_remaining,
           updated_at = now()
     where b.id = v_item.batch_id;
  end if;

  insert into public.vlm_deletions (
    batch_id, file_name, actor_id, include_work,
    deleted_items, deleted_translations, deleted_exported,
    deleted_claims, deleted_reviews, remaining_items, batch_removed, image_paths
  ) values (
    v_item.batch_id, v_batch_file, auth.uid(), coalesce(p_include_work, false),
    1, v_translations, v_exported,
    v_claims, v_reviews, v_remaining, v_removed,
    jsonb_build_array(v_item.image_path)
  );

  return jsonb_build_object(
    'deleted_items', 1,
    'deleted_translations', v_translations,
    'deleted_exported', v_exported,
    'deleted_claims', v_claims,
    'deleted_reviews', v_reviews,
    'remaining_items', v_remaining,
    'batch_removed', v_removed,
    'image_path', v_item.image_path
  );
end;
$$;

create or replace function public.vlm_deletion_log(p_limit integer default 20)
returns table (
  out_id uuid,
  out_file_name text,
  out_actor_name text,
  out_include_work boolean,
  out_deleted_items integer,
  out_deleted_translations integer,
  out_deleted_exported integer,
  out_remaining_items integer,
  out_batch_removed boolean,
  out_created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 20), 100));
begin
  if auth.uid() is null then
    raise exception 'ADMIN_AUTH_REQUIRED';
  end if;

  if not public.is_admin() then
    raise exception 'ADMIN_FORBIDDEN';
  end if;

  return query
    select
      d.id, d.file_name, coalesce(p.display_name, 'Admin'),
      d.include_work, d.deleted_items, d.deleted_translations,
      d.deleted_exported, d.remaining_items, d.batch_removed, d.created_at
    from public.vlm_deletions d
    left join public.profiles p on p.id = d.actor_id
    order by d.created_at desc, d.id desc
    limit v_limit;
end;
$$;


-- ----------------------------------------------------------------------------
-- 10. Contributor queue
-- ----------------------------------------------------------------------------
create or replace function public.claim_next_vlm()
returns table (
  out_item_id uuid,
  out_english jsonb,
  out_source text,
  out_image_path text,
  out_image_width integer,
  out_image_height integer,
  out_target_count integer,
  out_claimed_until timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_expires timestamptz := now() + interval '30 minutes';
  v_item_id uuid;
begin
  if v_uid is null then
    raise exception 'claim_next_vlm requires an authenticated session';
  end if;

  -- Expired claims reserve nothing, including for their own holder.
  delete from public.vlm_claims c
   where c.contributor_id = v_uid
     and c.expires_at <= now();

  -- 1. Renew the caller's own live claim, unless the sample was skipped or
  --    already translated by them.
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
             i.image_width, i.image_height, i.target_count, v_expires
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
           i.image_width, i.image_height, i.target_count, v_expires
      from public.vlm_items i
     where i.id = v_item_id;
end;
$$;

create or replace function public.release_vlm_claim(p_item_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'release_vlm_claim requires an authenticated session';
  end if;

  delete from public.vlm_claims c
   where c.item_id = p_item_id
     and c.contributor_id = v_uid;
end;
$$;

create or replace function public.skip_vlm_item(p_item_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'skip_vlm_item requires an authenticated session';
  end if;

  if not exists (select 1 from public.vlm_items i where i.id = p_item_id) then
    raise exception 'skip_vlm_item: unknown item %', p_item_id;
  end if;

  insert into public.vlm_skips (item_id, contributor_id)
  values (p_item_id, v_uid)
  on conflict (item_id, contributor_id) do nothing;

  delete from public.vlm_claims c
   where c.item_id = p_item_id
     and c.contributor_id = v_uid;
end;
$$;

create or replace function public.clear_vlm_skips()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_count integer;
begin
  if v_uid is null then
    raise exception 'clear_vlm_skips requires an authenticated session';
  end if;

  delete from public.vlm_skips s where s.contributor_id = v_uid;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create or replace function public.skipped_vlm_count()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_count integer;
begin
  if v_uid is null then
    raise exception 'skipped_vlm_count requires an authenticated session';
  end if;

  select count(*)
    into v_count
  from public.vlm_skips s
  join public.vlm_items i on i.id = s.item_id
  where s.contributor_id = v_uid
    and i.status = 'open'
    and not exists (
      select 1 from public.vlm_translations t
      where t.item_id = i.id and t.contributor_id = v_uid
    );

  return v_count;
end;
$$;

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
begin
  if v_uid is null then
    raise exception 'submit_vlm_translation requires an authenticated session';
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

  delete from public.vlm_claims c
   where c.item_id = p_item_id
     and c.contributor_id = v_uid;

  return v_id;
end;
$$;


-- ----------------------------------------------------------------------------
-- 11. Storage bucket and policies. Layout:
--     vlm-images/<uploader uuid>/<batch uuid>/<row index, 6 digits>.<webp|jpg>
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'vlm-images',
  'vlm-images',
  false,
  5242880,
  array['image/webp', 'image/jpeg']
)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "vlm-images: read own prefix" on storage.objects;
create policy "vlm-images: read own prefix" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'vlm-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "vlm-images: staff read" on storage.objects;
create policy "vlm-images: staff read" on storage.objects
  for select to authenticated
  using (bucket_id = 'vlm-images' and (select public.is_reviewer()));

drop policy if exists "vlm-images: claim read" on storage.objects;
create policy "vlm-images: claim read" on storage.objects
  for select to authenticated
  using (bucket_id = 'vlm-images' and (select public.vlm_can_read_image(name)));

drop policy if exists "vlm-images: insert own prefix" on storage.objects;
create policy "vlm-images: insert own prefix" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'vlm-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "vlm-images: update own prefix" on storage.objects;
create policy "vlm-images: update own prefix" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'vlm-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'vlm-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "vlm-images: delete own prefix" on storage.objects;
create policy "vlm-images: delete own prefix" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'vlm-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

-- Any admin can remove a batch, including one uploaded by another admin. The
-- delete action removes the objects before it calls vlm_delete_batch.
drop policy if exists "vlm-images: admin delete" on storage.objects;
create policy "vlm-images: admin delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'vlm-images' and (select public.is_admin()));


-- ----------------------------------------------------------------------------
-- 12. Row level security. Batch tables keep the admin-only policy pattern of
--     0010. Item, translation, claim and skip tables are closed entirely: the
--     security definer RPCs are the only readers and writers.
-- ----------------------------------------------------------------------------
alter table public.vlm_batches enable row level security;
alter table public.vlm_batch_chunks enable row level security;
alter table public.vlm_batch_errors enable row level security;
alter table public.vlm_items enable row level security;
alter table public.vlm_translations enable row level security;
alter table public.vlm_claims enable row level security;
alter table public.vlm_skips enable row level security;
alter table public.vlm_deletions enable row level security;

drop policy if exists "vlm_batches: admin only" on public.vlm_batches;
create policy "vlm_batches: admin only" on public.vlm_batches
  for all to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

drop policy if exists "vlm_batch_chunks: admin only" on public.vlm_batch_chunks;
create policy "vlm_batch_chunks: admin only" on public.vlm_batch_chunks
  for all to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

drop policy if exists "vlm_batch_errors: admin only" on public.vlm_batch_errors;
create policy "vlm_batch_errors: admin only" on public.vlm_batch_errors
  for all to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

drop policy if exists "vlm_deletions: admin only" on public.vlm_deletions;
create policy "vlm_deletions: admin only" on public.vlm_deletions
  for all to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

revoke all on table public.vlm_batches from public, anon, authenticated;
revoke all on table public.vlm_batch_chunks from public, anon, authenticated;
revoke all on table public.vlm_batch_errors from public, anon, authenticated;
revoke all on table public.vlm_deletions from public, anon, authenticated;
revoke all on table public.vlm_items from public, anon, authenticated;
revoke all on table public.vlm_translations from public, anon, authenticated;
revoke all on table public.vlm_claims from public, anon, authenticated;
revoke all on table public.vlm_skips from public, anon, authenticated;

grant select on table public.vlm_batches to authenticated;
grant select on table public.vlm_batch_chunks to authenticated;
grant select on table public.vlm_batch_errors to authenticated;
grant select on table public.vlm_deletions to authenticated;


-- ----------------------------------------------------------------------------
-- 13. Grants. Internal helpers are closed. Every RPC is authenticated only and
--     checks the role or the session inside.
-- ----------------------------------------------------------------------------
revoke all on function public.vlm_normalize(text) from public, anon, authenticated;
revoke all on function public.vlm_english_hash(text, jsonb) from public, anon, authenticated;
revoke all on function public.vlm_token_sequence(text) from public, anon, authenticated;
revoke all on function public.vlm_khowar_error(text) from public, anon, authenticated;

revoke all on function public.vlm_storage_status() from public, anon;
revoke all on function public.vlm_can_read_image(text) from public, anon;
revoke all on function public.vlm_admin_status() from public, anon;
revoke all on function public.vlm_create_batch(text, bigint, text, text, integer, integer) from public, anon;
revoke all on function public.vlm_verify_resume(uuid, integer, bigint, bigint, text) from public, anon;
revoke all on function public.vlm_commit_chunk(uuid, integer, bigint, bigint, text, jsonb, jsonb, boolean) from public, anon;
revoke all on function public.vlm_set_batch_status(uuid, text) from public, anon;
revoke all on function public.vlm_batch_status(uuid) from public, anon;
revoke all on function public.vlm_batches(integer) from public, anon;
revoke all on function public.vlm_batch_errors(uuid, integer, integer) from public, anon;
revoke all on function public.vlm_delete_preview(uuid) from public, anon;
revoke all on function public.vlm_batch_items(uuid, integer, integer) from public, anon;
revoke all on function public.vlm_delete_batch(uuid, boolean, text) from public, anon;
revoke all on function public.vlm_item_delete_preview(uuid) from public, anon;
revoke all on function public.vlm_delete_item(uuid, boolean, text) from public, anon;
revoke all on function public.vlm_deletion_log(integer) from public, anon;
revoke all on function public.claim_next_vlm() from public, anon;
revoke all on function public.release_vlm_claim(uuid) from public, anon;
revoke all on function public.skip_vlm_item(uuid) from public, anon;
revoke all on function public.clear_vlm_skips() from public, anon;
revoke all on function public.skipped_vlm_count() from public, anon;
revoke all on function public.submit_vlm_translation(uuid, jsonb) from public, anon;
revoke all on function public.report_vlm_issue(uuid, text) from public, anon;

grant execute on function public.vlm_storage_status() to authenticated;
grant execute on function public.vlm_can_read_image(text) to authenticated;
grant execute on function public.vlm_admin_status() to authenticated;
grant execute on function public.vlm_create_batch(text, bigint, text, text, integer, integer) to authenticated;
grant execute on function public.vlm_verify_resume(uuid, integer, bigint, bigint, text) to authenticated;
grant execute on function public.vlm_commit_chunk(uuid, integer, bigint, bigint, text, jsonb, jsonb, boolean) to authenticated;
grant execute on function public.vlm_set_batch_status(uuid, text) to authenticated;
grant execute on function public.vlm_batch_status(uuid) to authenticated;
grant execute on function public.vlm_batches(integer) to authenticated;
grant execute on function public.vlm_batch_errors(uuid, integer, integer) to authenticated;
grant execute on function public.vlm_delete_preview(uuid) to authenticated;
grant execute on function public.vlm_batch_items(uuid, integer, integer) to authenticated;
grant execute on function public.vlm_delete_batch(uuid, boolean, text) to authenticated;
grant execute on function public.vlm_item_delete_preview(uuid) to authenticated;
grant execute on function public.vlm_delete_item(uuid, boolean, text) to authenticated;
grant execute on function public.vlm_deletion_log(integer) to authenticated;
grant execute on function public.claim_next_vlm() to authenticated;
grant execute on function public.release_vlm_claim(uuid) to authenticated;
grant execute on function public.skip_vlm_item(uuid) to authenticated;
grant execute on function public.clear_vlm_skips() to authenticated;
grant execute on function public.skipped_vlm_count() to authenticated;
grant execute on function public.submit_vlm_translation(uuid, jsonb) to authenticated;
grant execute on function public.report_vlm_issue(uuid, text) to authenticated;
