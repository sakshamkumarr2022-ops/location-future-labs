#!/usr/bin/env bash
# Gives WayIn the short address https://wayin-futurelabs.web.app by putting Firebase Hosting in front of
# the Cloud Run service. Run from Cloud Shell, in the repository folder, AFTER deploy.sh has succeeded.
# Safe to run again.
set -euo pipefail

PROJECT=brainiac-arcos
SITE=wayin-futurelabs

echo "1/4 Signing the Firebase tool in (it prints a link: open it, approve, paste the code back here)…"
firebase login --no-localhost

echo "2/4 Adding Firebase to the project (skipped if it is already there)…"
firebase projects:addfirebase "$PROJECT" 2>/dev/null || echo "    Already a Firebase project, or added before."

echo "3/4 Reserving the address $SITE.web.app (skipped if you already own it)…"
firebase hosting:sites:create "$SITE" --project "$PROJECT" 2>/dev/null || \
  echo "    Not created: either you already own it, or the name is taken by someone else (the next step will tell)."

echo "4/4 Pointing the address at the app…"
firebase deploy --only hosting --project "$PROJECT"

KEY=$(cat "$HOME/.wayfinding-results-key" 2>/dev/null || echo "YOUR_KEY")
echo
echo "  App:            https://$SITE.web.app"
echo "  QR code maker:  https://$SITE.web.app/qr.html"
echo "  Results (keep this address private):"
echo "                  https://$SITE.web.app/results.html?key=$KEY"
