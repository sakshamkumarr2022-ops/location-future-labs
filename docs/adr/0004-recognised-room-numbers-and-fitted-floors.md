# Plans without layers or text are read by recognition and fitted automatically

Most plans carry no layers and no room numbers as text (only 15 of 206 files have the text), so the E7 path cannot prepare them. For those Buildings, walls are taken as the ink that stays solid by thickness, room numbers are read with the macOS text recogniser, each Floor is turned, scaled and shifted to lay its walls over a reference Floor's, and the Building is placed on the map by fitting its outline box to the OpenStreetMap footprint.

## Considered Options

- **Hand-prepare each Building as for E7**: accurate, but hours per Building and impossible for unlayered plans.
- **Ask Plant Operations for the CAD files**: the right long-term source; not available for the prototype.

## Consequences

Results are approximate: some numbers are misread, stairs are found only where a "STAIR x" label is read, voids such as atriums count as walkable, and the map position can be off by several metres. A Floor whose walls do not match the reference stays view-only. Preparation needs macOS.
