# Deployment Guide — Cloud Run (`asia-south1`, Mumbai)

This guide deploys the `translated-call` v1 gateway (single Node.js 22 + TypeScript service serving both the stylist console and the `/ws` WebSocket) to **Google Cloud Run** in **`asia-south1` (Mumbai)**, matching `docs/SPEC.md` v1.2 sections 5, 7.7, 10, 11, and 14.

No Vercel and no Supabase are used in v1.

> [!IMPORTANT]
> **Deploy only outside store hours.** A Cloud Run revision rollout drains and drops open WebSocket connections, which would interrupt live customer calls (SPEC section 5).

---

## 1. Prerequisites

1. Google Cloud project (`PROJECT_ID`) with billing enabled.
2. APIs enabled:
   ```bash
   export PROJECT_ID="your-gcp-project-id"
   export REGION="asia-south1"
   export SERVICE="translated-call"
   export REPO="translated-call"
   export BUCKET="your-org-translated-call-metrics"

   gcloud config set project "$PROJECT_ID"
   gcloud services enable \
     run.googleapis.com \
     artifactregistry.googleapis.com \
     cloudbuild.googleapis.com \
     secretmanager.googleapis.com \
     storage.googleapis.com
   ```
   If using Gemini via Vertex AI in Mumbai, also enable `aiplatform.googleapis.com`.
3. **External privacy gates completed BEFORE any real shopper call** (SPEC section 11):
   - Sarvam organisation owner has set **data retention to "No retention (0 days)"** for Model APIs (default keeps workspace data indefinitely).
   - Written **Zero Data Retention (ZDR)** confirmation for the chosen translator LLM.
   - Native speaker review of the greeting in each customer language you will use (`src/languages.ts`).

---

## 2. Create a Cloud Storage bucket in Mumbai for metrics

Only non-PII metrics JSONL is stored (`call_id`, `store_id`, timestamps, language pair, turn counts, p50/p95 latencies, flags, fallback/loop counts). No names, phone numbers, transcripts, or audio are ever stored (SPEC section 10).

```bash
gcloud storage buckets create "gs://$BUCKET" \
  --location="$REGION" \
  --uniform-bucket-level-access \
  --public-access-prevention
```

Create a dedicated runtime service account and grant it access only to what it needs:

```bash
export SA_NAME="translated-call-rt"
export SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

gcloud iam service-accounts create "$SA_NAME" \
  --display-name="translated-call Cloud Run runtime"

gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectAdmin"
```

---

## 3. Store secrets in Secret Manager

Never commit `.env`, never put API keys or the PIN inside `config/*.json`, and never expose keys to the browser.

Generate a long random per-store URL token and a 6-digit PIN:

```bash
# Example generation (review and keep out of shell history if desired)
STORE_LINK_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))")"
STORE_PIN="$(node -e "console.log(String(require('node:crypto').randomInt(100000, 1000000)))")"

printf '%s' "$STORE_LINK_TOKEN" | gcloud secrets create tc-store-link-token --data-file=- --replication-policy=user-managed --locations="$REGION"
printf '%s' "$STORE_PIN"        | gcloud secrets create tc-store-pin        --data-file=- --replication-policy=user-managed --locations="$REGION"

# Vendor API keys (replace placeholders via stdin/file rather than shell args in shared environments)
gcloud secrets create tc-sarvam-api-key --replication-policy=user-managed --locations="$REGION"
gcloud secrets versions add tc-sarvam-api-key --data-file=/path/to/sarvam-key.txt
```

If using `GEMINI_API_KEY` or `ANTHROPIC_API_KEY` instead of Vertex IAM, create `tc-gemini-api-key` and/or `tc-anthropic-api-key` the same way. If using Vertex AI in Mumbai, grant the runtime service account `roles/aiplatform.user` and leave `GEMINI_API_KEY` unset.

Grant secret access to the runtime service account:

```bash
for SECRET in tc-store-link-token tc-store-pin tc-sarvam-api-key; do
  gcloud secrets add-iam-policy-binding "$SECRET" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/secretmanager.secretAccessor"
done
```

---

## 4. Build and push the container image

Create an Artifact Registry repo in Mumbai (once):

```bash
gcloud artifacts repositories create "$REPO" \
  --repository-format=docker \
  --location="$REGION" \
  --description="translated-call container images"
```

Build using `Dockerfile` (Node 22 slim, non-root `node` user, runtime files only):

```bash
export IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/${SERVICE}:$(git rev-parse --short HEAD)"

gcloud builds submit --region="$REGION" --tag="$IMAGE" .
```

Alternatively, locally:

```bash
docker build -t "$IMAGE" .
docker push "$IMAGE"
```

Verify `.dockerignore` kept `.env`, `results/`, `metrics/`, `.git/`, `test/`, and `docs/` out of the image.

---

## 5. Deploy to Cloud Run (`asia-south1`)

Exact SPEC section 5 constraints:
- `--region=asia-south1` (Mumbai — co-located with shoppers, store, and India API endpoints)
- `--timeout=3600` (maximum 60 minutes; Cloud Run terminates WebSockets at request timeout. The browser console performs a planned reconnect at 55 minutes between turns per SPEC section 7.7.)
- `--min-instances=1` (keeps one warm instance to eliminate cold-start latency during calls)

```bash
gcloud run deploy "$SERVICE" \
  --image="$IMAGE" \
  --region="$REGION" \
  --service-account="$SA_EMAIL" \
  --allow-unauthenticated \
  --port=8080 \
  --timeout=3600 \
  --min-instances=1 \
  --max-instances=1 \
  --cpu=1 \
  --memory=512Mi \
  --set-env-vars="MOCK_MODE=0,STORE_CONFIG=config/store.example.json,METRICS_DIR=/app/metrics,GOOGLE_CLOUD_PROJECT=${PROJECT_ID},VERTEX_LOCATION=${REGION}" \
  --set-secrets="SARVAM_API_KEY=tc-sarvam-api-key:latest,STORE_LINK_TOKEN=tc-store-link-token:latest,STORE_PIN=tc-store-pin:latest"
```

Notes:
- `--max-instances=1` is required for the pilot because auth sessions are stored in an in-memory `Map` per instance (`src/server.ts`). Before scaling beyond 1 instance, enable Cloud Run `--session-affinity` or move to stateless signed session tokens.
- `--allow-unauthenticated` lets the store laptop reach `/s/<token>` directly without IAM login prompts; the application enforces a per-store link token (minimum 32 characters outside `MOCK_MODE=1`) + 6-digit PIN auth with failed-attempt rate limiting on API endpoints and `/ws` upgrades (SPEC section 5).
- **Vertex AI auth:** When `GEMINI_API_KEY` is unset and `GOOGLE_CLOUD_PROJECT` is set, `src/candidates/gemini.ts` fetches access tokens asynchronously from the Cloud Run metadata server (no `gcloud` CLI required in the container image).
- For a real store, replace `config/store.example.json` with the store's own JSON config file (included at build time or mounted via Secret Manager / volume mount). Never put API keys or PINs in the store JSON.
- **GCS metrics persistence:** `GCS_BUCKET` is parsed in `src/config.ts` but **not written to directly by the app yet** — metrics are written as JSONL under `METRICS_DIR`. Mount the bucket to `/app/metrics` using Cloud Run GCS FUSE volume mounts (`--add-volume=name=metrics,type=cloud-storage,bucket=$BUCKET --add-volume-mount=volume=metrics,mount-path=/app/metrics`) with execution environment `gen2`, so metrics survive container restarts.

---

## 6. Post-deploy verification checklist

Run these checks right after deployment (outside store hours):

- [ ] **Service configuration:** Confirm in Cloud Run describe output:
  ```bash
  gcloud run services describe "$SERVICE" --region="$REGION" \
    --format="value(status.url,spec.template.spec.timeoutSeconds,metadata.annotations.'autoscaling.knative.dev/minScale')"
  ```
  Expect `timeoutSeconds = 3600` and `minScale = 1`.
- [ ] **Health check:** `curl -sf "$SERVICE_URL/api/health"` returns HTTP `200` with `ok: true` and `mockMode: false`.
- [ ] **Auth guard (HTTP):** `curl -i "$SERVICE_URL/api/store"` without session returns HTTP `401`.
- [ ] **Auth guard (WebSocket):** Unauthenticated WebSocket upgrade to `wss://<host>/ws` is rejected (HTTP `401`).
- [ ] **Store login:** Open `$SERVICE_URL/s/<STORE_LINK_TOKEN>` in Chrome on the store laptop, enter `STORE_PIN`, and verify the setup screen loads.
- [ ] **Self-test ping:** Click/run the Gateway & Sarvam self-test (`POST /api/self-test/ping`) and record round-trip latency.
- [ ] **Mumbai latency baseline:** Run the Week-0 bake-off from a Cloud Run job or VM in `asia-south1` (not home Wi-Fi) and confirm translator `p95 <= 1.2 s` (SPEC section 7.4).
- [ ] **Privacy log audit:** Run a short test call using team voices only, then inspect Cloud Logging for the service: confirm **zero** transcripts, shopper names, phone numbers, audio payloads, or API keys appear in stdout/stderr or error logs (only turn IDs, flags, and timings).
- [ ] **Metrics privacy audit:** Inspect the JSONL written to `METRICS_DIR` / `gs://$BUCKET`: confirm only numeric/id/flag fields exist (`call_id`, `store_id`, timestamps, pair, turn counts, latencies, flags, fallback/loop counts).
- [ ] **Secret hygiene:** Confirm `GET /api/store` response never includes `SARVAM_API_KEY`, `STORE_PIN`, or `STORE_LINK_TOKEN`.
- [ ] **Long-call reconnect check:** Confirm WebSocket reconnects cleanly on transient drop and at the 55-minute mark between turns (SPEC section 7.7).

---

## 7. Rollback (outside store hours)

```bash
gcloud run revisions list --service="$SERVICE" --region="$REGION"
gcloud run services update-traffic "$SERVICE" \
  --region="$REGION" \
  --to-revisions="<PREVIOUS_GOOD_REVISION>=100"
```

---

## 8. Cost snapshot (SPEC section 15)

- Cloud Run (`--min-instances=1`, low pilot traffic) and Cloud Storage (JSONL metrics only) are expected to remain within GCP free tiers at single-store pilot volume.
- Variable call cost (Sarvam pay-as-you-go, Dec 2026, before 18% GST): ~₹20–25 per 10-minute call plus translator model cost.
- One-off laptop software: ~€10 for VB-CABLE / VB-CABLE A+B business licences.
