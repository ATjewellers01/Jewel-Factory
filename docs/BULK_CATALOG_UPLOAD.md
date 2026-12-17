# Bulk Catalogue Upload — Simple Overview

## Why we need it
Today the team adds designs one by one. Each photo waits 15–25 seconds for AI
cleanup, and the browser must stay open. 500 designs take 2–3 days. If the page
refreshes or the internet drops, the work is lost.

## What we are building
Upload **one sheet (CSV/Excel) + many photos** in one go. The system saves them
and makes the designs in the background. You do not wait on the screen.

**Steps for the user**
1. Download the template and fill one row per design (SKU, category, weight, karigar code, etc.).
2. Upload the sheet and the photos. The photo name must match the SKU (SKU `R101` → `R101.jpg`).
3. Check the preview. Rows with problems are shown in red and skipped.
4. Press **Upload**. Done — you can close the page.
5. Open the batch page any time to see progress.

Only the **catalogue photo** is processed (white background cleanup).
No description and no try-on image.

## How it works now (Postgres, no Redis)
We use our existing **Postgres database as the queue**. Nothing new to install.

- Every design in the sheet becomes one **job** in a table.
  Status: `Queued → Processing → Done` (or `Failed`).
- A **worker** inside the app picks jobs one after another and processes them.
- **How many at once?** A few at a time — **3 in parallel**, not all 500 together.
  Reason: AI has rate limits and our server is small. The number can be changed in one setting.
  Example: 500 designs ≈ 40–45 minutes.
- **If one job fails:** it is tried again automatically, up to **3 times**, with a small wait between tries.
  If it still fails, it shows **Failed** with the reason, and you can press **Retry** on that design only.
  One failed design never stops the others.
- **If the server restarts or the page is closed:** nothing is lost. Jobs that were
  half-done go back to `Queued` and continue.
- New designs are created as **Inactive (draft)**. After checking, use **Publish all**.

## Build plan
1. Upload page, template, preview, save batch. **(done)**
2. Queue + worker (with a "skip AI" test mode). **(done)**
3. Real AI cleanup, 3 at a time. **(done)**
4. Batch page: progress bar, Failed filter, Retry, Publish all. **(done)**

Settings: `BULK_CONCURRENCY` (default 3) sets how many run at once.
If AI is not configured (`AI_FEATURES_URL` empty), designs use the raw photo as is.

## Future (when we grow)

### Redis + BullMQ
Use this when we have thousands of designs a day, or need more than one worker server.
- Add a Redis server and run the worker as a separate process.
- BullMQ takes over the "pick next job / retry / wait" work that Postgres does now.
- The database table stays, so the screens still show the same progress.
- The upload page and preview do not change.

### Photoroom
Photoroom removes backgrounds in about **1–1.5 seconds** (OpenAI takes 15–25 seconds)
and costs less. 500 designs would take a few minutes instead of ~45.
- We only change the one place that cleans the image. Everything else stays the same.
- We set the provider in settings and add the Photoroom key.
- It is fast enough to run 8–10 at a time.
- Before switching, test about 20 real photos (gold jali and stone work) to compare quality.
