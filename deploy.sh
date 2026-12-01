#!/usr/bin/env bash
# Deploys WayIn to Google Cloud Run. Run from Cloud Shell, in the repository folder,
# signed in as the owner of the project. Safe to run again: it redeploys and keeps the same results key.
set -euo pipefail

PROJECT=brainiac-arcos
REGION=northamerica-northeast2   # Toronto
SERVICE=wayin-futurelabs
SA_NAME=wayfinding-app
SA="$SA_NAME@$PROJECT.iam.gserviceaccount.com"

gcloud config set project "$PROJECT" >/dev/null
echo "1/5 Turning on the Google Cloud services this needs…"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  firestore.googleapis.com aiplatform.googleapis.com

echo "2/5 Records database (Firestore)…"
if LOC=$(gcloud firestore databases describe --database='(default)' --format='value(locationId)' 2>/dev/null); then
  echo "    Using the project's existing database, located in: $LOC"
  [ "$LOC" = "$REGION" ] || echo "    NOTE: that is not Toronto. Records will be stored in $LOC; a project's default database cannot be moved."
else
  gcloud firestore databases create --location="$REGION"
fi

echo "3/5 An identity for the app with only the access it needs…"
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  gcloud iam service-accounts create "$SA_NAME" --display-name="WayIn app"
for ROLE in roles/datastore.user roles/aiplatform.user; do   # read/write records; call the Chat model
  gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role="$ROLE" --condition=None --quiet >/dev/null
done

# Deploying from source builds the container as the project's default compute identity, which newer
# projects no longer give build permissions to: grant it the Cloud Run Builder role.
BUILDER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')-compute@developer.gserviceaccount.com"
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$BUILDER" --role=roles/run.builder --condition=None --quiet >/dev/null

# shortcut: the results key lives in an environment variable and this file in your Cloud Shell home;
# move it to Secret Manager before more than a few people need the results page
KEYFILE="$HOME/.wayfinding-results-key"
[ -s "$KEYFILE" ] || (umask 077; openssl rand -hex 16 > "$KEYFILE")
RESULTS_KEY=$(cat "$KEYFILE")

echo "4/5 Building and deploying (a few minutes)…"
gcloud run deploy "$SERVICE" --source . --region "$REGION" --allow-unauthenticated \
  --service-account "$SA" --memory 512Mi --max-instances 3 \
  --set-env-vars "RESULTS_KEY=$RESULTS_KEY,GOOGLE_CLOUD_PROJECT=$PROJECT,VERTEX_LOCATION=global"

URL=$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')
echo "5/5 Done."
echo
echo "  App:            $URL"
echo "  QR code maker:  $URL/qr.html"
echo "  Results (keep this address private):"
echo "                  $URL/results.html?key=$RESULTS_KEY"
echo
echo "  For the shorter address https://$SERVICE.web.app, run next:  bash deploy-webapp.sh"
echo "  Do that BEFORE making QR codes: a code keeps the address of the site that made it."
