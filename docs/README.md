# WayIn (Future Labs prototype)

Find your way inside University of Waterloo buildings: room to room, across Floors, between Buildings, with a Step-free option and a Chat.

## Run it

```bash
python3 tools/serve.py
```

Then open http://localhost:8130. Needs internet for the base map tiles and the map library.

- Demo route: http://localhost:8130/#demo
- Shareable route: `?b=E7&from=2416&to=E5 2004` (add `&stepfree` to avoid stairs)
- Tests: http://localhost:8130/test.html (the page title says "all passed")

## Test sessions (QR codes and ratings)

- Make a code for a banner at `/qr.html`: pick a Building and a Room or Entrance, name the banner, print.
- Scanning a code opens the app with that spot as the Start. After choosing a Destination and following the Route, the tester taps "I've arrived" and gives 1 to 5 stars and an optional comment.
- Each Test Session records the banner, the route, when it started, when it finished and the Rating. Nothing identifies the person. Routes started without a code are rated the same way, with the banner left blank.
- See results at `/results.html?key=YOUR_KEY` (set `RESULTS_KEY` when starting the server; without it results are closed).
- Server checks: `python3 tools/test_serve.py`

## Google Cloud

`deploy.sh` deploys to Cloud Run in project `brainiac-arcos`, Toronto region, with records in Firestore and the Chat on Gemini (Vertex AI). Run it from Cloud Shell, signed in as the project owner:

```bash
gh repo clone kamuitonin/futurelabs -- -b campus-wayfinding-prototype && cd futurelabs && bash deploy.sh
```

It prints the app address, the QR code maker address and the private results address. Run it again to redeploy after changes.

The Cloud Run address is long (`wayin-futurelabs-…run.app`). For the short one, `https://wayin-futurelabs.web.app`, run `bash deploy-webapp.sh` afterwards: it puts Firebase Hosting in front of the same service. Make QR codes only after that, from the short address, because a code keeps the address of the site that made it.

## Chat model

Without a key the Chat uses a built-in pattern matcher. To use Gemini, create a file named `.env` in this folder containing `GEMINI_API_KEY=your-key`, then restart the server. `.env` is git-ignored.

## Add or rebuild a Building

```bash
pip install pymupdf numpy scipy pillow
python tools/prepare.py E7      # one Building
python tools/prepare.py all     # every Building without a package yet, plus the Campus Map
```

Hand-prepared Buildings (crop, map position, Entrances, Links) live in `tools/buildings.json`.

Buildings whose plans have no layers or readable room numbers (M3, STC, SLC) use a second path, switched on with `"ocr": true`: walls are found by thickness, room numbers are read with the macOS text recogniser (`tools/ocr.swift`, compiled on first use, macOS only), Floors are lined up by matching their walls to a reference Floor (`"ref"`), and the map position is fitted to the OpenStreetMap footprint using a rough compass bearing for plan-up (`"up"`). Everything else in the plan index becomes view-only automatically.

## Where things are

- `app/` the web app: `route.js` (Route planner), `chat.js` (Chat), `app.js` (screens), `data/` (Building packages)
- `tools/` Building preparation and the local server
- `GLOSSARY.md` the project's vocabulary; `docs/adr/` decisions; `.scratch/campus-wayfinding/` spec and tickets
