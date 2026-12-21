# valuechain worker

Builds each sector's value chain from its constituents' annual reports and serves it to the sector detail page (`GET /chain/:sector`). The site falls back to `/assets/valuechain/<Sector>.json` until a sector's first chain is built.

## How it works

Every 10 minutes the cron does one step for one sector, taking sectors in turn:

1. **Members.** Once a day it pulls constituents and weights from the sectorscope worker.
2. **Deep read.** The top 10 by weight each get a full read of their annual report (Gemini, with the PDF in context). If a report is missing or useless, that company is skipped and the next one by weight takes its place.
3. **Merge.** Claude joins the deep reads into stages, companies and links. It uses only facts from the reads, and each link carries its report page.
4. **Short read.** Every other constituent gets a short read that places it on the existing stages.
5. **Assemble.** Only current members are shown. A company that leaves the index drops off, and a new one is read and placed automatically.

Upstream failures, such as an NSE 403 or a Gemini error, are stored as `retry`, with backoff from 2 h up to 24 h. They are never stored as findings. After 5 failed tries a company is parked for a week, and the next one by weight is used.

The target year switches by itself in October. Pin it with `VC_FY` if needed.

## Deploy (PowerShell, from this folder)

```powershell
wrangler d1 create valuechain-db
# paste the database_id into wrangler.toml
wrangler d1 execute valuechain-db --remote --file=schema.sql
wrangler secret put GEMINI_API_KEY
wrangler secret put ANTHROPIC_API_KEY
wrangler secret put ADMIN_KEY
wrangler deploy
```

The service bindings expect the existing workers to be named `sectorscope` and `annualreports`. Change `service =` in `wrangler.toml` if their names differ.

## Run it by hand

```powershell
curl.exe -X POST -H "x-admin-key: <ADMIN_KEY>" "https://valuechain.prashant-06f.workers.dev/admin/step?sector=Defence"
curl.exe -H "x-admin-key: <ADMIN_KEY>" "https://valuechain.prashant-06f.workers.dev/admin/status"
wrangler tail valuechain
```

If NSE won't serve a company's PDF, give the worker a direct link, for example a BSE filing:

```powershell
curl.exe -X POST -H "x-admin-key: <ADMIN_KEY>" -H "content-type: application/json" `
  -d '{\"symbol\":\"HAL\",\"fy\":\"2026\",\"url\":\"https://www.bseindia.com/xml-data/corpfiling/AttachHis/....pdf\"}' `
  https://valuechain.prashant-06f.workers.dev/admin/ar-url
```

To force a fresh read: `POST /admin/reset?sector=Defence&symbol=HAL&tier=deep`.

## Test

`node --no-warnings test/vctest.mjs src/worker.js schema.sql` runs the whole flow offline. It uses fake D1, fake bindings and fake model replies, and covers these cases: a skip to the next company, a retry, a merge, short reads, a company leaving the index and one joining.
