import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const migration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/0015_vlm_core.sql"),
  "utf8",
);

const commitFixMigration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/0016_vlm_commit_fix.sql"),
  "utf8",
);

const draftsMigration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/0017_vlm_drafts.sql"),
  "utf8",
);

function blockIn(sql: string, name: string): string {
  const pattern = new RegExp(
    `create (?:or replace )?function public\\.${name}\\s*\\([\\s\\S]*?\\n\\$\\$;`,
    "i",
  );
  const match = sql.match(pattern);
  assert.ok(match, `${name} is missing`);
  return match![0];
}

function block(name: string): string {
  return blockIn(migration, name);
}

const adminFunctions = [
  "vlm_create_batch",
  "vlm_verify_resume",
  "vlm_commit_chunk",
  "vlm_set_batch_status",
  "vlm_batch_status",
  "vlm_batches",
  "vlm_batch_errors",
  "vlm_admin_status",
  "vlm_delete_preview",
  "vlm_batch_items",
  "vlm_delete_batch",
  "vlm_item_delete_preview",
  "vlm_delete_item",
  "vlm_deletion_log",
];

const contributorFunctions = [
  "claim_next_vlm",
  "release_vlm_claim",
  "skip_vlm_item",
  "clear_vlm_skips",
  "skipped_vlm_count",
  "submit_vlm_translation",
  "report_vlm_issue",
];

const pureHelpers = [
  "vlm_normalize",
  "vlm_english_hash",
  "vlm_token_sequence",
  "vlm_khowar_error",
];

const storageFunctions = ["vlm_storage_status", "vlm_can_read_image"];

test("every privileged function is security definer with a pinned search path", () => {
  for (const name of [...adminFunctions, ...contributorFunctions, ...storageFunctions]) {
    const body = block(name);
    assert.match(body, /security definer/i, `${name} must be security definer`);
    assert.match(body, /set search_path = public/i, `${name} must pin search_path`);
  }
});

test("admin functions check is_admin", () => {
  for (const name of adminFunctions) {
    const body = block(name);
    assert.match(body, /is_admin\(\)/, `${name} must check is_admin()`);
    assert.match(body, /ADMIN_FORBIDDEN/, `${name} must raise ADMIN_FORBIDDEN`);
  }
});

test("contributor functions require a session", () => {
  for (const name of contributorFunctions) {
    const body = block(name);
    assert.match(body, /auth\.uid\(\)/, `${name} must read auth.uid()`);
  }
});

test("pure helpers are immutable and do not read tables", () => {
  for (const name of pureHelpers) {
    const body = block(name);
    assert.match(body, /immutable/i, `${name} must be immutable`);
    assert.match(body, /set search_path = public/i, `${name} must pin search_path`);
    assert.doesNotMatch(body, /security definer/i, `${name} must not be definer`);
    assert.doesNotMatch(body, /from public\./i, `${name} must not read tables`);
  }
});

test("the English hash covers the image identity and the turns", () => {
  const body = block("vlm_english_hash");

  assert.match(body, /p_image_key text/);
  assert.match(body, /p_turns jsonb/);
  assert.match(body, /jsonb_array_elements/);
  assert.match(body, /sha256/);
  assert.match(body, /encode\([\s\S]*'hex'/);
});

test("commit chunk validates prefix, storage, pause and duplicates", () => {
  const body = block("vlm_commit_chunk");

  assert.match(body, /starts_with\(v_path, v_prefix\)/);
  assert.match(body, /v_path !~ /);
  assert.match(body, /VLM_STORAGE_FULL/);
  assert.match(body, /VLM_PAUSE_DB/);
  assert.match(body, /VLM_PAUSE_QUEUE/);
  assert.match(body, /upload_pause_state\(\)/);
  assert.match(body, /'duplicate_hash'/);
  assert.match(body, /vlm_english_hash\(v_image_key, v_turns\)/);
  assert.match(body, /on conflict \(english_hash\) do nothing/);
  assert.match(body, /VLM_CHUNK_CONFLICT/);
});

test("commit chunk refuses a sample outside its own batch and uploader", () => {
  const body = block("vlm_commit_chunk");

  assert.match(body, /v_prefix := v_uid::text \|\| '\/' \|\| p_batch_id::text \|\| '\/'/);
  assert.match(body, /v_path !~ '\^\[0-9a-f-\]\{36\}\/\[0-9a-f-\]\{36\}\/\[0-9\]\{6\}\\\.\(webp\|jpg\)\$'/);
});

test("submit translation re-checks structure, tokens and script", () => {
  const body = block("submit_vlm_translation");

  assert.match(body, /vlm_token_sequence\(v_content\)/);
  assert.match(body, /vlm_khowar_error\(v_content\)/);
  assert.match(body, /INVALID_TURNS/);
  assert.match(body, /ALREADY_SUBMITTED/);
  assert.match(body, /RATE_LIMIT/);
  assert.match(body, /interval '1 hour'/);
  assert.match(body, /delete from public\.vlm_claims/);
});

test("the script check strips special tokens before counting letters", () => {
  const body = block("vlm_khowar_error");

  assert.match(body, /regexp_replace/);
  assert.match(body, /<\[A-Za-z0-9_\|:\/-\]\+>/);
  assert.match(body, /regexp_count\(v_text/);
});

test("claim next excludes skips, own translations and other live claims", () => {
  const body = block("claim_next_vlm");

  assert.match(body, /vlm_skips/);
  assert.match(body, /vlm_translations/);
  assert.match(body, /c\.contributor_id <> v_uid/);
  assert.match(body, /c\.expires_at > now\(\)/);
  assert.match(body, /for update skip locked/i);
});

test("delete batch needs a typed confirmation when work is included", () => {
  const body = block("vlm_delete_batch");

  assert.match(body, /DELETE_CONFIRM_REQUIRED/);
  assert.match(body, /p_confirm/);
  assert.match(body, /'DELETE'/);
  assert.match(body, /review_log/);
  assert.match(body, /vlm_deletions/);
  assert.match(body, /insert into public\.vlm_deletions/);
});

test("a safe delete only touches open untouched samples", () => {
  const body = block("vlm_delete_batch");

  assert.match(body, /i\.status = 'open'/);
  assert.match(body, /not exists \(select 1 from public\.vlm_translations t where t\.item_id = i\.id\)/);
  assert.match(body, /not exists \(select 1 from public\.vlm_claims c where c\.item_id = i\.id\)/);
});

test("the storage bucket is private with the expected object policies", () => {
  assert.match(
    migration,
    /insert into storage\.buckets \(id, name, public, file_size_limit, allowed_mime_types\)[\s\S]*?'vlm-images'[\s\S]*?false[\s\S]*?5242880[\s\S]*?image\/webp[\s\S]*?image\/jpeg/,
  );

  for (const policy of [
    "vlm-images: read own prefix",
    "vlm-images: staff read",
    "vlm-images: claim read",
    "vlm-images: insert own prefix",
    "vlm-images: update own prefix",
    "vlm-images: delete own prefix",
    "vlm-images: admin delete",
  ]) {
    assert.ok(migration.includes(`create policy "${policy}"`), `${policy} is missing`);
  }

  assert.match(migration, /storage\.foldername\(name\)\)\[1\] = \(select auth\.uid\(\)\)::text/);
  assert.match(migration, /vlm_can_read_image\(name\)/);
});

test("item rows carry the dataset provenance columns", () => {
  for (const column of [
    "source_name",
    "source_row_ids",
    "source_item_id",
    "image_url",
    "image_source_sha256",
    "license",
    "attribution",
    "image_purged_at",
    "image_exported_at",
  ]) {
    assert.ok(
      new RegExp(`\\b${column}\\b`).test(migration),
      `${column} is missing from 0015`,
    );
  }
});

test("item, translation, claim and skip tables are closed to direct access", () => {
  for (const table of ["vlm_items", "vlm_translations", "vlm_claims", "vlm_skips"]) {
    assert.match(
      migration,
      new RegExp(`revoke all on table public\\.${table} from public, anon, authenticated`),
      `${table} must be revoked`,
    );
    assert.doesNotMatch(
      migration,
      new RegExp(`create policy "[^"]+" on public\\.${table}\\b`),
      `${table} must not have a row policy`,
    );
    assert.doesNotMatch(
      migration,
      new RegExp(`grant [a-z ,]+ on table public\\.${table} to`),
      `${table} must not be granted`,
    );
  }
});

test("every RPC is revoked from anon and granted to authenticated", () => {
  for (const name of [
    ...adminFunctions,
    ...contributorFunctions,
    "vlm_storage_status",
    "vlm_can_read_image",
  ]) {
    assert.match(
      migration,
      new RegExp(`revoke all on function public\\.${name}\\(`),
      `${name} must be revoked`,
    );
    assert.match(
      migration,
      new RegExp(`grant execute on function public\\.${name}\\([^\\n]*\\) to authenticated;`),
      `${name} must be granted to authenticated`,
    );
  }
});

test("the migration sets the VLM settings without overwriting existing ones", () => {
  for (const key of [
    "vlm_quota_mb",
    "vlm_chunk_samples",
    "vlm_max_rows_per_chunk",
    "vlm_max_turns",
    "vlm_daily_chunks",
    "upload_pause_open_vlm",
    "upload_pause_vlm_percent",
    "vlm_caption_prompt",
  ]) {
    assert.match(migration, new RegExp(`\\('${key}'`), `${key} is missing`);
  }

  assert.match(migration, /on conflict \(key\) do nothing/);
  assert.match(migration, /\('vlm_quota_mb', '250'\)/);
});

test("the commit function uses a portable suffix check", () => {
  const body = block("vlm_commit_chunk");
  assert.doesNotMatch(
    body,
    /ends_with\(/,
    "PostgreSQL has no ends_with(text, text); use right(...)",
  );
  assert.match(
    body,
    /right\(v_path, char_length\(v_ext\) \+ 1\) <> '\.' \|\| v_ext/,
  );
});

test("the follow up migration carries the same portable suffix check", () => {
  const body =
    commitFixMigration.match(
      /create or replace function public\.vlm_commit_chunk\s*\([\s\S]*?\n\$\$;/i,
    )?.[0] ?? "";
  assert.ok(body, "0016 must redefine vlm_commit_chunk");
  assert.doesNotMatch(body, /ends_with\(/);
  assert.match(
    body,
    /right\(v_path, char_length\(v_ext\) \+ 1\) <> '\.' \|\| v_ext/,
  );
  assert.match(
    commitFixMigration,
    /revoke all on function public\.vlm_commit_chunk\([^)]*\) from public, anon;/,
  );
  assert.match(
    commitFixMigration,
    /grant execute on function public\.vlm_commit_chunk\([^)]*\) to authenticated;/,
  );
});

test("no OCR, instruction or conversation table is altered", () => {
  assert.doesNotMatch(migration, /alter table public\.ocr_/);
  assert.doesNotMatch(migration, /alter table public\.instruction_/);
  assert.doesNotMatch(migration, /alter table public\.conversation_/);
  assert.doesNotMatch(migration, /create or replace function public\.claim_next\(/);
});

test("V3 adds the kind column with a safe backfill and a check", () => {
  assert.match(
    draftsMigration,
    /alter table public\.vlm_items add column if not exists kind text/,
  );
  assert.match(
    draftsMigration,
    /update public\.vlm_items set kind = 'qa' where kind is null/,
  );
  assert.match(
    draftsMigration,
    /check \(kind in \('qa', 'caption'\)\)/,
  );
  assert.match(
    draftsMigration,
    /comment on column public\.vlm_items\.kind/,
  );
});

test("V3 adds the closed per-turn table and backfills old translations", () => {
  for (const column of [
    "translation_id",
    "turn_index",
    "draft_text",
    "final_text",
    "translation_source",
    "edit_distance",
    "created_at",
  ]) {
    assert.match(
      draftsMigration,
      new RegExp(`\\b${column}\\b`),
      `${column} is missing from 0017`,
    );
  }

  assert.match(
    draftsMigration,
    /create table if not exists public\.vlm_translation_turns/,
  );
  assert.match(
    draftsMigration,
    /translation_source in \('human', 'ai_draft_edited'\)/,
  );
  assert.match(
    draftsMigration,
    /revoke all on table public\.vlm_translation_turns from public, anon, authenticated/,
  );
  assert.doesNotMatch(
    draftsMigration,
    /create policy "[^"]+" on public\.vlm_translation_turns\b/,
  );
  assert.match(draftsMigration, /from public\.vlm_translations t/);
  assert.match(draftsMigration, /'human',\s*0/);
  assert.match(draftsMigration, /on conflict \(translation_id, turn_index\) do nothing/);
});

test("V3 edit distance uses only core functions and is immutable", () => {
  const body = blockIn(draftsMigration, "vlm_edit_distance");

  assert.match(body, /immutable/i);
  assert.match(body, /set search_path = public/i);
  assert.doesNotMatch(body, /security definer/i);
  assert.doesNotMatch(body, /from public\./i);
  assert.match(body, /array_fill/);
  assert.match(body, /least\(/);
  assert.match(
    draftsMigration,
    /revoke all on function public\.vlm_edit_distance\(text, text\) from public, anon, authenticated/,
  );
});

test("V3 work status reads every pause source and the hourly limit", () => {
  const body = blockIn(draftsMigration, "vlm_work_status");

  assert.match(body, /security definer/i);
  assert.match(body, /set search_path = public/i);
  assert.match(body, /auth\.uid\(\)/);
  assert.match(body, /upload_pause_state\(\)/);
  assert.match(body, /vlm_storage_status\(\)/);
  assert.match(body, /upload_pause_open_vlm/);
  assert.doesNotMatch(body, /v_reason := 'queue'/);
  assert.match(body, /v_recent >= 60/);
  assert.match(body, /interval '1 hour'/);
});

test("V3 claim is serialized, pause aware and returns kind", () => {
  const body = blockIn(draftsMigration, "claim_next_vlm");

  assert.match(body, /out_kind text/);
  assert.match(body, /pg_advisory_xact_lock\(hashtext\('vlm_claim_next'\)::bigint\)/);
  assert.match(body, /VLM_PAUSE_DB/);
  assert.match(body, /VLM_PAUSE_STORAGE/);
  assert.doesNotMatch(body, /VLM_PAUSE_QUEUE/);
  assert.match(body, /VLM_RATE_LIMIT/);
  assert.match(body, /for update skip locked/i);
  assert.match(body, /i\.kind/);
});

test("V3 renew keeps an unexpired claim and rejects conflicts", () => {
  const body = blockIn(draftsMigration, "renew_vlm_claim");

  assert.match(body, /CLAIM_EXPIRED/);
  assert.match(body, /CLAIMED_BY_OTHER/);
  assert.match(body, /ALREADY_SUBMITTED/);
  assert.match(body, /on conflict \(item_id, contributor_id\)/);
  assert.match(body, /returning expires_at into v_expires/);
});

test("V3 submit records the draft, source and unchanged rejection", () => {
  const body = blockIn(draftsMigration, "submit_vlm_translation");

  assert.match(body, /vlm_work_status\(\)/);
  assert.match(body, /vlm_translation_turns/);
  assert.match(body, /vlm_edit_distance\(v_draft, v_content\)/);
  assert.match(body, /DRAFT_UNCHANGED/);
  assert.match(body, /'ai_draft_edited'/);
  assert.match(body, /'human'/);
  assert.match(body, /v_item\.kind = 'caption' and v_index = 0/);
  assert.match(body, /changed the fixed caption prompt/);
  assert.match(body, /delete from public\.vlm_claims/);
  assert.match(body, /RATE_LIMIT/);
});

test("V3 flag inserts a skip so the item leaves that contributor's queue", () => {
  const body = blockIn(draftsMigration, "report_vlm_issue");

  assert.match(body, /insert into public\.vlm_skips/);
  assert.match(body, /on conflict \(item_id, contributor_id\) do nothing/);
  assert.match(body, /delete from public\.vlm_claims/);
  assert.match(body, /insert into public\.report_issues/);
});

test("V3 commit chunk stores the sample kind", () => {
  const body = blockIn(draftsMigration, "vlm_commit_chunk");
  const pick = (sql: string) =>
    sql.match(
      /create (?:or replace )?function public\.vlm_commit_chunk\s*\([\s\S]*?\n\$\$;/i,
    )?.[0] ?? "";

  assert.ok(body);
  assert.match(
    pick(draftsMigration),
    /target_count,\s*kind,\s*image_path,/,
  );
  assert.match(
    pick(draftsMigration),
    /case when v_sample ->> 'kind' = 'caption' then 'caption' else 'qa' end/,
  );
  assert.doesNotMatch(body, /ends_with\(/);
  assert.match(
    body,
    /right\(v_path, char_length\(v_ext\) \+ 1\) <> '\.' \|\| v_ext/,
  );
});

test("V3 grants every new contributor RPC and hides the helper", () => {
  for (const signature of [
    "claim_next_vlm\\(\\)",
    "renew_vlm_claim\\(uuid\\)",
    "submit_vlm_translation\\(uuid, jsonb\\)",
    "report_vlm_issue\\(uuid, text\\)",
    "vlm_work_status\\(\\)",
    "vlm_commit_chunk\\(uuid, integer, bigint, bigint, text, jsonb, jsonb, boolean\\)",
  ]) {
    assert.match(
      draftsMigration,
      new RegExp(`revoke all on function public\\.${signature} from public, anon;`),
      `${signature} must be revoked`,
    );
    assert.match(
      draftsMigration,
      new RegExp(`grant execute on function public\\.${signature} to authenticated;`),
      `${signature} must be granted`,
    );
  }

  assert.doesNotMatch(
    draftsMigration,
    /grant execute on function public\.vlm_edit_distance/,
  );
});

test("V3 adds no non-Postgres function names", () => {
  const denylist = [
    "ends_with",
    "isnull",
    "ifnull",
    "nvl",
    "iif",
    "dateadd",
    "datediff",
    "getdate",
    "charindex",
    "string_split",
    "len",
  ];
  const withoutComments = (sql: string) => sql.replace(/--[^\n]*/g, "");

  for (const file of [migration, commitFixMigration, draftsMigration]) {
    const code = withoutComments(file);
    for (const name of denylist) {
      const pattern = new RegExp(`\\b${name}\\s*\\(`, "i");
      assert.doesNotMatch(
        code,
        pattern,
        `${name} is not a PostgreSQL 15 function`,
      );
    }
  }
});

test("V3 does not alter OCR, instruction or conversation tables", () => {
  assert.doesNotMatch(draftsMigration, /alter table public\.ocr_/);
  assert.doesNotMatch(draftsMigration, /alter table public\.instruction_/);
  assert.doesNotMatch(draftsMigration, /alter table public\.conversation_/);
  assert.doesNotMatch(draftsMigration, /create or replace function public\.claim_next\(/);
});

