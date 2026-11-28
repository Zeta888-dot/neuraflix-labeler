# VLM Data plan (image + text translation)

Status: approved with changes. V1 and V2 are implemented. No other phase has started.

The primary dataset is `allenai/pixmo-ask-model-anything`. Rows are `{image_url, image_sha256, question, answer}`, one row per question and answer, and the same image repeats across rows. The normal shape is therefore one image with many turns, not one image with one turn. Section 6.1, section 7 and phase V2 reflect that.

Decisions taken at approval:

1. Purge removes the remote object only after the local copy is verified: the file exists and its size and sha256 match the manifest. Export reads the local synced copy, so a purged item still exports. An item is skipped at export only when its local image is missing.
2. `vlm_quota_mb` is a separate 250 MB budget.
3. Caption-only rows get a synthesized prompt, and that prompt is an admin setting (`vlm_caption_prompt`), not a hardcoded English string. Low priority, applied when caption imports are built.
4. URLs are not fetched by the app. V1 to V3 accept a folder or a zip only. Images are downloaded and verified offline by `scripts/prep-vlm-dataset.ts` (section 7.2).
5. The Qwen image entry appears in the first user message only.

Scope: a new module where an admin loads an open-source English vision-language dataset in small chunks, contributors translate the English turns into Khowar while the image stays visible, review approves the result, and local scripts export the approved rows in a Qwen-3.5 VL ready format.

## 1. What was studied

Project rules and brief:

- `AGENTS.md`, `DESIGN.md`, `LABELER.md`, `HANDOFF.md`
- `ADMIN_UPLOAD_PLAN.md` was not treated as a rule source, only as history for the L8 phases.

Existing code read end to end:

| Area | Files |
| --- | --- |
| Chunk loader | `src/app/(app)/admin/upload/upload-client.tsx`, `actions.ts`, `src/lib/admin/upload/{hash,line-chunks,prepare,csv,validate,parse,types,status}.ts` |
| Translation workspaces | `src/app/(app)/instructions/*`, `src/app/(app)/conversations/*`, `src/components/translation/translation-pair.tsx`, `src/components/khowar/KhowarField.tsx`, `src/lib/{khowar,instructions,conversations,instruction-drafts,conversation-drafts}.ts` |
| OCR image flow | `src/app/(app)/ocr/*`, `src/lib/ocr/{draft-store,submit,encode,segmenter,straighten,ocr-server}.ts` |
| Review and admin | `src/app/(app)/review/*`, `src/lib/{review,review-server,admin,admin-server}.ts`, `src/app/(app)/admin/page.tsx` |
| Export and media | `scripts/export.ts`, `scripts/sync.ts`, `scripts/purge-ocr.ts`, `scripts/lib/{export-core,export-data,ocr-query,sync-core,fs-safe,image-check,local-image,ocr-paths}.ts` |
| Schema | `supabase/migrations/0001` to `0014`, especially `0006_ocr.sql`, `0007_review.sql`, `0010_import_text.sql`, `0013_skip_items.sql`, `0014_import_delete.sql` |
| Shell | `src/components/app-shell/{app-shell,nav-items}.tsx`, `src/app/globals.css` |

Baseline measured in this session, before any change:

- `npm run test:core`: 161 tests, 161 pass
- `npm run test:export`: 28 tests, 28 pass
- `npm run test:ocr` and `npm run test:upload` are separate scripts and will be run too. The brief mentions 73 core + 27 export, but the tree is ahead of that number. The plan treats 161 core and 28 export as the current baseline and requires them to stay green.

Next.js version note: `next` is 16.4.2 with `cacheComponents` and `partialPrefetching` on. Every phase that touches a route, a server action or image rendering starts by reading the relevant guide under `node_modules/next/dist/docs/01-app/` (`02-guides/server-actions.md`, `08-caching.md`, `12-images.md`, `15-route-handlers.md`).

## 2. Design read

Reading this as an in-product labeling workspace for Khowar contributors and admins, with the existing Vercel derived labeler language, leaning toward the current tokens, `Card`, `Button`, `KhowarField`, sticky action bar and sidebar patterns rather than a new visual direction.

The only new visual object is the image viewer. It uses `bg-surface-2`, hairline borders, `rounded-lg`, the existing elevation levels, and no new accent colour. Zoom controls are small ghost buttons with Phosphor light icons. The lightbox is a Level 5 surface on the existing modal language.

## 3. Goals

1. Admin uploads LLaVA JSON or JSONL, simple question and answer rows, caption rows, and the prepared PixMo JSONL. Images come from a selected folder or a zip, never from a URL at runtime.
2. Each "Load next chunk" adds at most 20 samples. A sample is one image with its turns, and the full dataset is never copied into Supabase.
3. Images are decoded, resized to 1024 px on the long edge, encoded as WebP quality 0.8 in the browser, and uploaded to a private bucket. The prep script does the same for the offline dataset, verifies the source sha256, writes the final WebP hash as `image_sha256`, and re-decodes every output file with sharp before it reaches the app.
4. Contributors see image, English turns and Khowar fields in one workspace. Special tokens such as `<image>` are shown as fixed chips and are never editable.
5. Multi-turn samples get per-sample progress.
6. Drafts live in IndexedDB. Zoom lives in localStorage.
7. Review reuses the existing queue, roles and `allow_self_review`.
8. Admin can delete one imported sample or a whole batch, including its Storage objects.
9. Approved rows export as Qwen VL content-list JSONL plus the images folder, with an optional LLaVA JSON.
10. Sync and purge treat VLM images exactly like OCR line images: download and verify locally, then delete the remote object only after a matching local copy exists.
11. Contributor credit appears in `contributors.csv`.

## 4. Non-goals

- No training run, no tokenizer template baked into the export, no model download.
- No OCR pool changes. No instruction or conversation table changes except the two review functions listed in phase V4.
- No browser-side service role key. `SUPABASE_SERVICE_ROLE_KEY` stays inside `scripts/`.
- No new npm dependency.

## 5. Reuse map

| Need | Existing pattern to reuse | What is new |
| --- | --- | --- |
| Chunked browser import | `hash.ts` chained file hash, `line-chunks.ts` byte reader, `prepare.ts`, `validate.ts`, `parse.ts`, `upload-client.tsx` preview and resume | VLM row parser, image resolver, 20 sample chunk, image upload before commit |
| Claim queue | `claim_next` shape, 30 minute expiry, claim renewal, `skips` exclusion from 0013 | `vlm_claims`, `vlm_skips`, `claim_next_vlm`, `skip_vlm_item` |
| Translation screen | `TranslationPairCard` layout logic, `KhowarField`, draft autosave, validation warnings, sticky action bar, Ctrl + Enter | Image viewer, token chips, per-part fields, IndexedDB draft |
| Review | `review_next`, `review_counts`, `review_*` RPCs, `review-cards.tsx`, `RejectDialog`, `allow_self_review` | `vlm` kind, image signing, `review_vlm` |
| Admin deletion | `delete-source-dialog.tsx`, preview, protected rows, `DELETE` confirmation | VLM RPCs plus Storage object removal |
| Quota and pause | `ocr_storage_status`, `upload_pause_state`, `decideQuota` | `vlm_storage_status`, `vlm_quota_mb`, `VLM_STORAGE_FULL`, `VLM_PAUSE_*` |
| Export | `export-core.ts` builders, `toJsonl`, split by item id, `datasetNotes`, manifest, `contributors.csv` | VLM builders, Qwen content list, LLaVA JSON, image folder |
| Media lifecycle | `sync-core.ts`, `fs-safe.ts`, `local-image.ts`, `purge-ocr.ts` | VLM path rules, VLM manifest, `--vlm` mode |

## 6. Data model

New tables only. The existing OCR, instruction and conversation tables are not altered in V1 to V3. Phase V4 alters one check constraint on `review_log` and replaces two review functions, because the requirement is to reuse the review queue.

### 6.1 `public.vlm_items`

One row per image. A sample is one image plus its English turns. One image with many turns is the normal case: the source dataset has one row per question and answer for the same image, and the prep script groups those rows into one sample.

```text
id uuid primary key
english jsonb not null            -- { turns: [{ role: "user"|"assistant", content: string }] }
english_hash text not null unique -- dedupe key: image identity plus the turn sequence
status text not null default 'open' check (status in ('open','complete','retired'))
target_count integer not null default 1 check (target_count >= 1)
image_path text not null unique   -- <uploader uuid>/<batch uuid>/<row index>.<webp|jpg>
image_ext text not null check (image_ext in ('webp','jpg'))
image_width integer not null check (image_width > 0)
image_height integer not null check (image_height > 0)
image_bytes integer not null check (image_bytes > 0)
image_sha256 text not null         -- sha256 of the stored, resized image
original_image_name text
image_exported_at timestamptz
image_purged_at timestamptz
source_name text                   -- e.g. "Ai2 PixMo-AskModelAnything"
source_row_ids jsonb not null default '[]'::jsonb -- source rows grouped into this sample
source_item_id text                -- the source id when the file has one
image_url text                     -- provenance only, never fetched by the app
image_source_sha256 text           -- the source file sha256, when the dataset provides one
license text                       -- e.g. "ODC-BY-1.0"
attribution text                   -- e.g. "Ai2 PixMo-AskModelAnything"
batch_id uuid not null references public.vlm_batches (id) on delete cascade
row_index integer not null
created_at timestamptz not null default now()
unique (batch_id, row_index)
```

Why the image columns are provenance only: the app never downloads a URL. The prep script verifies the source bytes, drops dead links and mismatches, and writes a local JSONL plus an images folder. It keeps the original hash as `image_source_sha256` provenance and writes the final WebP hash as `image_sha256`. The browser checks the file it actually reads against `image_sha256` only, because resizing changes the hash. The app only ever sees a local file or an already downloaded and hashed image.

Why `english_hash` includes the image identity: the same question text can appear under two different images in PixMo. The hash source is `sha256:<image_source_sha256>` when present, otherwise `ref:<normalized image reference>`, then the turn sequence. Re-importing the same dataset with a new batch id therefore still dedupes. This is mirrored by `vlm_english_hash` in `0015_vlm_core.sql`.

Grouping rules at import:

- Rows that share an image identity (source sha256 when present, otherwise the normalized image reference `image_url` or local path) become one sample.
- Turns are appended in file order: question, answer, question, answer.
- A group is capped by `vlm_max_turns`, default 20. Leftover pairs are skipped with `group_turn_limit` and listed in the row error report. The prep script caps pairs per image so this is rare.
- A sample needs at least one pair, so 2 turns minimum.
- Two rows with the same image identity, the same turns and different source row ids are one sample with both row ids in `source_row_ids`.
- A row with an unknown or missing image is rejected on its own, never merged.

### 6.2 `public.vlm_translations`

```text
id uuid primary key
item_id uuid not null references public.vlm_items (id) on delete cascade
contributor_id uuid not null references public.profiles (id) on delete cascade
turns jsonb not null              -- Khowar turns, same roles and count
status text not null default 'draft'
  check (status in ('draft','submitted','approved','rejected'))
reviewer_id uuid references public.profiles (id) on delete set null
review_note text
created_at timestamptz not null default now()
submitted_at timestamptz
exported_at timestamptz
```

There is no `draft` write path from the browser. Drafts stay in IndexedDB, exactly like OCR. The column exists for parity and for a future server draft, but only `submitted` is inserted by the RPC.

### 6.3 Batch and import tables

- `public.vlm_batches`: `id`, `created_by`, `file_name`, `file_size`, `file_hash`, `source_label`, `status` (`active|paused|completed|abandoned`), `chunk_size` default 20, `next_chunk_index`, `next_row`, `loaded_rows`, `skipped_rows`, `invalid_rows`, `created_at`, `updated_at`, `completed_at`.
- `public.vlm_batch_chunks`: `batch_id`, `chunk_index`, `start_row`, `end_row`, `content_hash`, `loaded`, `skipped`, `invalid`, `created_at`, unique `(batch_id, chunk_index)`. This is the resume anchor.
- `public.vlm_batch_errors`: `batch_id`, `row_index`, `reason`, `detail`, `created_at`.
- `public.vlm_deletions`: audit of admin deletes, same shape as `import_deletions`.

Chunk rows carry `english`, `english_hash`, `image_path`, `image_ext`, dimensions, bytes, sha256, original name, and the source metadata: `source_name`, `source_row_ids`, `source_item_id`, `image_url`, `image_source_sha256`, `license`, `attribution`. The RPC validates all of them, inserts the items and the chunk record in one transaction, and recomputes `english_hash` itself from the image identity and the turns, so a changed client cannot slip a hash in.

### 6.4 Claims and skips

- `public.vlm_claims`: `item_id`, `contributor_id`, `expires_at`, unique `(item_id, contributor_id)`; one row per contributor per item, same as `claims`.
- `public.vlm_skips`: `item_id`, `contributor_id`, `created_at`, primary key `(item_id, contributor_id)`.

Isolated tables are deliberate. Extending `claims.kind` and `skips.kind` would mean replacing the instruction and conversation `claim_next`, which is the highest risk change in the repo. The VLM queue gets `claim_next_vlm`, `skip_vlm_item`, `clear_vlm_skips` and `skipped_vlm_count` with the same behaviour, including the Skip fix from 0013.

### 6.5 RPCs in `0015_vlm_core.sql`

Admin only, each checks `auth.uid()` and `is_admin()` and pins `search_path`:

- `vlm_create_batch(file name, size, hash, source label, chunk size, target count)`
- `vlm_verify_resume(batch id, chunk index, start row, end row, content hash)`
- `vlm_commit_chunk(batch id, chunk index, start row, end row, content hash, samples jsonb, errors jsonb, done boolean)`
- `vlm_set_batch_status(batch id, status)`
- `vlm_batch_status(batch id)`
- `vlm_batches(limit)`
- `vlm_batch_errors(batch id, offset, limit)`
- `vlm_delete_preview(batch id)`
- `vlm_batch_items(batch id, limit, offset)`
- `vlm_delete_batch(batch id, include work, confirm)`
- `vlm_item_delete_preview(item id)`
- `vlm_delete_item(item id, include work, confirm)`
- `vlm_deletion_log(limit)`, the audit read. The table is `vlm_deletions`.
- `vlm_admin_status()` returns one jsonb payload: storage meter, database meter, open items, chunks committed today, pause thresholds, batch counts.

Contributor facing:

- `claim_next_vlm()` returns `out_item_id`, `out_english`, `out_source` (the source name), `out_image_path`, `out_image_width`, `out_image_height`, `out_target_count`, `out_claimed_until`.
- `release_vlm_claim(item id)`
- `skip_vlm_item(item id)`
- `clear_vlm_skips()`
- `skipped_vlm_count()`
- `submit_vlm_translation(item id, turns jsonb)` inserts `submitted`, deletes the claim, recomputes the item.
- `report_vlm_issue(item id, note)` inserts into the existing `report_issues` with `kind = 'vlm'` and releases the claim. `report_issues.kind` is free text, so no change is needed there.

`submit_vlm_translation` re-checks in SQL:

- the caller holds an unexpired claim on that item, or the claim expired while they typed and the item is still open and untranslated by them, the same rule as conversations
- the item is `open`
- the Khowar turns have the same count and roles as `english.turns`
- every content is 1 to 4000 characters and, with special tokens removed, has at least 60 percent Arabic script letters and under 20 percent Latin letters
- the special token sequence in each turn equals the English token sequence, so a contributor cannot drop or add `<image>` or another `<...>` token
- the submission rate limit, one rolling hour, 60 per contributor, admins included, matching the other modules

### 6.6 RLS and grants

- `vlm_items`: RLS on, no row policy and no table grant. Reads go through `claim_next_vlm` and `vlm_batch_items`, both security definer. This is stronger than an owner policy and avoids a policy that recurses into `vlm_claims`.
- `vlm_translations`, `vlm_claims`, `vlm_skips`: RLS on, no direct access, security definer RPCs only.
- `vlm_batches`, `vlm_batch_chunks`, `vlm_batch_errors`, `vlm_deletions`: admin-only policy, `select` granted to `authenticated`, every write through the admin RPCs. Same posture as `import_sources`.
- All functions: `revoke all from public, anon` then `grant execute to authenticated`.
- A small security definer helper `vlm_can_read_image(path)` returns true for the uploader, staff, or a contributor holding a live claim on the item. Storage RLS uses it, so signed URL creation works for the contributor who just claimed the sample without exposing every image to every account.

### 6.7 Storage

Bucket `vlm-images`, private.

```sql
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('vlm-images', 'vlm-images', false, 5242880, array['image/webp', 'image/jpeg'])
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;
```

Policies on `storage.objects`:

- read own prefix `<uploader uuid>/...`
- read through `vlm_can_read_image(name)` for the contributor holding the claim and for staff
- insert, update and delete only under the caller's own prefix. An admin uploading a chunk is the owner, so admin deletion through the browser session is allowed by the same policy.

Path: `<uploader uuid>/<batch uuid>/<row index padded to 6>.<webp|jpg>`. Row index is stable for a given file, so retrying a chunk overwrites the same object instead of creating a second copy.

Image cap: 5 MB per object. The browser targets about 100 to 250 KB for a 1024 px WebP, so 20 samples is roughly 2 to 5 MB per chunk.

### 6.8 Quota and pause

- New setting `vlm_quota_mb` in `app_settings`, default 250. The admin can change it with SQL, same as `ocr_quota_mb`.
- `vlm_storage_status()` sums `image_bytes` where `image_purged_at is null`, and returns used, quota, percent, warning at 60, paused at 80.
- `vlm_admin_status()` also reports the existing database meter and the OCR meter, so the admin card shows the whole free tier position.
- Chunk commit is refused with `VLM_STORAGE_FULL` when the projected used bytes pass 80 percent of `vlm_quota_mb`.
- Chunk commit is refused with `VLM_PAUSE_DB` when the existing `upload_pause_state()` database pause is on, or with `VLM_PAUSE_QUEUE` when open VLM items reach `upload_pause_open_vlm` default 100.
- `vlm_daily_chunks` default 40. A non-admin is refused with `VLM_DAILY_LIMIT` after 40 committed chunks in 24 hours. `is_admin()` is exempt from this count, and from nothing else. The storage and pause checks always run.
- Sync and purge are never blocked by a pause. Purge is the way out of a storage pause.

### 6.9 Migration files

- `supabase/migrations/0015_vlm_core.sql`: tables, indexes, RLS, bucket, policies, quota and pause functions, admin import RPCs, claim, skip, submit, delete. This is the base file to paste into the Supabase SQL editor for V1 and V2.
- `supabase/migrations/0016_vlm_commit_fix.sql`: replaces `vlm_commit_chunk` with a portable suffix check. Paste after 0015. It fixes the V2 import bug where PostgreSQL raised `function ends_with(text, text) does not exist` after every image had uploaded. It is idempotent and changes only the function.
- `supabase/migrations/0018_vlm_review.sql`: adds `vlm` to the `review_log` kind check, replaces `review_next` and `review_counts`, adds `review_vlm_translation` and `vlm_review_image`. Paste after 0017, before phase V4 is tested. V3 uses `0017_vlm_drafts.sql`.

Both are idempotent. They use `create table if not exists`, `create or replace function`, guarded constraint drop and recreate, `drop policy if exists` before create, and `insert ... on conflict`.

## 7. Input formats and import pipeline

### 7.1 Accepted row shapes

1. LLaVA JSON or JSONL

```json
{"id":"0001","image":"0001.jpg","conversations":[
  {"from":"human","value":"<image>\nWhat is in this picture?"},
  {"from":"gpt","value":"A red bicycle leaning on a wall."}
]}
```

- `human` maps to `user`, `gpt` maps to `assistant`.
- 2 to 20 turns, strictly alternating, starting with `human` and ending with `gpt`.
- Each value is trimmed to 4000 characters.
- The first human value may contain `<image>` anywhere. It is preserved exactly.
- Unknown `from` values reject the row.

2. Simple question and answer

```json
{"id":"0002","image":"0002.png","question":"What colour is the car?","answer":"Blue."}
```

3. Caption only

```json
{"id":"0003","image":"0003.png","caption":"A market street in the morning."}
```

Caption rows become `user: "<image>\n" + vlm_caption_prompt` plus `assistant: caption`. The prompt comes from the `app_settings` row `vlm_caption_prompt`, which holds a Khowar string, so the prompt is already in the target language and is never translated. The admin sets it with SQL; the seed value is `دا انځور بیان کړئ.` (describe this image). The prompt is part of the English hash, so changing it creates new samples rather than merging into old ones. Low priority: caption rows are not part of the PixMo prep output, and this path is finished after the main import works.

On the contributor screen an English text part that already passes the Khowar script rule is shown as a locked, non-editable block with the note "Already Khowar". It has no field and is copied unchanged on submit, so only the caption turn needs work.

4. `images` array (Qwen style) is accepted as an image reference only when it contains exactly one string. More than one image rejects the row with `multiple_images`.

`id` is optional in the file. When it is missing or duplicated, the row still imports with the row index as `original_id`, because LLaVA ids are only a source label. A duplicate `english_hash` is skipped, never merged.

### 7.2 Image sources

The app accepts local images only. The admin chooses one of:

- a folder (`input type=file` with `webkitdirectory`)
- a zip, read in the browser

A row whose `image` is an `http`, `https` or `file` URL is rejected with `image_url_not_supported` and the message "Download the images first with npm run prep:vlm". The app never fetches a URL: no server proxy, no SSRF surface, no bytes from the open internet.

The prep script is the download path (section 7.2.1). It writes a JSONL in our import format plus an `images/` folder whose file names match the `image` field exactly, so the folder matches by exact path.

Matching rules, in order:

1. exact relative path from the row, normalized to forward slashes
2. exact base name
3. base name without its extension
4. `<id>` plus any accepted extension

Extensions accepted: `.jpg`, `.jpeg`, `.png`, `.webp`. Case-insensitive. An ambiguous match, two files with the same base name in different folders, rejects the row with `image_ambiguous` and prints both paths.

Zip support needs no dependency:

- `src/lib/vlm/zip.ts` reads the central directory, supports stored and deflate entries, and uses `DecompressionStream("deflate-raw")` for deflate.
- A browser without `DecompressionStream` gets a clear message: extract the folder and select it, or use a stored zip.
- Caps: 500 MB zip, 5000 entries, 15 MB per image, 20 M pixels after decode.

#### 7.2.1 `scripts/prep-vlm-dataset.ts`

A local script, run by the admin, with the service role key only if it needs Supabase at all (it does not). It is the bridge between the Hugging Face dataset and the browser import.

```text
npm run prep:vlm -- --rows 2000 --out data/prep/pixmo-2000 --seed 20261115
npm run prep:vlm -- --rows 50 --out data/prep/pixmo-50 --dev
npm run prep:vlm -- --verify --out data/prep/pixmo-50
```

What it does, in order:

1. Reads `allenai/pixmo-ask-model-anything` through the Hugging Face datasets server or a local parquet export. `--source <path or dataset id>` overrides the default. `--rows` is the number of source rows to consider, default 2000. `--dev` writes a 50 row set with a fixed seed for development.
2. Groups rows by `image_url`. Each group is one candidate sample.
3. Downloads each image once, with a 15 second timeout, a 15 MB cap, an image content type check and at most 3 redirects. A dead link drops every row of that group and is counted, never retried forever.
4. Verifies `image_sha256` from the dataset against the downloaded bytes when the field is present. A mismatch drops the group and prints the expected and actual prefix. The verified source hash is kept as `image_source_sha256` provenance.
5. Filters turns: `question` at most 30 words, `answer` at most 80 words, both configurable with `--max-question-words` and `--max-answer-words`. Empty or whitespace rows are dropped. A group keeps at most `--max-pairs` pairs per image, default 10, so the sample stays inside the 20 turn cap.
6. Drops a group with no surviving pair. Never fabricates a turn.
7. Resizes each kept image so the long edge is at most 1024 px, never upscaling, and encodes WebP quality 0.8. The original is not kept.
8. Writes `images/<sha256 prefix>_<n>.webp` and one JSONL row per image in our import format. `image_source_sha256` is the original download, `image_sha256` is the final WebP:

```json
{"id":"pixmo-000123","image":"images/3f9a1c2b7d.webp","source_name":"Ai2 PixMo-AskModelAnything","source_row_ids":["1234","1235","1236"],"image_url":"https://...","image_source_sha256":"<source sha256>","image_sha256":"<final WebP sha256>","license":"ODC-BY-1.0","attribution":"Ai2 PixMo-AskModelAnything","conversations":[{"from":"human","value":"<image>\nWhat is ...?"},{"from":"gpt","value":"..."}]}
```

9. Verifies the output before returning: for every JSONL row it checks the path, recomputes the file sha256 against `image_sha256`, and decodes the image with sharp. A missing file, a mismatch or a failed decode is listed. The same pass runs alone with `--verify` and never downloads anything.
10. Writes `prep-report.json` with counts: rows read, groups seen, groups kept, dead links, sha mismatches, filtered turns, pairs dropped by the pair cap, bytes downloaded, bytes written, and the final verification result. No URLs are logged in the report, only counts and row ids.
11. Writes `LICENSES.md` next to the output with the attribution block from section 7.2.2, so every prepared folder carries its own provenance.

Limits: the script is sequential or 4 way parallel at most, and it never stores a full image list in memory beyond the row slice. It is safe to stop and run again: an existing source image with the right sha256 is reused, not downloaded twice. The browser import checks only `image_sha256` against the file it reads; `image_source_sha256` is provenance and is never compared to the resized WebP.

#### 7.2.2 Attribution

The repository gains `LICENSES.md` at the root, and every prepared dataset folder gets a copy. It states:

- Dataset: Ai2 PixMo-AskModelAnything, Allen Institute for AI.
- License: ODC-BY-1.0, with the attribution text required by that license.
- The dataset card states a research and educational intent. It is not a license, so we quote it as context and do not treat it as permission.
- The dataset contains Claude-generated answers under Anthropic's terms, which are separate from the ODC-BY-1.0 license on the collection.
- Our derived output keeps the attribution fields in `vlm_items` and in `vlm/manifest.json`, and the export notes repeat them.
- Khowar translations are our contribution and are credited to the labeler in `contributors.csv`.

### 7.3 Decode, resize, encode

`src/lib/vlm/image-client.ts`, browser only:

1. `createImageBitmap(blob, { imageOrientation: "from-image" })`, the same call the OCR segmenter uses.
2. Reject above 20 M pixels.
3. Draw to a canvas with the long edge at most 1024 px. Never upscale. Keep the aspect ratio. Fill white first so transparent PNGs do not become black.
4. `canvas.toBlob("image/webp", 0.8)`. If the browser returns another type, fall back to JPEG quality 0.85, the same fallback style as `src/lib/ocr/encode.ts`.
5. Reject above 5 MB after encoding. That should be rare at 1024 px.
6. Return `{ blob, type, ext, width, height, bytes }`.
7. `original_image_name` keeps the file name or URL basename for audit. Nothing else about the original is stored.

The browser never uploads the full size original. The original file or URL response is held in memory for one sample at a time and dropped after encoding.

### 7.4 Chunk protocol

Same shape as the text import, with images and grouping:

1. The admin picks the file and the image source. The browser computes the chained file hash with `hashFile`.
2. `vlm_create_batch` creates or resumes a batch. The response includes `next_chunk_index`, `next_row` and the last chunk anchor.
3. On "Load next chunk":
   - read rows with the existing `line-chunks.ts` byte reader until 20 sample groups are formed or `vlm_max_rows_per_chunk` (default 200 rows) is reached, so memory stays bounded and a chunk still holds about 20 images
   - parse and validate each row, then group rows that share an image identity (section 6.1)
   - resolve each group image, decode, resize and encode once per image
   - upload each encoded image with `upsert: true`, two retries with backoff, the same retry shape as `uploadWithRetry` in the OCR workspace
   - collect a row or group error when any step fails and leave those rows out of the chunk
   - send the surviving samples plus the chunk anchor to `vlm_commit_chunk`
4. The RPC checks the anchor, caps the chunk at 20 samples and 5 MB of image bytes, validates every path against the caller prefix and the batch id, recomputes `english_hash`, inserts the items, records the chunk, and advances the batch counters. One transaction.
5. Re-committing the same chunk is idempotent. A sample that already exists with the same `english_hash` is counted as skipped, not inserted.
6. A committed chunk revalidates `/admin/upload`, `/admin`, `/dashboard` and `/vlm`, the same list the text import uses.

The chunk anchor is the row range, not the sample count: `start_row`, `end_row` and a hash of the rows read. That keeps resume exact when a chunk stops early because it already has 20 images. `next_row` is the row after the last consumed row.

The prepared PixMo JSONL has one row per image with every question and answer pair, so in the normal path 20 rows are 20 samples. A raw question and answer file is grouped first: the client reads until it has 20 complete image groups, or the row cap, and stops on a row that starts a new image so a group is never split across chunks. A group that repeats the same image in a later chunk becomes its own sample, which is valid because the hash includes the turns.


Uploading images before the RPC can leave an object behind if the RPC fails. The retry writes the same path with `upsert`, so the object is reused, not duplicated. A batch delete removes the whole prefix. The plan also adds a `vlm_orphan_scan` note for V6, a read only admin count of objects without a matching item, so the state is visible rather than silent.

### 7.5 Per-row errors

Reason codes, written to `vlm_batch_errors` and shown in the preview:

`invalid_json`, `row_too_large`, `empty_row`, `not_an_object`, `missing_image`, `invalid_image`, `invalid_image_sha256`, `multiple_images`, `image_not_found`, `image_ambiguous`, `unsupported_image_type`, `image_too_large`, `image_decode_failed`, `image_url_not_supported`, `invalid_conversation`, `too_few_turns`, `too_many_turns`, `invalid_role`, `missing_content`, `content_too_long`, `roles_not_alternating`, `must_end_assistant`, `empty_question`, `empty_answer`, `empty_caption`, `source_too_long`, `source_row_ids_too_long`, `missing_image_identity`, `group_turn_limit`, `duplicate_row`, `duplicate_hash`, `invalid_row_index`, `invalid_image_path`, `invalid_image_ext`, `invalid_image_size`, `invalid_turns`, `insert_failed`, `storage_full`.

The browser reasons come from `vlmRowReasons` in `src/lib/vlm/limits.ts`. The server reasons are added inside `vlm_commit_chunk` for a malformed sample, a duplicate hash and an insert failure.

`group_turn_limit` is per row: the pair was valid but landed past `vlm_max_turns` for its image, so it was left out. Its detail names the image identity and the cap.

The admin sees the first five in the preview, the full paged list in the errors card, and a CSV download. The CSV reuses the `buildErrorCsv` shape from `src/lib/admin/upload/csv.ts`. A bad row never aborts the chunk.

### 7.6 Fixed limits

| Item | Limit |
| --- | --- |
| Samples per chunk | 20 default, 5 to 40 |
| Rows read per chunk | 200 default |
| Rows per file | 250,000 |
| File size | 500 MB |
| Image files in a zip | 5,000 |
| One source image | 15 MB, 20 M pixels |
| One stored image | 1024 px long edge, 5 MB max |
| Turns per sample | 2 to 20 default, `vlm_max_turns` |
| Question at prep time | 30 words default |
| Answer at prep time | 80 words default |
| Pairs per image at prep time | 10 default |
| Characters per turn | 4,000 |
| Khowar content per turn | 1 to 4,000 |
| Open VLM items before import pause | 100 |

## 8. Contributor UI

Route `/vlm`, sidebar label "VLM", Phosphor `Images` icon, `Image` is already used nowhere. The route joins the wide container list because the image needs room, but the Khowar fields keep a readable measure.

### 8.1 Layout

Top to bottom, one column at every width:

1. Sample header: source, sample number, "3 turns, 7 parts", draft restored note.
2. Image card
   - the image, object contain, `bg-surface-2`, hairline border
   - height cap `min(52vh, 560px)` on mobile and desktop, so the English text stays reachable
   - zoom controls: Fit, 100%, 1.5x, 2x
   - the chosen zoom is stored in `localStorage` under `labeler.vlm-image-zoom` and restored on the next sample and after a reload
   - clicking the image opens the lightbox at the current zoom. The lightbox is full viewport, has a close button, closes on Escape and backdrop click, returns focus to the image button, and supports panning by drag and arrow keys when zoomed
3. English turns and Khowar fields, one card per turn, English above the field, the same chrome as `TranslationPairCard`
   - role badge: User or Assistant
   - the English content is split into token parts and text parts
   - a token part renders as a fixed chip with the token text, a lock icon and the accessible label "Fixed token, not editable". Tokens match `<[A-Za-z0-9_|:/-]+>`, which covers `<image>`, `<|endoftext|>` and `</s>`. The chip is not a form control.
   - a text part whose English content already passes the Khowar script rule (the caption prompt) renders as a locked block with the note "Already Khowar", has no field, and is copied unchanged on submit
   - each other text part gets its own `KhowarField`, auto label "Khowar, turn 2, part 1"
   - the Khowar field for a turn with one text part behaves exactly like the instruction field
4. Warnings block, the same "Check before you submit" panel as Instructions.
5. Sticky action bar: Save draft, Submit and next, Skip, Flag image unclear or unsuitable, and the progress line.

### 8.2 Save draft

Requirement: IndexedDB, like OCR drafts.

`src/lib/vlm/drafts.ts`, modelled on `src/lib/ocr/draft-store.ts`:

- same database `neuraflix-labeler`, new object store `vlm-drafts`, bumped DB version
- key `vlm-draft:<user id>`
- record: item id, image path, English hash, turns with role and parts, current part index, updated at, schema version
- autosave 800 ms after the last keystroke, plus an explicit Save draft button that writes immediately and shows "Saved in this browser at 14:32"
- restore on claim, only when the stored English hash matches the claimed item, so a stale draft can never land on another sample
- clear on submit, skip, flag or item mismatch
- quota, blocked storage and locked database messages reuse the plain language from `draftStoreMessage`

The draft never contains the image bytes, only the path. The image is already in Storage, and the signed URL is re-signed when the sample loads.

### 8.3 Actions

- Save draft: local only, no server call.
- Submit and next: client validation, then server validation, then the claim queue returns the next sample. Ctrl + Enter, same as the other modules.
- Skip: calls `skip_vlm_item`, clears the draft, applies the returned workspace. The SQL excludes skipped items, so the next sample is guaranteed different. A regression test asserts `claim_next_vlm` reads `vlm_skips`. The client also asserts the returned item id differs from the skipped id and, if it does not, shows the empty state with Start over rather than pretending it advanced.
- Flag image unclear or unsuitable: opens the existing `ReportDialog` with four fixed reasons plus a note, calls `report_vlm_issue`, releases the claim, loads the next sample.
- Start over appears only when `skipped_vlm_count() > 0`, same as 0013.

### 8.4 Progress

Per sample: `parts filled of parts total`, a thin progress bar, and a small dot per turn that turns solid when every part in that turn has text. The page header also shows the contributor's submitted and approved VLM counts, personal only.

### 8.5 Validation

Client and server use the same pure function in `src/lib/vlm/validate.ts`:

- each Khowar text part is required
- `khowarTextError` from `src/lib/khowar.ts` applies per part
- `khowarLengthWarning` applies per part, with the warning panel and "Submit anyway"
- the recomposed turn must keep the exact English token sequence and order
- the Khowar turn must not equal the English turn
- the field is RTL, Nastaliq, spellcheck off, with the full Khowar letters palette from `KhowarField`

### 8.6 Mobile

At 360 px the image, English text and fields stack, the action bar sticks to the bottom, the lightbox is full screen, and every control meets the existing 44 px coarse pointer minimum. The 2x zoom scrolls horizontally inside the image card instead of overflowing the page.

## 9. Review and admin

### 9.1 Review

- `REVIEW_KINDS` gains `vlm`. Labels: "VLM (image + text)".
- `review_next` gains a `vlm` branch that returns the submitted translation, its English, and the item image path in a new `out_image_path` column. `review_counts` adds the VLM submitted count.
- `review_vlm_translation` mirrors `review_conversation`: approve, edit and approve, reject with note. It re-validates the token sequence and Khowar rules. Reviewer edits update `turns` and set `reviewer_edited`. A reject needs a note of at least 5 characters, same as 0011.
- `allow_self_review` is read exactly as today. When false, a reviewer never sees their own submitted VLM row.
- The review card shows the image with the same viewer component, the English and Khowar turns, the auto checks, and the existing reject dialog. Images are signed for one hour and can be refreshed with the existing image refresh action extended to VLM.
- Review log rows use `kind = 'vlm'`.

### 9.2 Admin

- `/admin` gets a VLM card: counts by status, images stored, bytes used, quota, open items, chunks today, and a link to Upload.
- `/admin/upload` gets a third kind: "VLM (image + text)". The existing instruction and conversation tabs keep their current code path. The VLM tab is a separate component mounted only when selected, so no VLM code runs on a text import.
- The VLM tab shows the storage meter, the batch list with per chunk progress, the resume state, the error list, and Delete items for one sample or a whole batch.
- Delete follows 0014: a safe path deletes only items with no translations, claims or review records. Anything with labeler work is protected and needs the extra confirmation text `DELETE` or the exact file name. The preview returns `safe_image_paths` and `image_paths`, so the action removes exactly the objects its delete will remove first, then calls the RPC. If Storage fails, the rows stay and the admin can retry. The audit row goes to `vlm_deletions`.
- Deleting a batch leaves no image objects under `<uploader uuid>/<batch uuid>/`. The action lists every path from the database, removes in groups of 100, and reports any object it could not remove.

## 10. Export

### 10.1 Qwen VL JSONL

`vlm/train.jsonl`, `vlm/val.jsonl`:

```json
{"id":"vlm:00000000-0000-4000-8000-000000000001","messages":[{"role":"user","content":[{"type":"image","image":"images/00000000-0000-4000-8000-000000000002.webp"},{"type":"text","text":"دا انځور څه ښیي؟"}]},{"role":"assistant","content":[{"type":"text","text":"دا سور بایسکل دی."}]}]}
```

Rules:

- One line per approved translation.
- Roles are `user` and `assistant`. English `human` and `gpt` are already mapped on import.
- Text is Khowar after export normalization.
- The `<image>` token is removed from text and represented by the image content entry. Any other token is kept in Khowar text as typed, after the same export normalization.
- Multi-turn: the image entry goes in the first user message only. Later user messages contain text entries only.
- The assistant content is a list with one text entry, which the Qwen processor accepts. No chat template is applied.
- The image path is relative to the JSONL file: `images/<item uuid>.<webp|jpg>`.
- One image file per item, shared by every approved translation of that item.
- All translations of one item share the item split, same rule as instructions.
- Provenance is carried, never invented: `manifest.json` records `source_name`, `source_row_ids`, `image_url`, `image_source_sha256`, `license` and `attribution` per item, taken from `vlm_items`. The JSONL line itself keeps the Qwen `messages` shape only, because a training file must not carry unknown keys, and `id` is `vlm:<item uuid>`.
- The image is read from the local synced copy at `data/vlm/<item uuid>/image.<ext>`, which is where sync verified the bytes. An item whose local image is missing is skipped and reported by id and reason `missing_local_image`; it is not an error that stops the export. A purged item still exports because purge only runs after the local copy is verified.

`vlm/images/` holds the copied, verified local image. `vlm/manifest.json` holds schema version, created at, prompt settings, counts, the attribution block, and one row per image: item id, translation count, file, ext, bytes, width, height, sha256, split, source metadata.

### 10.2 LLaVA compatibility

`vlm/llava/train.json` and `vlm/llava/val.json`, plain JSON arrays:

```json
[{"id":"vlm:...","image":"images/<item>.webp","conversations":[{"from":"human","value":"<image>\nڅه ښیي؟"},{"from":"gpt","value":"..."}]}]
```

Written by default because it is text only and costs no extra image bytes. `--no-llava` skips it.

### 10.3 Other output

- `manifest.json` adds `vlm: { train, val, items, approvedTranslations }`.
- `contributors.csv` gains a `vlm_samples` column at the end. This is additive, but it changes the header, so the existing export test that asserts the header is updated in the same phase.
- `DATASET_NOTES.md` gains a VLM section with one placeholder example line, the fixed caption prompt, the token rule, the split rule and a Qwen loader snippet using `qwen_vl_utils.process_vision_info` plus `processor.apply_chat_template`.
- Normalization is the existing `normalizeForExport`, unchanged.
- The top level export refuses to run when an approved VLM row is malformed, exactly like OCR. One bad row never silently disappears.

## 11. Sync and purge

### 11.1 Local layout

```text
data/vlm/<item uuid>/image.<webp|jpg>
data/vlm/<item uuid>/manifest.json
```

Manifest records version, item id, file, storage path, sha256, bytes, width, height, updated at.

### 11.2 `scripts/sync.ts`

- Extend the existing command, no new command: sync now downloads OCR lines and VLM images.
- Read approved VLM translations joined to their items where `image_purged_at is null`.
- Validate the storage path shape, verify bytes, type, dimensions and sha256, then write through `fs-safe.ts` with no overwrite.
- Mark `vlm_items.image_exported_at` and every approved translation `exported_at` only after the file is verified.
- Default dry run, `--commit` to write, `--item uuid` to work one sample at a time, `--kind ocr|vlm|all` to narrow.
- Sync never deletes a remote object.

### 11.3 `scripts/purge-ocr.ts`

- Extend the same file with a `--vlm` mode, plus `npm run purge:vlm` as a clear alias that calls it with `--vlm`.
- `npm run purge:ocr` keeps its current behaviour and does not touch VLM.
- Purge preconditions per item: item complete, at least one approved translation, every approved translation has `exported_at`, a valid local manifest, and a local file whose type, dimensions, bytes and sha256 match. `--commit` refuses the item and prints the failing check when any of these is false.
- Only then: remove `vlm-images/<path>` and set `image_purged_at`. Text rows, translations and review history stay.
- Local images are kept. Export reads `data/vlm/<item uuid>/image.<ext>`, never Storage, so a purged item still exports. Export skips an item only when that local file is missing, and reports it.
- The pause rule does not block purge. Purge is allowed while imports are paused, because it frees the space that caused the pause.

### 11.4 `scripts/lib/vlm-paths.ts` and `vlm-sync-core.ts`

Pure modules, mirroring `ocr-paths.ts` and `sync-core.ts`: path parsing, expected local file, expected export file, manifest parse and merge, local image checks, purge gate. No Supabase and no file system, so the tests run under `node:test`.

## 12. Phases

Each phase is one session. Each phase ends with `npm run build`, a HANDOFF.md update, a LABELER.md update where the module list or export format changed, and a browser check list.

### V1. Schema, storage rules and pure validation

Goal: the database, bucket and pure rules exist and are testable. No UI changes yet.

Files:

- `supabase/migrations/0015_vlm_core.sql` (new, the V1 core migration)
- `src/lib/vlm/types.ts`, `limits.ts`, `format.ts` (four row shapes, image identity and grouping, turn cap), `tokens.ts` (split and recompose), `validate.ts`, `paths.ts`, `hash.ts` (image identity and hash source)
- tests: `src/lib/vlm/format.test.ts` (parsing and grouping), `tokens.test.ts`, `validate.test.ts`, `paths.test.ts`, `hash.test.ts`, `sql-security.test.ts` (static guards on 0015)
- `package.json`: add `test:vlm`
- `HANDOFF.md`, `LABELER.md`

Migration: 0015 as described. The plan tells the admin to paste `0015_vlm_core.sql` into the Supabase SQL editor and run it twice to prove idempotency.

Acceptance:

- `npm run test:vlm` passes with fixtures for all four row shapes, grouping by image identity, the turn cap, token splitting and recomposition, bad rows, duplicate hashes, path rules.- `npm run test:core`, `npm run test:export`, `npm run test:ocr`, `npm run test:upload`, `npm run lint`, `npm run build` all pass.
- In the SQL editor after applying: `select * from public.vlm_items limit 1;` returns zero rows without error, `select * from storage.buckets where id = 'vlm-images';` returns the bucket, and `select public.vlm_storage_status();` returns 0 used and 250 MB quota.
- Applying 0015 twice produces no error and no duplicate policy.
- The static guard test proves every `vlm_*` function is security definer with a pinned search path, admin functions check `is_admin()`, direct table access is revoked, and the storage policies exist for own prefix and staff read.

Rollback:

```sql
drop function if exists public.vlm_admin_status();
drop function if exists public.vlm_storage_status();
-- drop every vlm_* function listed in 0015
drop table if exists public.vlm_deletions, public.vlm_skips, public.vlm_claims,
  public.vlm_batch_errors, public.vlm_batch_chunks, public.vlm_batches,
  public.vlm_translations, public.vlm_items cascade;
delete from storage.buckets where id = 'vlm-images';
```

Remove `src/lib/vlm/*` and the `test:vlm` script. No existing table or bucket was touched.

### V2. Dataset prep and admin VLM import

Goal: a local prep script turns PixMo rows into a prepared JSONL plus images, and the admin picks that file plus its folder or zip, sees a validated preview, loads 20 samples, sees the storage meter, resumes and lists batches.

Files:

- `scripts/prep-vlm-dataset.ts`, `scripts/lib/prep-vlm.ts` (pure: grouping, turn filters, naming, report), `scripts/lib/prep-vlm.test.ts`
- `package.json`: add `prep:vlm`
- `LICENSES.md` (new, root), written again inside each prepared output folder
- `src/app/(app)/admin/upload/vlm-upload-panel.tsx` (new third tab body)
- `src/app/(app)/admin/upload/vlm-actions.ts` (new server actions, or extend `actions.ts` with VLM-only exports; decision at implementation, keeping the existing exports untouched)
- `src/lib/vlm/import-server.ts`, `zip.ts`, `image-source.ts`, `image-client.ts`, `chunk-preview.ts`
- `src/app/(app)/admin/upload/actions.ts`: only the mounting switch and revalidation list, no change to the text import functions
- `src/app/(app)/admin/upload/status-cards.tsx`: VLM meter card, or a sibling card component
- tests: `zip.test.ts`, `image-source.test.ts`, `chunk-preview.test.ts`
- `HANDOFF.md`, `LABELER.md`

Test data:

- `data/prep/pixmo-50` is the development set: 50 source rows under the same filters as the real run, prepared once and kept out of git. It is small enough to import in three chunks and to check grouping by eye.
- `test-vlm.jsonl` is a hand written fixture next to the existing test files: one LLaVA row, one question and answer row, one caption row, one repeated image group, one duplicate, one URL row, and one bad row of each main kind. No images and no network.
- A tiny generated image set for browser checks: three solid colour WebP files at 1024 px, written by the prep script with `--sample-images`, so the manual test never needs the real dataset.

Migration: none beyond 0015 and 0016. 0016 is the commit fix. If another core fix is needed after 0016 is applied, add a numbered idempotent migration; do not edit an applied file silently.

Acceptance:

- `npm run prep:vlm -- --rows 50 --dev --out data/prep/pixmo-50` writes a JSONL, an `images/` folder, `prep-report.json` and `LICENSES.md`. Every image is WebP, at most 1024 px on the long edge, and the report counts match the rows.
- Each JSONL row has `image_source_sha256` for the original download and `image_sha256` for the final WebP. `npm run prep:vlm -- --verify --out data/prep/pixmo-50` decodes every image, matches every file hash and reports zero issues.
- A row with a dead image URL and a row with a sha256 mismatch are both dropped and counted, and the script exits 0 with the report, not with a stack trace.
- A 50 row prepared file with 50 folder images loads 20 samples, reports the rest, and later clicks finish the batch. The prepared file imports even when its `image_sha256` differs from `image_source_sha256`; a tampered prepared file fails with `image_sha256_mismatch`.
- The preview shows per-row valid, skipped and error rows with readable reasons. The error CSV downloads.
- One stored image is 1024 px or less on its long edge, WebP, and under 5 MB. Its DB row has the matching path, width, height, bytes and sha256.
- A prepared row with three pairs for one image becomes one sample with six turns and one image object. Its `source_row_ids` lists all three rows.
- Re-selecting the same file resumes at the saved chunk. Committing the same chunk again reports no duplicates.
- A zip with a stored entry and a deflated entry both resolve. A row with an `https` image is refused with `image_url_not_supported` and the message points at `npm run prep:vlm`.
- The storage meter moves after each chunk and shows used and quota. At 80 percent the next chunk is refused.
- `npm run build`, lint and all tests pass.

Rollback:

- Remove the prep script, its pure module and tests, the `prep:vlm` entry and `LICENSES.md`.
- Remove the VLM tab component and its action file, restore the upload client switch, remove the new `src/lib/vlm` browser modules, remove the meter card, remove the tests and the npm script entry if any.
- Database unchanged from V1. Delete imported test batches through the UI if V4 exists, otherwise with the `vlm_deletions` rolled back by dropping `vlm_*` tables from V1.
- Storage objects: removing the batch prefix by hand in the Supabase Storage dashboard, or the V4 delete action if already shipped.
- Prepared folders under `data/prep` are local artefacts and can be deleted.

### V3. Contributor VLM workspace

Status: implemented in the working tree, not applied by this repo. The route is `/vlm`. The migration is `0017_vlm_drafts.sql`, applied after `0016_vlm_commit_fix.sql`. `supabase/tests/vlm_v3_smoke.sql` is a rolled-back smoke test for the new and changed RPCs.

Goal: claim, see, translate, draft, submit, skip, flag, per-sample progress, mobile and zoom.

Migration: `0017_vlm_drafts.sql`.

- `vlm_items.kind text not null default 'qa' check (kind in ('qa', 'caption'))`. V1 does not distinguish question and answer samples from caption samples, so the column is added here. Existing rows become `qa`; a caption import sets `caption`.
- `vlm_translation_turns` (new): one row per translated turn, with `translation_id`, `turn_index`, `draft_text text null`, `final_text text not null`, `translation_source text not null check (translation_source in ('human', 'ai_draft_edited'))`, `edit_distance integer not null check (edit_distance >= 0)`, and `created_at`. Unique on `(translation_id, turn_index)`.
- `0017` backfills `vlm_translation_turns` from the existing `vlm_translations.turns`: `draft_text` null, `final_text` the stored turn content, `translation_source` `human`, `edit_distance` 0. `vlm_translations.turns` stays as the final text so V1 readers and the V4 review queue keep working.
- The edit distance is computed with the same normalization as the review auto-check, so whitespace changes do not inflate it. A nullable draft is recorded as 0 distance.
- `draft_text` is nullable on purpose: a translation typed directly, with no AI draft, has no draft row and is still valid.
- The V4 review migration moves to `0018_vlm_review.sql` because `0017` is now this migration.

Files:

- `src/app/(app)/vlm/page.tsx`, `loading.tsx`, `actions.ts`
- `src/app/(app)/vlm/vlm-workspace.tsx`, `vlm-turn-card.tsx`, `vlm-image-viewer.tsx`, `vlm-lightbox.tsx`
- `src/lib/vlm/drafts.ts`, `client.ts`, `workspace.ts`
- `src/components/app-shell/nav-items.ts`: add the VLM item
- `src/components/app-shell/app-shell.tsx`: add `/vlm` to the wide prefixes
- `src/lib/vlm/drafts.test.ts`, `client.test.ts`, `workspace.test.ts`, the kind cases in `format.test.ts`, and the 0017 guards in `sql-security.test.ts`
- `supabase/tests/vlm_v3_smoke.sql`
- `HANDOFF.md`, `LABELER.md`

Migration: `0017_vlm_drafts.sql` after 0016, as described above.

Acceptance:

- Claim a sample with two turns, see the image, see `<image>` as a locked chip, type Khowar, save a draft, reload and find the draft restored with the same parts.
- The zoom choice survives a reload and applies to the next sample.
- Click the image, use the lightbox, close with Escape, focus returns to the image button.
- Submit a valid sample and land on a different one. Submit an invalid one and see per-part errors and the warning panel.
- A present machine draft is visible with the check carefully note, can be edited, and an unchanged draft is rejected.
- A caption sample shows the `vlm_caption_prompt` Khowar turn read only; only the English caption is translated.
- Press Skip twice and confirm each press shows a different sample id, then skip everything and confirm the Start over empty state.
- Flag opens the dialog, stores a report, and loads the next sample. The flagged item stays open for other contributors.
- At 360 px the image, English text and fields stack, the action bar remains usable, and no horizontal page scroll appears.
- `npm run build`, lint and all tests pass.

Rollback:

- Remove the route, nav item, wide prefix entry and `src/lib/vlm/drafts.ts`.
- Database unchanged. Existing claims expire in 30 minutes; use SQL to delete test `vlm_claims` and `vlm_skips` rows if needed.
- No storage change.

### V4. Review, admin counts and deletion

Goal: the existing review queue handles VLM with image and edits; admin sees counts and can delete a sample or a whole batch with Storage cleanup.

Files:

- `supabase/migrations/0018_vlm_review.sql`
- `src/lib/review.ts`: add the kind, item type, parser, decision schema, auto checks
- `src/lib/review-server.ts`: VLM queue read and image signing
- `src/app/(app)/review/actions.ts`: VLM branch
- `src/app/(app)/review/review-cards.tsx`: `VlmReviewCard`
- `src/app/(app)/review/review-workspace.tsx`: draft and decision branch
- `src/app/(app)/admin/page.tsx`: VLM card plus loader
- `src/app/(app)/admin/upload/source-list.tsx` and `delete-source-dialog.tsx`: VLM batch rows and delete path, or VLM siblings if the current components are too coupled
- `src/app/(app)/admin/upload/vlm-actions.ts`: delete action with Storage removal
- tests: `src/lib/review.test.ts`, `src/lib/vlm/delete-security.test.ts` (static SQL guards like `delete-security.test.ts`), `src/lib/vlm/review.test.ts`
- `HANDOFF.md`, `LABELER.md`

Migration: `0018_vlm_review.sql`, after 0017.

Acceptance:

- With `allow_self_review` false, a reviewer never sees their own submitted VLM row. With it true, they do.
- Approve a sample unchanged, edit and approve one, reject one with a fixed reason and with Other under 5 characters (blocked), then with Other 5 or more (accepted).
- Review counts show the VLM submitted count and drop after each decision.
- The review card shows the image, both languages, and the auto checks. A refreshed image loads after a simulated expiry.
- Admin page shows VLM counts, bytes, quota and open items.
- Delete one safe sample: image object gone, row gone. Delete a protected sample without the confirmation: blocked. With the wrong text: blocked. With `DELETE`: row, translations and claims gone.
- Delete a whole batch: every image under the batch prefix is gone, the batch row is gone, and the same file can be imported again.
- `npm run build`, lint and all tests pass.

Rollback:

- Re-run `0007_review.sql` to restore `review_next` and `review_counts` without the VLM branch. It is idempotent.
- Drop `review_vlm_translation` and `vlm_review_image`.
- The `review_log` check can keep `vlm`; it is harmless when no VLM review row exists.
- Remove the VLM review card, parser branch, admin card and delete UI. VLM tables from V1 stay.
- Storage objects already deleted by an admin delete are not recoverable. That is expected for a destructive admin action.

### V5. Export, sync and purge

Goal: approved VLM rows export in the Qwen content-list format with images, sync verifies them locally, purge removes the remote object only after a local copy is verified.

Hard rule: only a translation whose `final_text` was human submitted and approved is exported. An AI draft that was never edited, or a draft that is still only a draft, is never exported. The export joins `vlm_translation_turns` and requires every turn to have `translation_source = 'human'` or `translation_source = 'ai_draft_edited'` with a non-empty `final_text` and an approved parent translation. It never substitutes `draft_text` for `final_text`.

Files:

- `scripts/lib/export-core.ts`: VLM types, builder, `vlmJsonl`, `vlmLlavaJson`, notes and counts
- `scripts/lib/export-core.test.ts`: VLM tests next to the existing export tests
- `scripts/lib/vlm-paths.ts`, `vlm-sync-core.ts`, `vlm-sync-core.test.ts`
- `scripts/lib/export-data.ts`: approved VLM read
- `scripts/export.ts`: read the local synced image, write `vlm/`, `vlm/images/`, `vlm/llava/`, manifest counts and provenance, contributors column, `--no-llava`
- `scripts/sync.ts`: VLM download and verification, `--kind`, `--item`
- `scripts/purge-ocr.ts`: `--vlm` mode; `package.json`: `purge:vlm` alias
- `HANDOFF.md`, `LABELER.md`

Migration: none.

Acceptance:

- `npm run sync` dry run reports the approved VLM images. `sync --commit --kind vlm` writes `data/vlm/<item>/image.webp` and `manifest.json`, and marks the item exported.
- `npm run export -- --dry-run` reports VLM counts. `npm run export` writes `vlm/train.jsonl`, optional `val.jsonl`, `vlm/images/`, `vlm/llava/*.json`, and the updated `manifest.json`, `contributors.csv` and `DATASET_NOTES.md`.
- Every JSONL line parses, every image path exists, no line contains the literal `<image>` in text, every multi-turn line has the image only in the first user message, and every item's translations are in one split.
- A translation with an unedited AI draft is absent from the export, and an approved translation whose turn meta is missing is also absent and reported. No export line ever contains `draft_text`.
- `npm run purge:vlm` is a dry run and lists ready items. `purge:vlm -- --commit --item <uuid>` deletes the object, sets `image_purged_at`, keeps text and translations, and a second run reports already purged.
- Purge refuses an item whose local file is missing, has the wrong size, or has the wrong sha256, with one clear message per check.
- Re-running export after a purge still writes the item, reading the local copy, and the item is listed in the manifest as purged with `remote: "purged"`.
- Deleting the local file of one item and exporting again skips that item, names its id and `missing_local_image`, and still writes every other item.
- `npm run test:export` includes the new tests and the old 28 still pass. `npm run test:core` still passes.

Rollback:

- Remove the VLM branches from `export.ts`, `sync.ts`, `purge-ocr.ts`, `export-data.ts` and `export-core.ts`; remove `vlm-paths.ts` and `vlm-sync-core.ts`; remove the npm alias.
- Exports already written are immutable snapshots and stay. The `purged_at` column already set on the DB stays; re-importing a purged image is not needed because the local copy still exists.
- No schema change.

### V6. Docs, dashboard credit, hardening

Goal: close the loop.

Files:

- Dashboard counts for the contributor, personal only
- Guidelines copy: one short paragraph about translating what the image shows, keeping names, and not adding details that are not visible
- `src/lib/vlm/` final tests, `src/lib/vlm/orphans.ts` and an admin read only orphan count if it is small
- `HANDOFF.md`, `LABELER.md`, `docs/VLM_PLAN.md` status line updated

Migration: none, unless the orphan count needs one small read function, in which case `0019_vlm_orphans.sql` with the same idempotency rules.

Acceptance:

- Dashboard shows VLM submitted and approved counts and an honest empty state.
- A keyboard only pass: claim, tab through image controls, open and close the lightbox, open the Khowar palette, submit.
- Reduced motion turns off the lightbox transition and the progress pulse.
- 360 px and both themes checked.
- `npm run test:core`, `test:ocr`, `test:export`, `test:upload`, `test:vlm`, `npm run lint` and `npm run build` pass.

Rollback: docs, dashboard and guidelines only. Remove the added dashboard card and copy.

## 13. Test plan

New pure tests, run under `npm run test:vlm`:

- `format.test.ts`: the four row shapes, role mapping, alternation, turn limits, caption prompt setting, `images` array handling, URL rows refused, `source_row_ids` carried, and grouping: one image and many turns, grouping by source sha256 and by image reference, file order kept, turn cap, overflow rows reported, repeated pair dropped, mixed images in one chunk.
- `tokens.test.ts`: `<image>` at start, middle and end, multiple tokens, no token, recomposition keeps separators exactly, a changed token sequence is rejected.
- `validate.test.ts`: Khowar per part, Latin threshold, identical to English, token tampering, length warnings, already-Khowar parts locked.
- `paths.test.ts`: storage path shape, uploader and batch matching, extension, local file, export file, rejection of traversal and wrong owner.
- `hash.test.ts`: image identity from sha256 and from a reference, stable across batch ids, turns order changes the hash, matches the SQL string shape.
- `zip.test.ts`: stored and deflated entries, central directory, bad checksum, entry cap, no `DecompressionStream` fallback message.
- `image-source.test.ts`: exact path, base name, id fallback, ambiguity.
- `chunk-preview.test.ts`: 20 sample cap, valid, skipped and error counts, per-row reasons.
- `prep-vlm.test.ts`: grouping by `image_url`, word filters, pair cap, image naming, report counts, dead link and sha mismatch handling with fixtures, and separate `image_source_sha256` and `image_sha256` in written rows.
- `import-client.test.ts`: a prepared row whose processed hash differs from the source hash imports, and a tampered processed file fails with `image_sha256_mismatch`.
- `review.test.ts` additions: VLM schema, parser, auto checks, reject note.
- `export-core.test.ts` additions: content list shape, image first, first user turn only, multi-turn, LLaVA shape, split grouping, normalization, manifest counts and provenance, contributors header, missing local image skip.
- `vlm-sync-core.test.ts`: manifest merge, local checks, purge gate after verified local copy, idempotency.
- `sql-security.test.ts` (V1) and `delete-security.test.ts` (V4): security definer settings, admin checks, safe filter, protected path, grants, audit table.

Static SQL guards in the style of `sql-security.test.ts` and `skip-queue.test.ts`:

- every new function is security definer with `set search_path = public`
- every new function checks `auth.uid()` and `is_admin()` where admin only
- `claim_next_vlm` reads `vlm_skips` and excludes skipped ids
- `submit_vlm_translation` re-checks the claim and the token sequence
- `vlm_commit_chunk` checks the anchor, the caller prefix, the storage quota and the pause state
- revoked direct table access and authenticated only grants
- storage policies exist for own prefix, staff read and claim read

Existing suites stay green. The measured baseline is recorded above.

## 14. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Free tier storage fills | 20 samples per chunk, 1024 px WebP, 250 MB VLM quota, 80 percent block, storage meter on the admin page, purge after sync and after a verified local copy |
| Full dataset copied into Supabase by habit | The UI has no "load all". The RPC caps one chunk at 20 samples and 5 MB of image bytes. Resume reads the file again from the admin's disk |
| PixMo images repeat across rows | The prep script groups by `image_url`, stores one image per sample, and caps pairs per image. The app groups again by image identity inside a chunk |
| A dead link or a sha256 mismatch in the source | The prep script drops the whole group, counts it and prints the ids, never a fabricated row |
| Orphan Storage objects after a failed chunk | Stable paths plus upsert, whole prefix delete per batch, V6 orphan count |
| Token tampering | Chips are not editable, the client recomposes, and SQL compares the token sequence again |
| Skip bug repeats | Skips are excluded in SQL, the client asserts a different id, and a static test guards the SQL |
| Existing modules break | New tables and functions, no changes to OCR, instruction or conversation tables. Only `review_log` check, `review_next` and `review_counts` change, in one separate migration, with 0007 as the rollback |
| Large migration hard to paste | Split into 0015 core, 0016 commit fix, 0017 drafts and 0018 review. All idempotent. Apply 0015 and 0016 first, test V1 and V2, then V3 and V4 |
| Zip parser bug | Pure reader with unit tests, no dependency, stored entry fallback, clear error path |
| License or attribution lost on the way to training | Source name, license and attribution are columns, copied to the manifest and `LICENSES.md`, and repeated in the export notes. Nothing is inferred |
| Duplicate translations per image | `target_count` defaults to 1. All translations of an item share the split and the image file |
| Export changes break existing consumers | Additive sections. `contributors.csv` header changes in one phase with its test updated. No existing file content changes |

## 15. Decisions

All five were answered at approval. No open questions block V1.

1. Purge: remove the remote object and set `image_purged_at`, keep the text, translations and review history. Purge runs only after the local copy is verified, export reads the local copy, and an item is skipped at export only when the local file is missing.
2. Storage budget: separate `vlm_quota_mb`, default 250 MB, next to the OCR 400 MB and the database 500 MB meters.
3. Caption prompt: an `app_settings` Khowar string, `vlm_caption_prompt`, not a hardcoded English constant. Low priority, wired when caption imports are tested.
4. Image sources: folder or zip only. URLs are rejected in the app and resolved offline by `scripts/prep-vlm-dataset.ts`. No server side fetch proxy exists, so there is no SSRF surface.
5. Qwen image placement: the first user message only.

Open item for later, not blocking V1: the exact Hugging Face access path for PixMo in the prep script (datasets server rows endpoint or a local parquet export). V2 starts by testing both against 50 rows and keeps whichever works without a token.
