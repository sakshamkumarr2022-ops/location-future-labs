# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Static HTML, CSS and JavaScript modules with no build step, MapLibre from a CDN, Python for Building preparation and the local server. Chosen with the user for the demo because Node.js is not installed; a React rewrite and Google Cloud hosting (Cloud Run, Gemini on Vertex AI) come after approval.

## Users

A person unfamiliar with a University of Waterloo building, on their phone, possibly with a mobility limitation, who needs to work out where they are and how to reach a Room. Staff who know the building are secondary.

## Product Purpose

Turn Plant Operations' Floor Plans into directions: pick a Building, say where you are, say where you want to go, follow landmark-based Instructions. Success is a lost person reaching the right door without asking anyone.

## Positioning

It routes on the university's own Floor Plans, room number to room number, across Floors and between Buildings, with a Step-free option. A general map app stops at the building's front door.

## Operating Context

Opened from a link or QR code, standing in a corridor, no install, no login. A Future Labs programme prototype built by one person with an AI assistant.

## Capabilities and Constraints

- Start is always declared (Room or Pin), never detected.
- Destinations: a Room, or the nearest washroom, elevator or exit. Nothing outside campus.
- Routable today: E7 (all Floors) and E5 Floors 2–3, joined by an indoor Link. Other Buildings are view-only.
- Step-free means no stairs; ramps and door openers are not on the plans.
- The Chat interprets words; it never writes directions.
- Vocabulary is defined in GLOSSARY.md.
- Undecided: Plant Operations' approval to show Floor Plans publicly; whether launch needs UW login.

## Brand Commitments

The app is called **WayIn**. Hosted name: `wayin-futurelabs`.

## Evidence on Hand

206 Floor Plan PDFs for 55 Buildings in `floor-plans/`, OpenStreetMap footprints. No user testing, testimonials or usage numbers exist; do not invent any.

## Product Principles

1. Never send someone the wrong way: say "not available" before guessing.
2. Text first: every Route is fully usable as a list of Instructions without seeing the map.
3. Be plain about limits, especially for Step-free.
4. One thing per screen; a person in need should not have to learn the app.

## Accessibility & Inclusion

WCAG 2.2 AA for the app. Step-free routing is a core feature, not an option buried in settings. Reduced-motion preference is honoured.
