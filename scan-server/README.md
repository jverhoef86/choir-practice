# Choir Practice scan server

Turns a PDF or photo of sheet music into MusicXML with [Audiveris](https://github.com/Audiveris/audiveris)
(open-source optical music recognition), for the [Choir Practice](https://jverhoef86.github.io/choir-practice/) app.
It runs on Google Cloud Run.

## API
- `GET /` → status, including this month's scan time (`usage.used_min` / `usage.cap_min`)
- `POST /scan` (multipart field `file`) → `{"job": "<id>"}`
- `GET /jobs/<id>` → status (`queued`, `running`, `done`, `error`)
- `GET /jobs/<id>/wait` → held open by the app while a scan runs (Cloud Run only gives CPU during requests)
- `GET /jobs/<id>/result` → the score as MusicXML

Uploads are deleted when a job finishes, and results are kept in memory for one hour.
Watermarks such as "For Preview Only" are removed from PDFs first when they are a separate layer.
Lyrics are read with OCR in English, Dutch, German, French, Latin, Italian and Spanish.

## Staying inside the free tier
- **Usage cap:** scan time is counted per month in `gs://<project>-usage/usage.json`. New scans are refused
  when `USAGE_CAP_MINUTES` (500) would be exceeded. At 4 vCPU / 8 GiB that is at most 120,000 vCPU-s and 240,000 GiB-s,
  about two thirds of Cloud Run's free tier (180,000 vCPU-s and 360,000 GiB-s per month). If the counter can't be read, scanning is refused.
- **One instance at most** (`--max-instances 1`), scale to zero, request-based CPU (`--cpu-throttling`),
  25-minute limit per scan, max 3 scans waiting. Title/text pages are skipped (a first pass finds the pages with staves).
- **Region us-central1**, where Cloud Storage also has a free tier.
- **Budget alert** on the billing account: email at €0.01, €0.50 and €1.00.
- Each redeploy stores a new container image in Artifact Registry (0.5 GB free). A cleanup policy on the
  `cloud-run-source-deploy` repository keeps the newest 2 images and deletes older ones after a day.

## Deploy
```
gcloud run deploy choir-practice-scan --source . --region us-central1 --allow-unauthenticated \
  --memory 8Gi --cpu 4 --max-instances 1 --min-instances 0 --concurrency 20 --timeout 3600 \
  --cpu-throttling --no-cpu-boost --set-env-vars USAGE_BUCKET=<project>-usage,USAGE_CAP_MINUTES=500
```
