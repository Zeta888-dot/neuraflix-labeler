# Handoff

Status: L0 to L7a are implemented. L8a (admin instruction import), L8a-ux (labeling, translation layout and photo straightening), L8b (conversation import) and the review reject and reopen work are in the working tree, uncommitted. `0009_hardening.sql`, `0010_import_text.sql`, `0011_review_reopen.sql` and `0012_import_conversations.sql` are written but are not applied by this repo. `0013_skip_items.sql` is written and needs to be applied before Skip works as described below. `0014_import_delete.sql` is written and needs 0013 applied first. V1, V2 and V3 of the VLM data module are in the working tree: `0015_vlm_core.sql`, `0016_vlm_commit_fix.sql` and `0017_vlm_drafts.sql` are written and not applied by this repo, the pure rules live in `src/lib/vlm`, `data/prep/pixmo-50` is a local prepared dataset, the admin VLM tab is in `/admin/upload`, and the contributor workspace is `/vlm`. The V2 import bug found in the browser is fixed in 0016: PostgreSQL has no `ends_with(text, text)`, so every chunk failed after its images had uploaded. V2 rows carry both the original source hash and the final prepared WebP hash. V3 adds per-turn drafts, image zoom, and contributor skip and flag behavior. See "V1 VLM core", "V2 VLM prep and admin import", "V2 import fixes" and "V3 VLM contributor workspace" below and `docs/VLM_PLAN.md`.

## How to run

1. `npm install`
2. Copy `.env.example` to `.env.local` and fill in the three names. `SUPABASE_SERVICE_ROLE_KEY` is read only by `scripts/` and is never imported by `src/` or logged.
3. `npm run dev`, then open http://localhost:3000
4. `npm run test:core`, `npm run test:ocr`, `npm run test:export`, `npm run lint` and `npm run build`.

Environment variable names only: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`. The OCR quota has no environment variable. Its only source is `app_settings.ocr_quota_mb`. Warn at 60 percent after upload, block above 80 percent.

## Supabase setup

1. Project settings, API: copy the project URL, anon key and service role key into `.env.local`. Never commit or print them.
2. Authentication: keep the email magic link and add `/auth/callback` for the local and deployed origins.
3. Migration: `0007_review.sql` is confirmed applied. Apply `0008_admin_settings.sql` if it is not applied yet. Then paste `supabase/migrations/0009_hardening.sql` into the Supabase SQL editor and Run. It is safe to run again. Nothing in this repo applies it.
4. Apply `supabase/migrations/0010_import_text.sql` for the admin text import if it is not applied yet. It is safe to run again and is not applied by this repo.
5. Apply `supabase/migrations/0011_review_reopen.sql` for the reject reasons and the admin reopen RPC, then `supabase/migrations/0012_import_conversations.sql` for the conversation import. Run 0012 after 0010. Both are safe to run again and neither is applied by this repo.
6. Apply `supabase/migrations/0013_skip_items.sql` for Skip memory, then `supabase/migrations/0014_import_delete.sql` for admin deletion of imported items. Run them in that order, after 0012. Both are safe to run again and neither is applied by this repo.
7. Apply `supabase/migrations/0016_vlm_commit_fix.sql` after `0015_vlm_core.sql`, then apply `supabase/migrations/0017_vlm_drafts.sql` for the V3 contributor workspace. Both are safe to run again. Neither is applied by this repo. Run `supabase/tests/vlm_v3_smoke.sql` in the SQL editor after 0017; it rolls back.
8. `0009` adds the submission rate limits, the plain text trigger, `health_ping()` and its grants. Until it is applied, `/api/health` returns 503 and the new limits are not enforced.
9. The first admin already exists. Later role changes use Admin, Users, or SQL:

```sql
update public.profiles p set role = 'reviewer'
  from auth.users u where u.id = p.id and u.email = 'person@example.com';
```

## L7a hardening

- Rate limits are rolling one-hour windows: 60 instruction submissions, 30 conversation submissions and 30 plain text submissions per contributor. The functions and trigger live in `0009_hardening.sql`.
- `submit_instruction_translation` and `submit_conversation_translation` raise `RATE_LIMIT`; the actions map it to "You are submitting very quickly. Please wait a little and try again." Plain text uses a `BEFORE INSERT` trigger, so the 0005 policy is unchanged.
- `/api/health` calls `health_ping()` with the anon key and returns `{ok:true}` or 503 `{ok:false}`. No table is read and no detail is exposed. It is public in `src/proxy.ts`.
- The keep-alive workflow is `.github/workflows/keep-alive.yml`. It runs every 3 days and by hand. Set the repository variable `HEALTH_URL` under Settings, Secrets and variables, Actions, Variables, to `https://<host>/api/health`. A non-200 response fails the job.
- `supabase/cleanup/launch-reset.sql` is not a migration. Run `npm run purge:ocr` first, because deleting OCR rows removes the only map to the Storage objects. Review the counts with the default ROLLBACK, fill in the explicit test id blocks only for confirmed test rows, then change the last statement to COMMIT. Never run it against real contributor data.
- Tests: `test:core` 81, `test:ocr` 22, `test:export` 28. Lint and build pass. Browser checks for focus, 360px layout and reduced motion are still manual.

## L8a instruction import

- `0010_import_text.sql` adds `import_batches`, `import_sources`, `import_source_chunks` and `import_source_errors`, plus the admin RPCs. RLS and grants keep the tables closed to direct app writes.
- The admin Upload screen reads JSONL or CSV locally, hashes the file, and sends one chunk at a time. Only the prepared chunk rows cross the wire. The original file is never stored.
- A chunk is one transaction. Duplicate `english_hash` rows are skipped, invalid rows are logged in `import_source_errors`, and neither rolls back the valid rows. Committing the same chunk again is idempotent, and resume checks the hash of the last committed byte slice.
- Create fix: `admin_import_create_source` returns the new id as `source_id`, while `admin_import_sources` returns it as `id`. `parseImportSource` now accepts both. Before the fix the source row was created as Active at offset 0, but the client read the create response as a parse failure and showed "The import request failed. Try again.", so the first chunk could never load.
- Failed RPCs log the RPC name, message, code and hint. Details are left out because PostgreSQL can put row values there. Parse failures log `UPLOAD_PARSE`, and the admin message carries a short safe code.
- Regression coverage: `src/lib/admin/upload/parse.test.ts` checks create (`source_id`), list (`id`) and chunk counter payloads.

Manual check: on a fresh source, select `test-instructions.jsonl` and load the chunk. Expect 7 loaded, 1 duplicate skipped and 2 invalid, and the instructions count to go from 0 to 7. Reselect the same file and confirm no duplicates. Reload after a committed chunk and confirm resume starts at the saved position.

## L8a imported rows not shown (check again fix)

- `loadTextChunkAction` now revalidates `/admin/upload`, `/admin`, `/dashboard`, `/instructions` and `/conversations` after a committed chunk. Before this, only the upload route was revalidated, so a client-side navigation could keep a cached empty list.
- The Instructions and Conversations empty states now have a "Check again" button that calls the existing loader. This covers a stale cache or a row that was committed after the page rendered.
- Root cause is not proven without database access: the import insert already writes `status = 'open'` with provenance, and `claim_next` has no provenance filter. The new regression test `imported rows land as claimable open items` guards the insert and the claim pick from drifting.
- If an item still does not appear, run this in the SQL editor and compare with the `import_sources` counters:

```sql
select status, count(*) from public.instruction_items group by status;
select loaded_rows, skipped_rows, invalid_rows, next_offset, file_size
  from public.import_sources order by created_at desc limit 5;
```

Manual check: import a small instruction file, then open Instructions from the sidebar. Expect the new open items and the dashboard count to move without a hard reload. Press "Check again" on an empty state and confirm it reloads.

## L8b conversation import

- `0012_import_conversations.sql` replaces `admin_import_create_source` and `admin_import_text_chunk` so both the `instruction` and `conversation` kinds are accepted. It adds `import_conversation_hash` and `import_parse_conversation`. Instruction imports behave exactly as in 0010.
- The parser mirrors `scripts/import-conversations.ts`: `turns` with `messages` as an alias, 2 to 20 turns, an optional single system turn only at the start, then user and assistant alternating, starting with user and ending with assistant, each content trimmed to 4000 characters, source at most 120 characters.
- Rows are inserted into `conversation_items` as `open` with `import_source_id` and `source_row_index`. Duplicates stay defined by the unique `english_hash` index. The conversation queue pauses at its own `upload_pause_open_conversations` threshold.
- The admin Upload screen has an Instructions / Conversations switch. The switch is fixed once a file is selected, the source list shows the kind, and the conversation error labels are included. Selecting the same conversation file again resumes or reports it as complete.
- `test-conversations.jsonl` has 2 valid rows, 1 `messages` alias row, 1 duplicate and 9 invalid rows. Conversation validation and the SQL guarantees are covered in `validate.test.ts` and `sql-security.test.ts`.

Manual check: on Admin, Upload data, choose Conversations, select `test-conversations.jsonl` and load the chunk. Expect 3 loaded, 1 duplicate skipped and 9 invalid. Open Conversations and confirm the 3 open items. Reselect the same file and confirm nothing loads twice. Then check the same file as an instruction import is rejected or skipped row by row, not silently mixed.

## Admin delete for imported data (0014)

- `0014_import_delete.sql` adds `import_deletions` (audit), `admin_import_delete_preview`, `admin_import_source_items`, `admin_delete_import_source` and `admin_delete_import_item`. Every RPC is security definer, pins `search_path`, checks `auth.uid()` and `is_admin()`, is closed to public and anon and is granted to authenticated only.
- Safe by default: only `open` items with no translations, no claims and no review records are deleted. Items with any labeler work are counted as protected and stay. The preview returns total, open, translated, claimed, reviewed, exported, safe and protected counts before anything is removed.
- To include work, the admin ticks the extra box and types `DELETE` or the exact file name. The database rejects a mismatch with `DELETE_CONFIRM_REQUIRED`. The item list marks each row safe or protected with its translation, claim, review and exported counts; protected rows can only be deleted through the same confirmation.
- Deletion removes claims, review records and skips for the affected item ids explicitly. Translations go through the existing item foreign key cascade. The source record is removed only when no items remain, so the same file can be uploaded again; otherwise `loaded_rows` is reset to the remaining count. No OCR page, line or Storage object is touched.
- UI: the Recent uploads list has `Delete items` on instruction and conversation sources. It opens a dialog with the counts, the extra confirm box, the per-item list and a summary after each delete. After any delete the upload status and the source list refresh.
- Regression test: `src/lib/admin/upload/delete-security.test.ts` guards the security definer settings, admin checks, safe filter, protected path, child cleanup, source removal rule, audit table and grants.

Manual check: apply 0013 then 0014. On Admin, Upload data, open `Delete items` on a small test source. Confirm the counts match the rows. Delete one safe item and watch the list refresh. Try to delete a protected row without the extra box and confirm it is disabled. Then tick the box, type a wrong value and confirm the delete stays blocked, type DELETE and confirm the row and its translations, claims and review records are gone. Delete the rest and confirm the source disappears so the same file can be imported again. Confirm OCR pages and images are unchanged.

## Skip fix (0013)

- Root cause: `skipInstruction` and `skipConversation` called `release_claim`, then `claim_next` picked the same oldest open row again. The client state updated, but with the same item id, so the screen looked unchanged.
- `0013_skip_items.sql` adds `public.skips` (kind, item_id, contributor_id), closed to direct writes. `skip_item(kind, item_id)` records the skip and releases the caller's claim. `clear_skips(kind)` is Start over. `skipped_item_count(kind)` feeds the empty state.
- `claim_next` is re-created from 0003 with the caller's skips excluded in both renewal paths, both pick paths and both claim-cleanup deletes. Conversations get the same fix.
- The Skip action now calls `skip_item` and revalidates the page route. Both workspaces pass the skipped count back on an empty claim. If it is above zero, the empty state says every available item was skipped and offers Start over. Otherwise the existing empty state and Check again remain.
- Regression test: `src/lib/skip-queue.test.ts` guards the skips table, per-caller scoping in `claim_next`, Start over scope and the grants.
- `0013` is not applied by this repo. Apply it before testing Skip.

Manual check: on Instructions press Skip twice and confirm each press shows a different instruction. Skip every open item and confirm the Start over empty state appears, then press Start over and confirm items return. Repeat on Conversations.

## Instructions layout matches Conversations

- New shared `src/components/translation/translation-pair.tsx`: one `section` card with the badge row and copy button, the read-only English text in a `bg-surface-2` block, then the Khowar field below. Same styling, spacing, field sizing and mobile stack as Conversations.
- `conversation-turn.tsx` now renders the shared pair card. The Instructions screen renders one pair card per part (Instruction, optional Input, Response) through `InstructionParts` in `english-panel.tsx`.
- The Instructions form now starts with the same count row as Conversations ("3 parts in this instruction") and the same draft restored note on the right. Source stays as a caption under the cards. Submit, Skip, Report, Ctrl + Enter, validation, warnings and drafts are unchanged.
- The old English card and separate Khowar card are gone. Nothing else in the data flow changed.

Manual check: open Instructions and compare it with Conversations. Confirm each part is its own card with English above its Khowar field, the same card padding and field size, and the same action bar at desktop and 360px. Submit one item and confirm the next item loads.

## Navigation feedback and skeletons

- `NavigationProgress` is a thin top bar that appears 120 ms after a same-origin link click and clears on the pathname change, with a 15 s safety reset. It respects reduced motion and adds no dependency.
- Each sidebar link renders `NavPending` through `useLinkStatus`, a fixed-size dot that fades in while that link's navigation is pending.
- `src/components/ui/skeleton.tsx` holds plain Tailwind skeletons (`animate-pulse` plus `motion-reduce:animate-none`). Every requested route has a `loading.tsx`: Dashboard, Instructions, Conversations, Plain text, OCR pages, Review, Admin, Admin Upload, Guidelines and Account.
- Dashboard and Account now render `PageHeader` immediately and stream the session-dependent body through Suspense with a matching fallback. Instructions, Conversations, Plain text, OCR, Review, Admin and Admin Upload already had page-level Suspense and keep it.
- `getSessionUser`, `getProfile`, `requireSessionUser` and `requireAppUser` are wrapped in React `cache`, so the layout and the page share one auth and one profile read per request instead of repeating both.
- `src/lib/supabase/session.ts` now reads the access token expiry from the auth cookie locally. Proxy makes no Supabase call when the token is valid for more than 60 seconds. Missing, unreadable or near-expiry tokens still go through `getClaims()` so refresh keeps working.
- Verification change to note: Proxy no longer verifies the JWT signature on every request. The server layout still calls `getClaims()`, which verifies it, and RLS is the real data boundary. Proxy protection stays optimistic.

Remaining slow spots that were not fixed:

- The app layout still blocks the first document render on `requireAppUser`, because the sidebar needs the role. `instant = false` remains on `src/app/(app)/layout.tsx`. Client navigations between pages do not rerun it, and they now get the skeleton and progress bar.
- Supabase projects on the legacy HS256 signing key make `getClaims()` fall back to `getUser()`, a network call per request. Switching the project to asymmetric JWT signing keys would remove it. Not changed here.
- Vercel and Supabase may run in different regions. Setting the deployment region close to the database is the main remaining latency lever.
- The dashboard and admin pages issue many small count queries in parallel. They could become one aggregate RPC, but that needs a migration and was out of scope for this part.
- `app_settings` is read only on Admin and is left uncached so quota changes apply immediately. Per-user data is never cached across users.

Manual check: click through every sidebar item and watch the top bar and the dot on the clicked link. On a throttled connection confirm the skeleton matches each page and the title and sidebar are already visible. Check reduced motion turns the pulse off. Confirm a valid session still refreshes after it expires.

## Review reject and reopen

- `0011_review_reopen.sql` adds the `reopen` decision to `review_log`, a reject note check of at least 5 characters, and `admin_reopen_ocr_page(uuid, text)`. The RPC requires an approved or rejected page, sets its lines back to `submitted`, restores `label = coalesce(original_label, label)`, clears `original_label` and `reviewer_edited`, clears the page reviewer fields, and writes a `reopen` review log row. It is admin only and `security definer`.
- The reject dialog now uses fixed reasons: Not Khowar, Unreadable, Rights or copyright, and Other. Other needs at least 5 characters. The dialog shows the line count before the second click that rejects.
- Admin has a "Reopen an OCR review" card listing the ten most recent approved or rejected pages, with a Reopen button per page.

Manual check: reject a page and confirm the reason is stored in the review note and the page leaves the queue. With a second admin account, reopen that page from Admin and confirm its lines return to submitted, the labeler labels come back, and a reopen entry appears in the review log. Reopen a page with an edited label and confirm the original label wins.

## L8a-ux label step

- The Label step no longer shows the page map. The label card spans the full content width, and the Lines list and Page details sit below it in a two-column row on desktop. Check lines still shows the page preview with its line boxes.
- Focus mode collapses the sidebar from the Label step. It uses the existing `nf-sidebar-collapsed` localStorage preference, so the choice survives reloads and matches the sidebar collapse button. The control is offered at desktop widths, where the sidebar exists.
- The line image fills the card width at 1x. 2x stays horizontally scrollable, and Contrast is unchanged. The image area is taller than before on large screens.
- The one-line Khowar field is larger: 56px high, 18px type and wider padding. Enter still saves and advances, Alt + Left and Alt + Right still move, and Escape still returns focus to the field.
- On mobile the label card, Lines list and Page details stack in one column. The Lines list keeps its own scroll area.

Manual check: open the Label step and confirm the page map is gone, the label card uses the full width, and the Lines list and Page details are reachable below. Turn Focus mode on, reload, and confirm the sidebar stays collapsed. Check 1x, 2x and Contrast on a long and a short line, the larger Khowar field, and all four shortcuts. Repeat at 360px with the sidebar drawer closed.

## L8a-ux translation layouts

- Instructions: the read-only English card now sits on top and the Khowar card runs the full width below at every breakpoint. Before this change they were side by side from `lg`.
- Conversations: each turn already places the English turn above its full-width Khowar field, so the layout was already the requested stack.
- Draft autosave and restore, validation and warnings, Ctrl + Enter, Skip, Report and the review flow are unchanged.

Manual check: open Instructions and confirm English is above Khowar with Khowar spanning the full form width at desktop and 360px. In Conversations, confirm every turn reads English first and its Khowar field below. Type a few fields, reload, and confirm the draft comes back; submit one item and confirm the next item loads.

## L8a-ux photo straightening

- The OCR flow now has five steps: Upload, Straighten, Check lines, Label and Submit. After an image is decoded, the Straighten step opens instead of starting line detection. Apply or Skip runs detection on the chosen working copy.
- The original file is decoded once with EXIF orientation and stays in this browser. Nothing from this step is uploaded.
- Four pointer and keyboard corner handles start from lightweight page-edge detection and fall back to a small image inset when no page is found confidently. The rotate slider covers -8 to 8 degrees and starts at the detected text tilt.
- Apply runs the pure-TS four-point homography in `src/lib/ocr/straighten.ts` through a canvas warp, caps the working copy at 3000 px on the long edge, and shows Before and After. Use this page commits the result, Back to corners keeps editing, and Skip runs detection on the untouched page.
- Applied corners and rotation are saved in the local OCR draft and replayed on the original file when the draft resumes, so saved line boxes stay aligned. A recovered preview also replays the setting.
- `src/lib/ocr/straighten.test.ts` covers homography round trips, output sizing, quad validation, page-corner detection and deskew angle detection. It runs in `test:ocr` and `test:core`.

Manual check: upload a tilted phone photo and confirm the Straighten step appears. Drag each corner by touch and with the arrow keys, check auto deskew and the slider, then Apply and compare Before with After. Use this page and confirm the line boxes follow the straightened image. Try Skip on a flat scan, Replace during the step, and reload a saved draft to confirm straightening replays.

## L6 commands

- `npm run export` writes a new snapshot and `DATASET_NOTES.md`. Options: `--out path`, `--data path`, `--dry-run`, `--no-latest`.
- `npm run sync` is a dry run. `npm run sync -- --commit` downloads missing approved OCR images. Sync never deletes remote objects. Options: `--data path`, `--page uuid`.
- `npm run purge:ocr` is a dry run. Purge is the only command that deletes remote objects. Its `--commit` mode is destructive. Options: `--data path`, `--page uuid`.
- Defaults are `exports/<UTC timestamp>/` and `data/ocr`. A custom `--out` that already exists is refused.
- `exports/latest` is a junction on Windows and a directory link elsewhere. A real directory named latest is never removed; the export succeeds with a warning.

## Output structure

```text
exports/<timestamp>/
  manifest.json
  DATASET_NOTES.md
  contributors.csv
  cpt/ train.jsonl, val.jsonl
  sft/ train.jsonl, val.jsonl
  sft_multiturn/ train.jsonl, val.jsonl
  parallel/ train.jsonl, val.jsonl
  ocr/ train.jsonl, val.jsonl, train.txt, val.txt, charset.json, manifest.json
  ocr/images/<page_uuid>_<NN>.<webp|jpg>
data/ocr/<page_uuid>/line_<NN>.<webp|jpg>
data/ocr/<page_uuid>/manifest.json
```

A split file is created only when that split has rows. `manifest.json` is written last. No manifest stores labels or names. `contributors.csv` has pseudonymous ids only.

## Export schemas

- `cpt`: `{"id","source","text"}`, where source is `instruction`, `input`, `response` or `text`.
- `sft`: `{"id":"instruction:<translation_uuid>","messages":[{"role":"user","content":"...\n\n<input when present>"},{"role":"assistant","content":"..."}]}`.
- `sft_multiturn`: `{"id":"conversation:<translation_uuid>","messages":[{"role":"system|user|assistant","content":"..."}]}` in original turn order.
- `parallel`: `{"id","type":"instruction|input|response|turn","en","khw"}`. Conversation turn ids include the one based turn position.
- `ocr/train.jsonl` and `val.jsonl`: `{"id":"<page_uuid>_<NN>","messages":[{"role":"<|User|>","content":"<image>\nFree OCR. ","images":["images/<page_uuid>_<NN>.<ext>"]},{"role":"<|Assistant|>","content":"<label>"}]}`.
- `ocr/train.txt` and `val.txt`: `images/<page_uuid>_<NN>.<ext><TAB><label>`.
- `ocr/charset.json`: frequency sorted `{"char","code","count"}` entries.
- `ocr/manifest.json`: `schemaVersion`, `createdAt`, prompt, counts and rows with `id`, `pageId`, `lineId`, `line`, `image`, `split`, `bytes`, `width`, `height`, `sha256`.
- Top `manifest.json`: schema, `createdAt`, normalization rules, split method, `ocrPrompt`, `valRatio`, real counts and warnings.
- `DATASET_NOTES.md`: purpose, one example line for each split, counts, normalization and split rules, privacy, licence and a load snippet. It is not written in a dry run.
- The full page image is never read or exported.

## Selection, sync and purge

- Text export includes rows whose final status is exactly `approved`. OCR export requires both the line and its page to be `approved`.
- Normalization: NFC, U+064A and U+0649 to U+06CC, U+0643 to U+06A9, controls and invisible marks removed, ZWNJ kept, whitespace collapsed. Paragraph breaks stay in plain text.
- Splits use SHA-1 of the source item id, val when the value is below 0.05. Records from one source item stay together. If either side would be empty, all rows stay in train.
- Sync validates each storage path as `<contributor_uuid>/<page_uuid>/<line>.<webp|jpg>`, checks header, type, bytes and dimensions, then writes through a temporary file. An existing file is never replaced.
- Purge needs an approved line and page, `exported_at`, a valid manifest entry, and a local file whose type, dimensions, bytes and sha256 match. Only then does it delete the Storage object and set `purged_at`. Local files are kept.
- A malformed approved row stops the export. Sync and purge are idempotent. Use `--page uuid` to work one page at a time.
- `--include-unreviewed` and `--push-hf` remain waived. Offsite backup is a manual copy of `data/` for now.

## Manual checks still open

L8a: select `test-instructions.jsonl` on a fresh source, load the chunk, confirm 7 loaded / 1 skipped / 2 invalid, open Instructions and confirm 0 to 7, then reselect and confirm no duplicates. Check the dashboard count and the "Check again" button on an empty Instructions or Conversations page.

L8a-ux: on the Label step, confirm no page map, a full-width label card, and the Lines and Page details panels below it. Toggle Focus mode, reload and confirm the sidebar stays collapsed. Check 1x, 2x, Contrast, the larger Khowar field, Enter, Alt + Left/Right and Escape at desktop and 360px. On Instructions and Conversations, confirm English sits above a full-width Khowar field at every width.

L8a-ux straighten: upload a tilted phone photo, confirm the Straighten step opens, drag all four corners by touch and arrow keys, check the detected deskew and slider, Apply and compare Before with After, then Use this page and confirm the line boxes follow the straightened image. Try Skip, Replace and a draft reload.

L8b: on Admin, Upload data, choose Conversations and select `test-conversations.jsonl`. Expect 3 loaded, 1 duplicate skipped and 9 invalid. Open Conversations and confirm the 3 open items, then reselect the file and confirm no duplicates pass.

Review reject and reopen: reject an OCR page with each preset reason, and with Other below 5 characters. Reopen one approved and one rejected page from Admin and confirm the lines and original labels come back with a reopen log entry.

L6: run `npm run sync` (dry run), then `sync --commit` for one approved page, `export --dry-run`, `export`, `purge:ocr` and `purge:ocr --commit` for the same page. Check `exports/<timestamp>/` and `data/ocr/<page_uuid>/manifest.json`. If credentials or approved test records are unavailable, mark these blocked instead of using real user data.

L7a browser checks: keyboard focus rings, dialog focus return, skip link, the review single-key shortcuts outside form controls, 44px touch targets on a coarse pointer, 360px width, reduced motion, and both themes for muted text contrast.

## V1 VLM core

Scope: the database, the private bucket and the pure rules for the VLM (image plus text) module. There is no UI in this phase, so no route or sidebar changes are expected.

Files:

- `supabase/migrations/0015_vlm_core.sql` (new): `vlm_batches`, `vlm_batch_chunks`, `vlm_batch_errors`, `vlm_items`, `vlm_translations`, `vlm_claims`, `vlm_skips`, `vlm_deletions`, the `vlm-images` bucket and its seven object policies (including the V2 admin delete policy), the VLM settings, and the admin, storage and contributor RPCs. Item rows carry `source_name`, `source_row_ids`, `source_item_id`, `image_url`, `image_source_sha256`, `license` and `attribution`.
- `src/lib/vlm/types.ts`, `limits.ts`, `hash.ts`, `tokens.ts`, `paths.ts`, `format.ts`, `validate.ts` and their tests. Grouping a repeated image with many question and answer rows into one sample lives in `format.ts`.
- `src/lib/khowar.ts`: two script ratio constants exported so the VLM locked part rule uses the same numbers. Behaviour unchanged.
- `package.json`: `test:vlm` added, and the VLM tests are also part of `test:core`.

Apply 0015 by hand: open the Supabase SQL editor, paste the whole file and Run. It is idempotent, so run it twice to prove it. It is not applied by this repo, and nothing under `src/` uses it yet.

After applying, check in the SQL editor:

- `select * from public.vlm_items limit 1;` returns zero rows without error.
- `select id, public from storage.buckets where id = 'vlm-images';` returns the bucket with `public = false`.
- `select * from public.vlm_storage_status();` returns 0 used and 250 MB quota.
- `select public.vlm_admin_status();` returns the jsonb payload when the SQL editor session has a role, or raises `ADMIN_AUTH_REQUIRED` otherwise. That error is the correct answer outside the app.
- Re-running 0015 produces no error and no duplicate policy.

Browser check for V1: run `npm run dev`, sign in, and confirm the existing pages are unchanged. There is no `/vlm` route yet.

Current tests for the whole tree after V3 are listed in the V3 section below. The V1 baseline was `npm run test:vlm` 115 passing and `npm run test:core` 284.

Rollback: run

```sql
drop table if exists public.vlm_deletions, public.vlm_skips, public.vlm_claims,
  public.vlm_translations, public.vlm_items, public.vlm_batch_errors,
  public.vlm_batch_chunks, public.vlm_batches cascade;
drop function if exists public.claim_next_vlm();
drop function if exists public.release_vlm_claim(uuid);
drop function if exists public.skip_vlm_item(uuid);
drop function if exists public.clear_vlm_skips();
drop function if exists public.skipped_vlm_count();
drop function if exists public.submit_vlm_translation(uuid, jsonb);
drop function if exists public.report_vlm_issue(uuid, text);
drop function if exists public.vlm_create_batch(text, bigint, text, text, integer, integer);
drop function if exists public.vlm_verify_resume(uuid, integer, bigint, bigint, text);
drop function if exists public.vlm_commit_chunk(uuid, integer, bigint, bigint, text, jsonb, jsonb, boolean);
drop function if exists public.vlm_set_batch_status(uuid, text);
drop function if exists public.vlm_batch_status(uuid);
drop function if exists public.vlm_batches(integer);
drop function if exists public.vlm_batch_errors(uuid, integer, integer);
drop function if exists public.vlm_delete_preview(uuid);
drop function if exists public.vlm_batch_items(uuid, integer, integer);
drop function if exists public.vlm_delete_batch(uuid, boolean, text);
drop function if exists public.vlm_item_delete_preview(uuid);
drop function if exists public.vlm_delete_item(uuid, boolean, text);
drop function if exists public.vlm_deletion_log(integer);
drop function if exists public.vlm_admin_status();
drop function if exists public.vlm_storage_status();
drop function if exists public.vlm_can_read_image(text);
drop function if exists public.vlm_khowar_error(text);
drop function if exists public.vlm_token_sequence(text);
drop function if exists public.vlm_english_hash(text, jsonb);
drop function if exists public.vlm_normalize(text);
delete from public.app_settings where key like 'vlm\_%' or key = 'upload_pause_vlm_percent';
drop policy if exists "vlm-images: read own prefix" on storage.objects;
drop policy if exists "vlm-images: staff read" on storage.objects;
drop policy if exists "vlm-images: claim read" on storage.objects;
drop policy if exists "vlm-images: insert own prefix" on storage.objects;
drop policy if exists "vlm-images: update own prefix" on storage.objects;
drop policy if exists "vlm-images: delete own prefix" on storage.objects;
drop policy if exists "vlm-images: admin delete" on storage.objects;
delete from storage.buckets where id = 'vlm-images';
```

Then remove `src/lib/vlm`, the `test:vlm` script entry and the VLM test names in `test:core`, and revert the two constant exports in `src/lib/khowar.ts`.

Known gap by design: `vlm_delete_batch`, `vlm_delete_item` and `vlm_batch_items` read `review_log` with `kind = 'vlm'`. That kind is only allowed after `0018_vlm_review.sql`, which is V4. Until then those reads simply find nothing, which is correct because no VLM review can exist yet. Do not add the kind to 0015.

## V3 VLM contributor workspace

Scope: claim one image sample, see the image and every English turn, type Khowar per turn, save a browser draft, submit, skip, flag, and keep per-turn progress. V3 adds the contributor route and sidebar entry. There is no review, approval, export, sync or purge UI in this phase.

Migration: `supabase/migrations/0017_vlm_drafts.sql`, after 0016. It is idempotent and not applied by this repo. It:

- Adds `vlm_items.kind` as `qa` or `caption`, backfills every existing row as `qa`, and adds a kind and status index.
- Adds the closed `vlm_translation_turns` table with `translation_id`, `turn_index`, nullable `draft_text`, `final_text`, `translation_source` (`human` or `ai_draft_edited`), `edit_distance` and `created_at`. It has RLS, no policy and no direct grant. It backfills old `vlm_translations.turns` as human turns with distance 0.
- Adds `vlm_edit_distance(text, text)`, a core-only exact Levenshtein over normalized text. It is not granted to app users.
- Adds `vlm_work_status()` so the workspace can show the hourly count, the open queue count and the readable pause reason. It pauses on the database pause, the VLM storage pause and the 60 submissions per hour limit. The open queue threshold is reported but does not pause contributors; it pauses imports, because pausing the queue that must drain would deadlock.
- Replaces `claim_next_vlm()` with `out_kind` and a `pg_advisory_xact_lock(hashtext('vlm_claim_next')::bigint)` around the pick, so two accounts cannot claim the same sample. Grants are re-applied because the return type changed.
- Adds `renew_vlm_claim(uuid)` for an expired or image-failure retry. It refuses another live claim, an already submitted sample and a skipped sample.
- Replaces `submit_vlm_translation(uuid, jsonb)`. It still validates the turn count, roles, tokens, script and rate limit. It now rejects an unchanged draft with `DRAFT_UNCHANGED`, stores one `vlm_translation_turns` row per turn, records `ai_draft_edited` and the distance when a draft differs, and keeps the caption prompt fixed so it cannot be rewritten.
- Replaces `report_vlm_issue(uuid, text)` so a flag writes the report, adds a `vlm_skips` row for that contributor and releases the claim. The item stays open for other contributors and readable by staff. It is not retired globally.
- Replaces `vlm_commit_chunk` so the import stores `kind = 'caption'` only when the sample says so, and defaults to `qa`. The suffix check uses `right(...)`, not `ends_with`.

Files:

- `src/app/(app)/vlm/page.tsx`, `loading.tsx`, `actions.ts`.
- `src/app/(app)/vlm/vlm-workspace.tsx`, `vlm-turn-card.tsx`, `vlm-image-viewer.tsx`, `vlm-lightbox.tsx`.
- `src/lib/vlm/client.ts`: claim, workspace and result shapes, the claim row parser and the readable RPC error mapping.
- `src/lib/vlm/drafts.ts`: user and item scoped IndexedDB drafts, draft record parser, clear and the remembered lightbox zoom.
- `src/lib/vlm/workspace.ts`: exact edit distance, source derivation, unchanged rejection, submission builder, per-turn completeness, skip advancement and machine draft seeding.
- `src/lib/vlm/types.ts`, `validate.ts`, `format.ts`, `limits.ts`, `admin.ts`, `import-client.ts` and `vlm-actions.ts`: `kind` is carried through parsed rows, samples, the import payload and the admin commit payload. A mixed kind for one image is reported as `mixed_kind`.
- Tests: `workspace.test.ts`, `drafts.test.ts`, `client.test.ts`, the kind cases in `format.test.ts`, and the 0017 static SQL guards in `sql-security.test.ts`.
- `src/components/app-shell/nav-items.ts` and `app-shell.tsx`: the `/vlm` sidebar entry and the wide content width.
- `supabase/tests/vlm_v3_smoke.sql`: a rollback smoke for work status, claim, renew, unchanged draft, edited draft, fixed caption prompt, second contributor conflict, flag skip, clear skips, kind aware commit, the database and storage pauses, and the check that the open import queue does not pause contributors.

Layout and behavior:

- Image first, English turn text second, Khowar field under each turn. The image opens a full-screen lightbox. Zoom is 1 to 3, remembers the last value in this browser and applies when the lightbox next opens.
- Tokens such as `<image>` are chips and not editable. A caption prompt that is already Khowar is shown read only. The client recomposes the fixed parts, and the SQL compares the token sequence and fixed Khowar text again.
- Save draft writes to IndexedDB under the user id and item id. Reload restores the same parts. Empty and invalid records are ignored. A read or write failure is shown with a retry button.
- Submit stays disabled until every editable turn has text. Validation errors focus the first field. Length warnings show a panel and require a second Submit anyway action.
- Skip calls `skip_vlm_item`, then claims again. The client checks that the next item id is different. If the database ever returns the same id, the action releases it and tries once more, then shows an error instead of staying on the same card. This is the instruction-screen skip bug guard.
- Flag opens a note dialog, stores a report, skips the item for that contributor and loads a different sample. The image stays open and readable by staff.
- Paused states show the reason and a Check again button. Empty shows the honest empty state and the Start over button when this contributor skipped samples. Claim, image, draft, submit, skip, flag and policy failures all show readable text and offer retry.
- The page is usable at 360 px. The image scales, the turn cards stack, the fields and action buttons are full width, and the wide app shell is used on larger screens.

Apply and check:

1. Paste `0016_vlm_commit_fix.sql`, then `0017_vlm_drafts.sql`, into the Supabase SQL editor. Run `supabase/tests/vlm_v3_smoke.sql` after 0017. It ends with ROLLBACK and must print `VLM V3 smoke passed`.
2. Start `npm run dev` and sign in with two contributor accounts.
3. Account A opens `/vlm`. Confirm the image, the English turns, the locked `<image>` chip and the Khowar field under each turn. Click the image, zoom, close with Escape and confirm focus returns to the image button.
4. Type a partial draft, press Save draft, reload and confirm the same text returns. Clear the text, reload and confirm no empty draft is offered.
5. Submit before every turn is filled. Confirm the button is disabled and no request is sent. Fill one turn and confirm progress and the per-turn complete marker move.
6. In Account A, claim a sample. In Account B, open `/vlm` and confirm it gets a different sample. Account B must not show Account A's draft because drafts are user scoped in this browser.
7. Press Skip twice and note the sample id. Each press must show a different id. Continue until the queue is empty, confirm the Start over state, then press Start over.
8. Press Flag on one sample, add a note and submit. Confirm the next sample loads. In the SQL editor, check `report_issues` has the row and `vlm_skips` has the contributor skip.
9. Submit a complete sample. Confirm the next sample loads, the hourly count moves and the item becomes `complete` when its target count is reached.
10. Apply a low `upload_pause_vlm_percent` or set `upload_pause_open_vlm` low and reload `/vlm`. Confirm the paused reason is readable and Check again works. Restore the settings.
11. At 360 px, repeat the image, text, field, Save, Submit, Skip and Flag checks. Confirm no horizontal page scroll.

Supabase checks:

```sql
select column_name, data_type, is_nullable
  from information_schema.columns
 where table_schema = 'public' and table_name = 'vlm_items'
   and column_name = 'kind';

select kind, status, count(*) from public.vlm_items group by kind, status;

select translation_source, count(*), sum(edit_distance)
  from public.vlm_translation_turns group by translation_source;

select * from public.vlm_work_status();

select item_id, contributor_id, expires_at from public.vlm_claims order by expires_at desc limit 10;
select item_id, contributor_id from public.vlm_skips order by created_at desc limit 10;
select kind, item_id, contributor_id, note, created_at
  from public.report_issues where kind = 'vlm' order by created_at desc limit 10;
```

`vlm_work_status()` needs an app session for a real `auth.uid()`. In the SQL editor it raises an authentication error, which is expected.

Current tests after V3: `npm run test:vlm` (150 passing), `npm run test:core` (319), `npm run test:export` (28), `npm run test:ocr` (30), `npm run test:upload` (66), `npx tsc --noEmit` clean, `npm run lint` clean and `npm run build` clean. V3 has no real AI draft generation. `machineDrafts` stays null in normal use, but the UI, source rule and SQL support a present draft as editable with a visible note.

Rollback up to V3: apply the V1 rollback block above, then run `drop table if exists public.vlm_translation_turns; drop function if exists public.vlm_work_status(); drop function if exists public.renew_vlm_claim(uuid); drop function if exists public.vlm_edit_distance(text, text);`. Re-run 0015 and 0016 if the earlier V1 rollback is not wanted. Then remove the `/vlm` files, the sidebar entry, the `/vlm` wide prefix, the new V3 test files and the VLM test names from `package.json`.

Known limits: `0016` and `0017` are not applied in the test Supabase project. The SQL smoke and the two-account browser path must be run by hand. The exact Levenshtein is intentionally simple and has not been load-tested on full 4000 character drafts. V3 has no OCR, instruction or conversation table changes. V4 review and approval UI is not built.

## V2 VLM prep and admin import

Scope: prepare a local image plus turn dataset and import it from `/admin/upload` in resumable chunks. Images never pass through a server action or a URL proxy. This phase adds no route and no schema beyond the admin Storage delete policy in 0015.

Files:

- `docs/VLM_PLAN.md`: V3 is `0017_vlm_drafts.sql`, V4 is `0018_vlm_review.sql`, and the V5 rule is that only human submitted and approved final text may enter the export. The V2 commit fix is `0016_vlm_commit_fix.sql`.
- `scripts/prep-vlm-dataset.ts` and `scripts/lib/prep-vlm.ts` with tests: download PixMo rows with `--limit` style row scanning, group by image, verify the source sha256, drop dead links and mismatches, filter question and answer length, resize to a 1024 px long side as WebP, write LLaVA JSONL, images and `prep-report.json`. Each row keeps `image_source_sha256` for the original download and `image_sha256` for the final WebP. The final pass, also available as `--verify`, re-reads every output image, recomputes its hash and decodes it with sharp. The run is resumable from a local cache, defaults to eight workers, uses https only, timeouts, retries with backoff, download and stored size caps, MIME checks and safe Ctrl+C.
- `data/prep/pixmo-50`: 50 prepared rows, 50 WebP images, `prep-report.json` and a copied `LICENSES.md`. The report records 800 scanned rows, 589 image groups, 50 kept and 539 not kept. Of those, 127 groups were rejected (36 dead links, 13 sha mismatches, 22 unsafe URLs, 1 not an image, 55 without a usable pair) and the rest were beyond the 50 sample target. It also records 295 turns dropped by the length filter, 168 turns written, the 15 MB source and 5 MB stored image caps, and 3,493,564 bytes written. The report has `bytesDownloaded: 0` because the final run resumed from the local source cache, and `verification` reports 50 rows, 50 images, 3,493,564 bytes and no issues. Each row has a source hash and a different final WebP hash.
- `LICENSES.md` at the root: PixMo attribution, ODC-BY-1.0 for images, the Claude generated answer terms, and removal notes.
- `src/lib/vlm/zip.ts`: dependency free central directory reader for stored and deflated entries, with zip slip, encryption, ZIP64 rejection, CRC and size caps.
- `src/lib/vlm/image-source.ts`: folder and zip path matching, exact path after removing the selected root, base name, stem and row id fallback, with ambiguity errors.
- `src/lib/vlm/chunk-preview.ts`: byte line reader, group safe chunking, row offset lookup, exact row range reads, and the resume content hash.
- `src/lib/vlm/image-size.ts`, `image-client.ts` and `import-client.ts`: browser decode and orientation, 1024 px resize, WebP at 80 percent with JPEG fallback, 5 MB stored cap, sha256, Storage upload with retries, and the server payload builder. `import-client.test.ts` covers the prepared hash check.
- `src/lib/vlm/admin.ts`, `import-server.ts` and `admin.test.ts`: parsers for status, batches, errors, items, delete previews and delete results, plus the admin reads.
- `src/app/(app)/admin/upload/vlm-actions.ts`: admin checked server actions for status, batch list, errors, items, create or resume, resume verification, chunk commit, status changes and safe deletes.
- `src/app/(app)/admin/upload/upload-tabs.tsx`, `vlm-upload-panel.tsx` and `page.tsx`: the VLM tab, file and image selection, preview, progress, storage meter, batch list, row errors, sample list and delete dialogs. The existing text workspace is wrapped, not rewritten.
- `package.json`: `sharp` as an explicit devDependency for the Node WebP encoder, `prep:vlm`, and the new test files in `test:vlm` and `test:core`.
- `supabase/migrations/0015_vlm_core.sql`: adds the admin Storage delete policy, so one admin can remove a batch uploaded by another admin. The review migration comment now points to `0018`.
- `supabase/migrations/0016_vlm_commit_fix.sql`: redefines `vlm_commit_chunk` with a portable suffix check. The original used `ends_with(text, text)`, which PostgreSQL does not provide, so every chunk raised after its images were uploaded and the batch stayed at row 0. Apply this file after 0015. It is idempotent and changes no table, policy or bucket.

Prep commands:

```bash
npm run prep:vlm -- --rows 800 --samples 50 --out data/prep/pixmo-50 --dev
npm run prep:vlm -- --verify --out data/prep/pixmo-50
```

That is the exact command that produced `data/prep/pixmo-50`. `--rows` is the number of source rows to scan, and `--limit` is accepted as an alias for it. `--samples` is the number of grouped samples to keep. `--dev` reduces the defaults and fixes the sample seed. `--verify` re-reads an existing output folder, recomputes every file hash, decodes every image with sharp and downloads nothing. A larger run uses a larger scan and keep target:

```bash
npm run prep:vlm -- --rows 20000 --samples 500 --out data/prep/pixmo-500
```

The dataset server needs no token for this dataset. Rerunning the same output resumes from its local cache. A fully cached rerun reports zero downloaded bytes by design.

Prepared hash rule: `image_source_sha256` is the original downloaded image verified by the prep script. `image_sha256` is the final WebP written to the images folder. The browser importer checks the file it actually reads against `image_sha256` only. Comparing that file to `image_source_sha256` can never work after resizing and is the bug this V2 fix removes. A tampered prepared file still fails with `image_sha256_mismatch`.

Local import check, after 0015 and 0016 are applied:

0. Paste `supabase/migrations/0016_vlm_commit_fix.sql` in the SQL editor and run it. Existing batches at row 0 can then retry the same chunk without re-uploading by hand.
1. Run `npm run dev` and sign in as an admin.
2. Open `/admin/upload` and choose the `VLM images` tab.
3. Select `data/prep/pixmo-50/prepared.jsonl`.
4. Select the `data/prep/pixmo-50/images` folder, or zip that folder and select the zip.
5. Set 20 samples per chunk, then start or resume the batch.
6. Check the preview, then load the next chunk. Images resize in the browser and go directly to the private `vlm-images` bucket.
7. Confirm the batch list shows samples, duplicates and errors separately. A batch whose rows all failed must show `failed`, not `completed`. A failed image upload must show a readable error and a `Retry chunk` button, and must leave the batch at the same row.
8. Reload and select the same file to resume. The resume anchor must match or the import must refuse the file.
9. Use `Show samples` to delete one sample safely. Use `Delete batch` to see the safe preview, then confirm the protected work path with `DELETE` if needed.
10. Open a batch from `Recent VLM batches`. The page scrolls to the batch card and shows its row errors and loaded samples. A batch with 0 samples has an enabled `Delete empty batch` button and needs no typed confirmation.

Server action body limit stays at 2 MB. A chunk is at most 20 samples. The image bytes and the source images are never in that body.

Supabase checks after an import:

```sql
select public.vlm_admin_status();
select public.vlm_batches(20);
select public.vlm_batch_errors('<batch uuid>', 0, 20);
select public.vlm_batch_items('<batch uuid>', 20, 0);
select public.vlm_storage_status();
select name, (metadata->>'size')::bigint as bytes
from storage.objects where bucket_id = 'vlm-images' order by created_at desc limit 10;
```

The SQL editor may raise `ADMIN_AUTH_REQUIRED` for the admin calls. That is expected outside an app session. Use the page for the signed in check.

Rollback: V2 has no new migration. Remove the V2 files listed above, remove the `vlm-images: admin delete` policy from 0015 and rerun it, remove the `prep:vlm` script, the new test names and the `sharp` devDependency, then delete `data/prep/pixmo-50` if the generated dataset is not wanted. If 0015 was never applied, no database rollback is needed. Keep the V1 rollback block above for a full VLM removal.

Known limits: `0015` is applied in the test Supabase project. `0016_vlm_commit_fix.sql` is written and not applied. The browser import was reproduced in the admin tab: all 20 images uploaded, then `vlm_commit_chunk` raised `function ends_with(text, text) does not exist` and the batch stayed at row 0. The new alert showed that message and a `Retry chunk` button. The earlier `image_sha256_mismatch` errors are gone and the prepared hashes match. A batch that has never loaded a sample is marked failed only when the commit succeeds with no loaded samples and at least one error or duplicate. The V3 `0017_vlm_drafts.sql` and V4 `0018_vlm_review.sql` work is still planned only.

## V2 import fixes

Three browser bugs were fixed after the first end to end test.

1. `Load next chunk` committed nothing. Root cause: `vlm_commit_chunk` used `ends_with(v_path, '.' || v_ext)`. PostgreSQL has `starts_with(text, text)` but no `ends_with(text, text)`, so the function raised after the browser had already uploaded every image. The batch stayed at row 0 because the raise rolled back the chunk insert. Fix: `0016_vlm_commit_fix.sql` redefines the function with `right(v_path, char_length(v_ext) + 1) <> '.' || v_ext`, and `0015` now carries the same line for fresh installs. The migration is idempotent and touches only the function.
2. Silent failures. The panel now surfaces the status check, image preparation, Storage upload and commit errors in one alert, scrolls the alert into view, and renders `Retry chunk` for a failed chunk. If every sample failed before the commit, the chunk is not sent and the batch does not advance. If only some images failed, the saved chunk is reported as an error and the failed rows stay in the row error list. `vlmUploadFailureSummary` and `vlmChunkUploadFailed` are pure helpers in `import-client.ts` with tests in `import-client.test.ts`.
3. Empty or failed batch delete. The delete dialog enables `Delete empty batch` when the batch has 0 samples, even when it has row errors and chunk records. It removes the batch without the typed `DELETE` confirmation and says why in the dialog.
4. `Open` on a recent batch did nothing visible. It now loads and shows the batch row errors, automatically opens the loaded sample list when the batch has samples, and scrolls the active batch card into view. `diag.jsonl` with 0 samples and 1 row error was used to check the empty delete path.

Tests after the fixes: `npm run test:vlm` (115 passing), `npx tsc --noEmit` clean, `npm run lint` clean, `npm run build` clean. Browser checks used the real dev server, the real Supabase project and the prepared `pixmo-50` zip.

## Next phases

L7b covers deployment and the live account path: hosting the Next.js app, the production domain `label.neuraflix.si`, Google login in Supabase Auth, SMTP for magic links, callback and redirect URLs for the deployed origin, and the neuraflix.si integration (links between the marketing site and the labeler). It does not change the phase L7a code.

L8c is the OCR pool schema and admin OCR upload: a new migration for pool pages and lines, an admin OCR upload flow with line removal and publish, a pool meter, and `origin = 'contributor'` filters on My pages and the counts. Plan only.

L8d is pool claim, labeling, review and export credit: claim, extend, release and expire RPCs, the pool card and workspace, unreadable lines accepted through review, contributor credit for the labeler in the export, and the admin storage path kept for sync and purge. Plan only.

L8e is counters, error report, hardening and docs: a pipeline status RPC and card, paged row errors with a complete CSV, an optional local storage audit script, test script updates and the final handoff. Plan only.

All three are described in `ADMIN_UPLOAD_PLAN.md`. Do not start L8c until L8b and the 0011 and 0012 migrations are applied and checked.

## UI tuning

- Shared page container: reading and form routes cap at 60rem, OCR, review and admin at 88rem, all centred in the space right of the sidebar.
- The account block opens a menu above it with the theme toggle (showing the current Light or Dark), Account and Sign out; the standalone top bar toggle is gone.
- Global cursor rule in `src/app/globals.css`: pointer for interactive controls, not-allowed for disabled controls, text cursor kept for text fields.

## Replace on OCR and theme menu close

- Replace did nothing after an upload because the review card rendered a second hidden file input bound to the same `fileInputRef`. When that step unmounted, React detached the ref and set it to null, so the still mounted input at the top of the page was never pointed at and `ref.current.click()` had nothing to call. The review card input is gone; the one input at the top stays mounted at every step.
- `openPicker` now clears `input.value` before `click()`, so choosing the same file again still fires `change`. `handleInputChange` already cleared it after a choice.
- `processFile` now stops any in-flight draft save, deletes the stored draft for the outgoing page, then runs the existing `resetPageState`. Before this, the old IndexedDB draft was only replaced when the new page autosaved, which needs line detection to finish, so a reload during Straighten offered the old page. `resetPageState` also bumps the save token so a pending autosave cannot write the old page back. Line detection runs again from the newly decoded copy, and the old bitmap is closed through the existing retire path.
- The theme item in the account menu now takes an `onSelect` callback and the menu passes `closeMenu(true)`, so picking a theme applies it, closes the menu and returns focus to the account button. Outside click and Escape were already wired and are unchanged.

Manual check: upload a page, press Replace on Straighten and on Check lines, and confirm the picker opens and the new page replaces the old one with fresh lines. Pick the same file twice. Replace, reload during Straighten and confirm no old draft is offered. Open the account menu, pick a theme and confirm the menu closes with focus back on the account button, then check outside click and Escape.
