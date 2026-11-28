# Dataset licenses and attribution

This repository prepares and translates a slice of an open vision-language dataset. The source terms and our contribution are recorded here and copied into every prepared dataset folder.

## Ai2 PixMo-AskModelAnything

- Dataset: Ai2 PixMo-AskModelAnything, Allen Institute for AI.
- Source: `allenai/pixmo-ask-model-anything` on Hugging Face.
- License: ODC-BY-1.0. Attribution: Ai2 PixMo-AskModelAnything, Allen Institute for AI.
- Dataset card intent: the card states a research and educational intent. That statement is context, not a license, and this repository does not treat it as permission.
- Answers: the dataset contains Claude-generated answers under Anthropic's terms. Those terms are separate from the ODC-BY-1.0 license on the collection.
- Derived output: prepared rows keep `source_name`, `source_row_ids`, `image_url`, `image_sha256`, `license` and `attribution`. The VLM export repeats them in `vlm/manifest.json` and `DATASET_NOTES.md`.
- Khowar translations: the translations are our contribution and are credited to the labeler who submitted them in `contributors.csv`.

## Images

Images are downloaded by `scripts/prep-vlm-dataset.ts` from the URLs in the source dataset, checked against the dataset sha256 when one is present, resized to WebP, and stored only for labeling and export. The app never fetches a URL at import time.

## Removal

If a rights holder asks for an image or row to be removed, delete the batch from `/admin/upload` after it is imported, or remove the prepared folder if it has not been imported. The VLM delete path removes the Storage image and keeps an audit row in `vlm_deletions`.
