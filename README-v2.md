# WayIn — AI-Assisted Indoor Campus Navigation

**Room-to-room directions inside University of Waterloo buildings: across floors, between buildings, with a step-free option and a chat.**

Built in **Google Future Labs** (Google × University of Waterloo), Fall 2026 — Team 11.

![WayIn demo](demo/campus-wayfinding-demo.gif)

## The problem

Finding a room on campus is harder than it should be. Buildings connect to
each other, room numbering restarts per building and per floor, and a general
map app stops at the front door. WayIn starts where those apps stop.

## What it does

- **Room-to-room routing** on the university's own floor plans — pick a start
  room and a destination room and follow landmark-based instructions
- **Step-free routing** that avoids stairs, as a core feature
- **Chat** (Gemini) that interprets natural questions — it never invents
  directions; routing always comes from the plan data
- **QR test sessions**: printed codes set the start point; testers rate the
  route 1–5 on arrival, recorded anonymously
- **Routable today:** E7 (all floors) and E5 floors 2–3, joined by an indoor
  link; building packages for 51 campus buildings are included, the rest view-only

## Built with

Static HTML/CSS/JavaScript modules (no build step) · MapLibre · Python
(floor-plan preparation pipeline + local server) · Google Cloud Run ·
Firestore · Gemini on Vertex AI · Firebase Hosting

Developed with AI assistance as part of the Future Labs programme, with
feedback from Google mentors and Creative Technologists.

## Run it

```bash
python3 tools/serve.py
```

Then open http://localhost:8130 — demo route at http://localhost:8130/#demo

Live: https://wayin-futurelabs.web.app

## My role

Team 11, Google Future Labs (one of fewer than 100 student participants in
the programme run by Google and the University of Waterloo) — building and
presenting the app.

## Notes

Prepared building data lives in `app/data/` so the app runs as-is. Original
Plant Operations floor-plan PDFs are not redistributed (see `.gitignore`).
The original project development README is preserved at
`docs/PROJECT-README.md`; see also `PRODUCT.md`, `GLOSSARY.md`, and
`docs/adr/`.
