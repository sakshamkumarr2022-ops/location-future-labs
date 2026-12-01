"""Building preparation: Floor Plan PDFs -> Building package (app/data/<CODE>/).

Usage: python tools/prepare.py E7        (needs: pip install pymupdf numpy scipy pillow)
Per Floor it writes a transparent PNG of the plan and, for routable Floors,
Rooms plus a walkable grid (1 cell = 1 PDF point; byte = clearance, 0 = blocked).
"""
import base64, json, re, sys
from pathlib import Path
import fitz, numpy as np
from PIL import Image
from scipy import ndimage as ndi

ROOT = Path(__file__).resolve().parent.parent
CFG = json.loads((ROOT / "tools/buildings.json").read_text())  # hand-prepared Buildings; the rest is filled in below
OSM_ALIAS = {"PSE": "E7", "Mathematics 3": "M3", "Research Advancement Centre": "RAC", "Research Advancement Centre 2": "RA2",
             "Toby Jenkins Applied Health Research Building": "TJB", "Autonomous Vehicle Research and Intelligence Lab": "AVR"}
# Floor order is a table, never a filename sort: (order, id) per index floor name
ORDER = {"basement": (-1, "B"), "lower level": (-1, "LL"), "midlevel basement": (-0.5, "MB"), "concourse": (0.2, "C"),
         "mezzanine": (1.5, "M"), "2nd floor mezzanine": (2.5, "2M"), "penthouse": (99, "PH")}


def floor_key(name):
    n = name.strip().lower()
    if n in ORDER:
        return ORDER[n]
    m = re.match(r"(\d+)(st|nd|rd|th) floor$", n)
    return (int(m.group(1)), m.group(1)) if m else None


def footprints():
    """code -> (name, outer ring) from OpenStreetMap."""
    out = {}
    for e in json.loads((ROOT / "tools/osm-buildings.json").read_text())["elements"]:
        t = e.get("tags", {})
        geom = e.get("geometry") or next((m["geometry"] for m in e.get("members", []) if m.get("role") == "outer" and m.get("geometry")), None)
        code = OSM_ALIAS.get(t.get("ref")) or OSM_ALIAS.get(t.get("name")) or t.get("ref")
        if code and geom and code not in out:
            out[code] = (t.get("name", code), [[q["lon"], q["lat"]] for q in geom])
    return out


def fill_config():
    """Add every Building from the plan index as view-only, and list Floors whose plan we do not have."""
    import csv, math
    rows = [r for r in csv.DictReader(open(ROOT / "floor-plans/floor_plans_index.csv")) if floor_key(r["floor"])]
    fp = footprints()
    for r in rows:  # the index calls E7 by its other name
        r["building_code"] = OSM_ALIAS.get(r["building_code"], r["building_code"])
    for code in sorted({r["building_code"] for r in rows if r["status"] == "downloaded"}):
        mine = [r for r in rows if r["building_code"] == code]
        if code not in CFG:
            if code not in fp:
                print("no footprint, skipped:", code)
                continue
            ring = fp[code][1]
            lon, lat = sum(q[0] for q in ring) / len(ring), sum(q[1] for q in ring) / len(ring)
            # not georeferenced: page centre on the footprint centre, upright, at the usual 1:300
            CFG[code] = {"code": code, "name": mine[0]["building_name"] or fp[code][0], "floors": [],
                         "geo": [[0, 0, lon, lat], [100, 0, lon + 10.6 / (111320 * math.cos(math.radians(lat))), lat]]}
        b = CFG[code]
        b.setdefault("floors", [])
        have = {f["id"] for f in b["floors"]}
        for r in mine:
            order, fid = floor_key(r["floor"])
            if fid in have:
                continue
            have.add(fid)
            name = "Floor " + fid if fid.isdigit() else r["floor"].title()
            b["floors"].append({"id": fid, "name": name, "file": Path(r["local_file"]).name} if r["status"] == "downloaded"
                               else {"id": fid, "name": name, "missing": True})
        if b.get("ocr"):
            for fl in b["floors"]:
                if "file" in fl and fl["id"] not in b.get("viewonly", []):
                    fl["routable"] = True
        key = {floor_key(r["floor"])[1]: floor_key(r["floor"])[0] for r in mine}
        b["floors"].sort(key=lambda f: key.get(f["id"], int(f["id"]) if f["id"].isdigit() else 0))


fill_config()
BLOCK = re.compile(r"WALL|GLAZ|WINDOW|COLS|COLUMN|STAIR|STRS|HRAL|ELEV|B-BP-SOLID|CHASE|FLOOR-EDGE|CEILING-OPNG")
HIDE = re.compile(r"TITLE|BOARDER|DRIVE|ROADLINE|SIDEWALK|RAILWAY|OPENWATER|X-SP01|survey|MAINBUILDING|BUILDING HATCH|SITE|_HATCH")
ROOM = re.compile(r"^\d{3,4}[A-Z]?$")
KIND = {"ELV": "elevator", "M": "washroom", "W": "washroom", "S": "washroom", "A": "washroom", "UP": "stair", "DN": "stair"}
LABEL = {"M": "Men's washroom", "W": "Women's washroom", "S": "Single-use washroom", "A": "All-gender washroom", "ELV": "Elevator"}


def render(doc, page, keep, scale):
    """Render only the layers whose name passes keep(name)."""
    for u in doc.layer_ui_configs():  # action 0 = on, 2 = off
        doc.set_layer_ui_config(u["number"], action=0 if keep(u["text"]) else 2)
    pm = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csGRAY, annots=False)
    return np.frombuffer(pm.samples, np.uint8).reshape(pm.height, pm.width)


INK = (22, 22, 26)
# our palette per kind of space: fill, edge
STYLE = {"room": ((232, 231, 223), (196, 195, 186)), "washroom": ((207, 224, 238), (150, 180, 205)),
         "vertical": ((255, 236, 170), (214, 178, 60)), "service": ((214, 213, 206), (184, 183, 175)),
         "void": ((240, 240, 236), (200, 200, 194))}
WALL_COLOUR = (124, 124, 134)
FLOOR_COLOUR = (255, 255, 255)  # corridors and open areas: the walkable ground
WC_NAME = {"M": "Men", "W": "Women", "S": "Single-use", "A": "All-gender"}


def font(size, bold=False):
    from PIL import ImageFont
    try:
        return ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", size, index=1 if bold else 0)
    except OSError:
        return ImageFont.load_default()


def space_kind(r):
    """Kind of space a label marks. UW numbering: x8xx are corridors, x9xx service rooms."""
    if r["kind"] == "washroom":
        return "washroom"
    if r["kind"] == "stair":
        return "vertical"
    if r["kind"] == "room":
        return {"8": "corridor", "9": "service"}.get(r["n"].rstrip("ABCDEFGH")[-3], "room")


def square(p, tol=0.25):
    """Snap nearly horizontal/vertical edges of a polygon to exactly that: drawn, not traced."""
    p = p.astype(float)
    for _ in range(2):
        for i in range(len(p)):
            a, b = p[i], p[(i + 1) % len(p)]
            dx, dy = abs(b[0] - a[0]), abs(b[1] - a[1])
            if dy <= dx * tol:
                a[1] = b[1] = (a[1] + b[1]) / 2
            elif dx <= dy * tol:
                a[0] = b[0] = (a[0] + b[0]) / 2
    return p


def shapes(mask, eps, min_area=0):
    """Outlines of a mask as squared-up polygons, largest first, each flagged hole or not."""
    import cv2
    cs, h = cv2.findContours(mask.astype(np.uint8), cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    out = []
    for c, hi in zip(cs, h[0] if h is not None else []):
        area = cv2.contourArea(c)
        if area >= min_area and len(c) >= 3:
            q = cv2.approxPolyDP(c, eps, True)[:, 0, :]
            if len(q) >= 3:
                out.append((area, hi[3] >= 0, square(q)))
    return sorted(out, key=lambda t: -t[0])


def draw_floor(ink2, outside, rooms, marks, seal=10):
    """Our own Floor drawing. The PDF only supplies where walls are; every shape here is re-derived as a
    clean polygon with straight edges, drawn at 8 px per plan point and reduced to 4 for smooth edges.
    Room numbers are not drawn: the app places them as live map labels."""
    from PIL import ImageDraw
    K = 4  # canvas px per cell of the 2x working grid
    inside = np.kron(~outside, np.ones((2, 2), bool))
    h, w = inside.shape
    ink2 = ink2[:h, :w]
    # walls: close double lines into solid bands, drop specks (columns, fixtures)
    wall = ndi.binary_closing(ink2, iterations=4) & inside
    wl, _ = ndi.label(wall)
    wall &= np.isin(wl, np.flatnonzero(np.bincount(wl.ravel()) >= 160))
    wall = ndi.binary_dilation(wall, iterations=2) & inside  # every wall at least a visible band, however thin on the plan
    # spaces = areas left once door gaps are sealed; every inside cell then joins its nearest space
    lab, n = ndi.label(~ndi.binary_dilation(ink2, iterations=seal) & inside)
    idx = ndi.distance_transform_edt(lab == 0, return_distances=False, return_indices=True)
    lab = lab[idx[0], idx[1]] * inside
    rank = {None: 0, "service": 1, "room": 2, "washroom": 3, "vertical": 4, "corridor": 5}  # open areas read as corridor
    kind, area = [None] * (n + 1), np.bincount(lab.ravel(), minlength=n + 1)
    for r in rooms:
        k, i = space_kind(r), lab[min(int(r["y"] * 2), h - 1), min(int(r["x"] * 2), w - 1)]
        if k == "vertical" and area[i] > 16000:  # a stair inside a big room or atrium does not make the room a stairwell
            continue
        if rank[k] > rank[kind[i]]:
            kind[i] = k

    img = Image.new("RGB", (w * K, h * K), FLOOR_COLOUR)
    alpha = Image.new("L", (w * K, h * K), 0)
    d, da = ImageDraw.Draw(img), ImageDraw.Draw(alpha)
    P = lambda q, off=(0, 0): [((x + off[0]) * K, (y + off[1]) * K) for x, y in q]
    shell = shapes(inside, 2.5, 400)
    for _, hole, q in shell:
        da.polygon(P(q), fill=0 if hole else 255)
    for _, hole, q in shapes(wall, 1.6, 0):  # walls as even bands; largest first so a ring's inside returns to floor
        d.polygon(P(q), fill=FLOOR_COLOUR if hole else WALL_COLOUR)
    thick = ndi.binary_dilation(wall, iterations=1)
    for i, sl in enumerate(ndi.find_objects(lab), 1):  # room blocks
        k = kind[i] or "void"
        if sl is None or k == "corridor":
            continue
        sl = tuple(slice(max(0, s.start - 2), s.stop + 2) for s in sl)
        m = (lab[sl] == i) & ~thick[sl]
        m = ndi.binary_closing(ndi.binary_opening(m, iterations=3), iterations=3)  # shave nubs, fill nicks
        fill, edge = STYLE[k]
        for _, hole, q in shapes(m, 3.0, 120):
            d.polygon(P(q, (sl[1].start, sl[0].start)), fill=FLOOR_COLOUR if hole else fill, outline=None if hole else edge, width=3)
    for _, hole, q in shell:  # the Building's outline
        d.line(P(q) + P(q)[:1], fill=INK, width=6, joint="curve")
    gold = (255, 213, 79)

    def badge(c, symbol, r=30):
        d.rounded_rectangle((c[0] - r, c[1] - r, c[0] + r, c[1] + r), 12, fill=INK)
        symbol(c)

    def lift(c):  # up and down arrows
        d.polygon([(c[0], c[1] - 20), (c[0] - 14, c[1] - 4), (c[0] + 14, c[1] - 4)], fill=gold)
        d.polygon([(c[0], c[1] + 20), (c[0] - 14, c[1] + 4), (c[0] + 14, c[1] + 4)], fill=gold)

    def steps(c):  # a rising staircase
        x, y = c[0] - 20, c[1] + 18
        d.line([(x, y), (x + 13, y), (x + 13, y - 12), (x + 26, y - 12), (x + 26, y - 24), (x + 40, y - 24)], fill=gold, width=7, joint="curve")

    seen = []
    for r in rooms:
        c = (r["x"] * 2 * K, r["y"] * 2 * K)
        if r["kind"] == "washroom":
            badge(c, lambda c: d.text(c, "WC", font=font(30, True), fill=gold, anchor="mm"))
        elif r["kind"] == "elevator":
            badge(c, lift)
        elif r["kind"] == "stair" and not any(abs(px - c[0]) < 80 * K and abs(py - c[1]) < 80 * K for px, py in seen):
            seen.append(c)  # one symbol per stair, not one per UP/DN label
            badge(c, steps)
    for m in marks:  # Entrances and Links: the ways in, out and across
        c, f = (m["x"] * 2 * K, m["y"] * 2 * K), font(34, True)
        tw = d.textlength(m["text"], font=f) / 2 + 20
        d.rounded_rectangle((c[0] - tw, c[1] - 27, c[0] + tw, c[1] + 27), 27, fill=gold, outline=INK, width=3)
        d.text(c, m["text"], font=f, fill=INK, anchor="mm")
    img.putalpha(alpha)
    return img.resize((w * K // 2, h * K // 2), Image.LANCZOS)


def floor(code, f, out, debug):
    if f.get("missing"):
        return {"id": f["id"], "name": f["name"], "missing": True}
    if CFG[code].get("ocr") and f.get("routable"):
        done = ocr_floor(code, f, out, debug)
        if done:
            return done
        page = fitz.open(ROOT / "floor-plans/pdfs" / f["file"])[0]  # not fitted: show the sheet as it is
        pm = page.get_pixmap(matrix=fitz.Matrix(3, 3), colorspace=fitz.csGRAY)
        Image.frombuffer("L", (pm.width, pm.height), pm.samples).save(out / f"{f['id']}.png", optimize=True)
        return {"id": f["id"], "name": f["name"], "page": [round(page.rect.width), round(page.rect.height)]}
    doc = fitz.open(ROOT / "floor-plans/pdfs" / f["file"])
    page = doc[0]
    if "crop" not in CFG[code]:  # view-only: the whole sheet, legend and all
        pm = page.get_pixmap(matrix=fitz.Matrix(3, 3), colorspace=fitz.csGRAY)
        Image.frombuffer("L", (pm.width, pm.height), pm.samples).save(out / f"{f['id']}.png", optimize=True)
        return {"id": f["id"], "name": f["name"], "page": [round(page.rect.width), round(page.rect.height)]}
    x0, y0, x1, y1 = CFG[code]["crop"]
    if not f.get("routable"):  # no Room data to redraw from: show the sheet, cropped
        pm = page.get_pixmap(matrix=fitz.Matrix(4, 4), colorspace=fitz.csGRAY, clip=fitz.Rect(x0, y0, x1, y1))
        Image.frombuffer("L", (pm.width, pm.height), pm.samples).save(out / f"{f['id']}.png", optimize=True)
        return {"id": f["id"], "name": f["name"]}

    labels = []
    for a in page.annots():
        t = (a.info.get("content") or "").strip()
        r = a.rect
        labels.append((t, (r.x0 + r.x1) / 2 - x0, (r.y0 + r.y1) / 2 - y0))
    found = []
    if not any(ROOM.match(t) for t, _, _ in labels):  # room numbers are not text on this sheet: read them from the drawing
        k, found = sheet_text(f["file"])
        if k:
            print(f"  {f['id']}: CHECK the sheet is drawn turned; left as it is")
            found = []
        labels = [(t, x / 2 - x0, y / 2 - y0) for t, x, y in tokens(found)]
        labels += [("UP", x, y) for t, x, y in labels if t.startswith("STAIR ")]  # a stair's label is all we have for where it is
    layered = bool(doc.layer_ui_configs())
    # walkable grid: blocking layers at 2x, any ink in a 2x2 block blocks the cell
    if layered:
        ink = render(doc, page, lambda n: bool(BLOCK.search(n)), 2) < 160
    elif f.get("wallWidths"):  # no layers, but the walls have their own pen widths on this sheet
        ink = pen_walls(page, f["wallWidths"])
    else:  # no layers either: walls by thickness
        wall4 = plain_walls(page, found, method=f.get("walls"))[1]
        ink = wall4[:wall4.shape[0] // 2 * 2, :wall4.shape[1] // 2 * 2].reshape(wall4.shape[0] // 2, 2, wall4.shape[1] // 2, 2).any(axis=(1, 3))
    blocked = ink.reshape(ink.shape[0] // 2, 2, ink.shape[1] // 2, 2).any(axis=(1, 3))[y0:y1, x0:x1]
    # outside = what a flood from the crop border reaches once door gaps are sealed
    sealed = ndi.binary_dilation(blocked, iterations=10)
    sealed[-1, :] = True  # the bottom crop edge may cut through a neighbouring Building
    lab, _ = ndi.label(~sealed)
    # seeded at the top-left corner only: other borders may cut through a neighbouring Building
    outside = ndi.binary_dilation(lab == lab[2, 2], iterations=11)
    for ex, ey, er in f.get("open", []):  # hand-marked Entrances / Links stay walkable
        outside[max(0, ey - y0 - er):ey - y0 + er, max(0, ex - x0 - er):ex - x0 + er] = False
    found_outline = layered and f.get("outline") != "borrow" and 0.03 < outside.mean() < 0.9
    if found_outline:
        FRAME.setdefault(code, {}).setdefault("outside", outside)
    elif "outside" in FRAME.get(code, {}):  # no layers, or the flood leaked or found nothing: borrow the reference Floor's outline
        outside = FRAME[code]["outside"]
    return finish(code, f, out, debug, blocked, outside, ink[y0 * 2:y1 * 2, x0 * 2:x1 * 2], labels)


def finish(code, f, out, debug, blocked, outside, ink2, labels, seal=10):
    """Shared end of Floor preparation: walkable grid, Rooms snapped onto it, our drawing.
    blocked/outside: 1 cell per plan point. ink2: wall ink at 2x. labels: (text, x, y) in cells."""
    free = ~blocked & ~outside
    lab, n = ndi.label(free)
    if n:  # keep the largest connected area only
        free = lab == (np.bincount(lab.ravel())[1:].argmax() + 1)
    clear = np.minimum(ndi.distance_transform_edt(free), 12).astype(np.uint8)
    clear[free & (clear == 0)] = 1

    rooms, seen = [], set()
    for t, cx, cy in labels:
        if not (0 <= cx < blocked.shape[1] and 0 <= cy < blocked.shape[0]):
            continue
        kind = "room" if ROOM.match(t) else KIND.get(t)
        m = re.match(r"^STAIR ([A-Z])$", t)
        if m:
            kind = "stairname"
        if not kind or (t, round(cx), round(cy)) in seen:
            continue
        seen.add((t, round(cx), round(cy)))
        # snap to the nearest walkable cell
        d, idx = ndi.distance_transform_edt(~free, return_indices=True) if not rooms else (D, IDX)
        D, IDX = d, idx
        iy, ix = int(cy), int(cx)
        sy, sx = int(idx[0][iy, ix]), int(idx[1][iy, ix])
        rooms.append({"n": t, "kind": kind, "label": LABEL.get(t, t), "x": round(cx, 1), "y": round(cy, 1),
                      "sx": sx, "sy": sy, "snap": round(float(d[iy, ix]), 1)})
    b = CFG[code]
    x0, y0 = b.get("crop", [0, 0])[:2]
    marks = [{"x": e["x"] - x0, "y": e["y"] - y0, "text": "ENTRANCE"} for e in b.get("entrances", []) if e["f"] == f["id"]] + \
            [{"x": l["x"] - x0, "y": l["y"] - y0, "text": "TO " + l["to"]} for l in b.get("links", []) if l["f"] == f["id"]]
    draw_floor(ink2, outside, rooms, marks, seal).save(out / f"{f['id']}.png", optimize=True)
    far = [r["n"] for r in rooms if r["kind"] == "room" and r["snap"] > 25]
    print(f"  {f['id']}: {sum(r['kind']=='room' for r in rooms)} rooms, free cells {int(free.sum())}, "
          f"far-snapped {len(far)} {far[:12]}")
    if debug:
        dbg = np.stack([np.where(free, 200, 255), np.where(blocked, 0, 255), np.where(outside, 160, 255)], -1).astype(np.uint8)
        for r in rooms:
            dbg[max(0, r["sy"] - 1):r["sy"] + 2, max(0, r["sx"] - 1):r["sx"] + 2] = (255, 0, 0)
        Image.fromarray(dbg).resize((dbg.shape[1] * 2, dbg.shape[0] * 2), Image.NEAREST).save(debug / f"{code}_{f['id']}_grid.png")
    return {"id": f["id"], "name": f["name"], "rooms": rooms, "w": clear.shape[1], "h": clear.shape[0],
            "grid": base64.b64encode(clear.tobytes()).decode()}


# ---------- Buildings without layers or readable room numbers ----------
FRAME = {}  # code -> the reference Floor's frame, which every other Floor of the Building is fitted to


def read_sheet(page):
    """Text recognition on the whole sheet, turning it until the room numbers read upright.
    Returns (quarter-turns applied, [(text, x, y, w, h)] in cells of the turned sheet at 2 per point)."""
    import subprocess, tempfile
    exe = ROOT / "tools/bin/ocr"
    if not exe.exists():  # one-off compile of the macOS text-recognition helper
        exe.parent.mkdir(exist_ok=True)
        subprocess.run(["swiftc", "-O", "-o", str(exe), str(ROOT / "tools/ocr.swift")], check=True, cwd="/tmp")
    Z = 12  # small lettering needs this much enlargement to be read
    pm = page.get_pixmap(matrix=fitz.Matrix(Z, Z), colorspace=fitz.csGRAY, annots=False)
    sheet = Image.frombuffer("L", (pm.width, pm.height), pm.samples)
    best = (-1, 0, [])
    for k in (0, 1, 3, 2):
        im = sheet.rotate(90 * k, expand=True)  # counter-clockwise, same sense as np.rot90
        found, T = [], 3600  # read in overlapping tiles: the recogniser loses small text on a huge image
        for ty in range(0, im.height, T - 500):
            for tx in range(0, im.width, T - 500):
                with tempfile.NamedTemporaryFile(suffix=".png") as tmp:
                    tile = im.crop((tx, ty, min(im.width, tx + T), min(im.height, ty + T)))
                    tile.save(tmp.name)
                    for r in json.loads(subprocess.run([str(exe), tmp.name], check=True, capture_output=True, text=True).stdout):
                        item = (r["t"], (tx + r["x"] * tile.width) * 2 / Z, (ty + r["y"] * tile.height) * 2 / Z, r["w"] * tile.width * 2 / Z, r["h"] * tile.height * 2 / Z)
                        if not any(o[0] == item[0] and abs(o[1] - item[1]) < 12 and abs(o[2] - item[2]) < 12 for o in found):
                            found.append(item)  # skip what the overlap already gave
        hits = sum(bool(re.search(r"\b\d{4}[A-Z]?\b", t[0])) for t in found)
        if hits > best[0]:
            best = (hits, k, found)
        if hits >= 15:  # upright: no need to try the other turns
            break
    return best[1], best[2]


def tokens(found):
    """Room numbers and symbols out of recognised lines: [(text, x, y)]."""
    out = []
    for text, x, y, w, _ in found:
        text = text.upper()
        hits = list(re.finditer(r"STAIR [A-Z]\b|\bELV\b|\b\d{3,4}[A-Z]?\b", text))
        if not hits and re.match(r"[MW]$", text.strip()):
            out.append((text.strip(), x, y))
        for m in hits:  # several numbers on one line: place each along the line
            along = (m.start() + m.end()) / 2 / max(1, len(text)) - 0.5 if len(hits) > 1 else 0
            out.append((m.group(0), x + along * w, y))
    return out


def sheet_text(file):
    """(quarter-turns, recognised lines) for a sheet, read once and kept: recognition is slow."""
    cache = ROOT / "tools/bin/ocr-cache" / (file + ".json")
    if cache.exists():
        return json.loads(cache.read_text())
    k, found = read_sheet(fitz.open(ROOT / "floor-plans/pdfs" / file)[0])  # a fresh document: every layer on
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps([k, found]))
    return k, found


def pen_walls(page, widths):
    """Wall ink (2 cells per point) for a sheet whose walls are drawn with known pen widths: only strokes of
    those widths, and filled shapes, are redrawn. Slanted lines are left out: on these sheets they mark voids, not walls."""
    out = fitz.open()
    pg = out.new_page(width=page.mediabox.width, height=page.mediabox.height)
    sh = pg.new_shape()
    for d in page.get_drawings():
        w, fill = round(d.get("width") or 0, 2), d.get("fill")
        stroke = "s" in d["type"] and w in widths
        solid = "f" in d["type"] and fill is not None and sum(fill) / len(fill) < 0.5
        if not (stroke or solid):
            continue
        n = 0
        for it in d["items"]:
            if it[0] == "l":
                dx, dy = abs(it[2].x - it[1].x), abs(it[2].y - it[1].y)
                if min(dx, dy) > 1.5:  # slanted, even in short dashes
                    continue
                sh.draw_line(it[1], it[2]); n += 1
            elif it[0] == "re":
                sh.draw_rect(it[1]); n += 1
            elif it[0] == "qu":
                sh.draw_quad(it[1]); n += 1
        if n:
            # closePath off for strokes: closing each outline back to its start drew lines across rooms and doorways
            sh.finish(color=(0, 0, 0) if stroke else None, fill=(0, 0, 0) if solid else None, width=0.6, closePath=solid and not stroke)
    sh.commit()
    pg.set_rotation(page.rotation)
    pm = pg.get_pixmap(matrix=fitz.Matrix(2, 2), colorspace=fitz.csGRAY)
    return np.frombuffer(pm.samples, np.uint8).reshape(pm.height, pm.width) < 160


def plain_walls(page, found, k=0, method=None):
    """Wall ink (4 cells per point, turned k quarter-turns) for a sheet without layers, plus all its ink
    and which method was used. Filled walls are found by thickness; hollow double-line walls are closed first."""
    pm = page.get_pixmap(matrix=fitz.Matrix(4, 4), colorspace=fitz.csGRAY, annots=False)
    ink = np.rot90(np.frombuffer(pm.samples, np.uint8).reshape(pm.height, pm.width) < 150, k).copy()
    for _, x, y, w, h in found:  # lettering is not wall
        ink[int((y - h / 2) * 2) - 2:int((y + h / 2) * 2) + 3, int((x - w / 2) * 2) - 2:int((x + w / 2) * 2) + 3] = False
    sq = np.ones((3, 3), bool)  # square steps: the default cross leaves diamond-shaped bites
    filled = ndi.binary_opening(ink, iterations=2)
    auto = "filled" if filled.sum() > 0.55 * ink.sum() else "hollow"
    if (method or auto) == "filled":
        return ink, ndi.binary_dilation(filled, iterations=1), auto
    solid = ndi.binary_closing(np.pad(ink, 12), sq, iterations=6)[12:-12, 12:-12]
    return ink, ndi.binary_dilation(ndi.binary_opening(solid, sq, iterations=3), sq, iterations=2), auto


def ocr_floor(code, f, out, debug, force=None):
    """A Floor from a plan with no usable layers. Walls are whatever stays solid once double lines are
    closed and thin single lines removed; the Building is the filled outline around them; room numbers are
    read by text recognition; and the result is scaled and shifted onto the Building's reference Floor
    using the stair labels both Floors share."""
    import cv2
    page = fitz.open(ROOT / "floor-plans/pdfs" / f["file"])[0]
    k, found = sheet_text(f["file"])
    sq = np.ones((3, 3), bool)
    ink, thick, auto = plain_walls(page, found, k, force or CFG[code].get("walls"))
    if CFG[code].get("layers"):  # the plan has wall layers on every Floor: use them, as the hand-prepared Buildings do
        wall = np.rot90(render(page.parent, page, lambda n: bool(BLOCK.search(n)) and not re.search(r"TEXT|ANNO|IDEN|SYMBOL", n), 4) < 160, k)
        thick = ndi.binary_dilation(wall[:ink.shape[0], :ink.shape[1]], iterations=1)
    half = lambda m: m[:m.shape[0] // 2 * 2, :m.shape[1] // 2 * 2].reshape(m.shape[0] // 2, 2, m.shape[1] // 2, 2).any(axis=(1, 3))
    ink, thick = half(ink), half(thick)  # 2 cells per point from here
    blob = ndi.binary_closing(np.pad(thick, 50), iterations=40)[50:-50, 50:-50]  # bridges corridors, not the gap to the key map
    lab, _ = ndi.label(blob)
    big = lab == (np.bincount(lab.ravel())[1:].argmax() + 1)  # the Building, not the key map or scale bar
    near = ndi.binary_dilation(big, iterations=12)
    outline = ndi.binary_closing(np.pad(ink & near, 40), sq, iterations=30)[40:-40, 40:-40]  # seals doorways and bridges in the outer wall
    foot = ndi.binary_opening(ndi.binary_fill_holes(outline | big), sq, iterations=10)  # drop leader lines and other thin spurs
    lab, _ = ndi.label(foot)
    foot = lab == (np.bincount(lab.ravel())[1:].argmax() + 1)
    thick &= near
    ys, xs = np.nonzero(foot)
    bx0, by0 = max(0, xs.min() - 16), max(0, ys.min() - 16)
    crop = lambda m: m[by0:min(m.shape[0], ys.max() + 16), bx0:min(m.shape[1], xs.max() + 16)]
    foot, thick = crop(foot), crop(thick)
    h, w = foot.shape
    pts = [(t, x - bx0, y - by0) for t, x, y in tokens(found)]
    if code not in FRAME:  # the reference Floor defines the frame: its footprint box plus a margin
        k, sc, tx, ty, shape = 0, 1.0, 0.0, 0.0, (h // 2 * 2, w // 2 * 2)
        FRAME[code] = {"shape": shape, "thick": thick}
        auto_geo(code, shape[1] // 2, shape[0] // 2, (8.0, 8.0, w / 2 - 8.0, h / 2 - 8.0))
    else:  # find the quarter-turn, scale and shift that lay this Floor's walls over the reference Floor's
        shape = FRAME[code]["shape"]
        # fattened walls match better on most Buildings, plain ones on a few: keep whichever fits best
        k, sc, tx, ty, score = max((register(thick, FRAME[code]["thick"], fatten) for fatten in (True, False)), key=lambda r: r[4])
        print(f"  {f['id']}: turned {k * 90} degrees, scale {sc:.2f}, wall match {score:.2f}")
        if score < 0.25:
            if force is None and not CFG[code].get("layers"):  # the other way of finding walls may line up where this one did not
                return ocr_floor(code, f, out, debug, force="hollow" if auto == "filled" else "filled")
            print(f"  {f['id']}: CHECK walls do not match the reference Floor; left view-only")
            return None
    warp = lambda m: cv2.warpAffine(np.rot90(m, k).astype(np.uint8), np.float32([[sc, 0, tx], [0, sc, ty]]), (shape[1], shape[0]), flags=cv2.INTER_NEAREST) > 0
    foot, thick = warp(foot), warp(thick)
    if "foot" in FRAME[code]:  # an outline with a gap leaks; the reference Floor's outline covers for it
        foot = ndi.binary_fill_holes(foot | FRAME[code]["foot"])
    FRAME[code].setdefault("foot", foot)
    placed = []
    for t, x, y in pts:
        x, y = turn_point(x, y, w, h, k)
        placed.append((t, float(x * sc + tx) / 2, float(y * sc + ty) / 2))
    placed += [("UP", x, y) for t, x, y in placed if t.startswith("STAIR ")]  # a stair's label is all these plans give for where it is
    return finish(code, f, out, debug, half(thick), ~half(foot), thick, placed, seal=14)  # doorways here are wider once scaled


def turn_point(x, y, w, h, k):
    """Where a point lands when its (h, w) array is turned by np.rot90 k times."""
    for _ in range(k):
        x, y, w, h = y, w - 1 - x, h, w
    return x, y


def register(thick, ref, fatten=True):
    """Best (quarter-turns, scale, x shift, y shift, score) laying one Floor's wall mask over the reference's.
    Stair cores, elevator shafts and outer columns repeat from Floor to Floor; that is what this locks onto."""
    import cv2
    P = 80
    fat = lambda m: ndi.binary_dilation(m, iterations=3) if fatten else m  # fattened, thin lines and thick bands compare alike
    soft = lambda m: cv2.GaussianBlur(cv2.resize(fat(m).astype(np.float32), None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA), (0, 0), 2)
    R = cv2.copyMakeBorder(soft(ref), P, P, P, P, cv2.BORDER_CONSTANT)
    best = (0, 1.0, 0.0, 0.0, -1.0)
    for k in range(4):
        T0 = soft(np.rot90(thick, k))
        for sc in np.arange(0.86, 1.16, 0.01):
            T = cv2.resize(T0, None, fx=sc, fy=sc, interpolation=cv2.INTER_LINEAR)
            if T.shape[0] > R.shape[0] or T.shape[1] > R.shape[1]:
                continue
            res = cv2.matchTemplate(R, T, cv2.TM_CCOEFF_NORMED)
            _, val, _, (mx, my) = cv2.minMaxLoc(res)
            if val > best[4]:
                best = (k, float(sc), 2.0 * (mx - P), 2.0 * (my - P), float(val))
    return best


def auto_geo(code, w, h, foot):
    """Place the frame on the map: fit the footprint's box to the OpenStreetMap footprint, turned so that
    plan-up points along the config's rough compass bearing, snapped to the Building's own wall direction."""
    import cv2, math
    b = CFG[code]
    ring = np.array(footprints()[code][1])
    lat0 = ring[:, 1].mean()
    kx, ky = 111320 * math.cos(math.radians(lat0)), 110574
    en = np.c_[(ring[:, 0] - ring[:, 0].mean()) * kx, (ring[:, 1] - lat0) * ky].astype(np.float32)
    (_, _), (_, _), ang = cv2.minAreaRect(en)  # direction of one side, in degrees
    side = math.degrees(math.atan2(math.cos(math.radians(ang)), math.sin(math.radians(ang))))  # as a compass bearing
    cands = [(90 - ang + 90 * i) % 360 for i in range(4)]
    beta = min(cands, key=lambda c: min(abs(c - b["up"]) % 360, 360 - abs(c - b["up"]) % 360))
    U = np.array([math.sin(math.radians(beta)), math.cos(math.radians(beta))])  # plan-up on the ground
    R = np.array([U[1], -U[0]])  # plan-right
    r, u = en @ R, en @ U
    world = lambda rr, uu: (ring[:, 0].mean() + (rr * R[0] + uu * U[0]) / kx, lat0 + (rr * R[1] + uu * U[1]) / ky)
    fx0, fy0, fx1, fy1 = foot
    b["crop"] = [0, 0, w, h]
    b["geo"] = [[fx0, fy0, *world(r.min(), u.max())], [fx1, fy0, *world(r.max(), u.max())]]
    print(f"  map fit: plan-up bearing {beta:.0f}, footprint {(r.max() - r.min()):.0f} x {(u.max() - u.min()):.0f} m on the map, "
          f"plan box ratio {(fx1 - fx0) / (fy1 - fy0):.2f} vs map {(r.max() - r.min()) / (u.max() - u.min()):.2f}")


def connectors(floors):
    """Elevators and stairs: label clusters that sit at the same spot on several Floors."""
    out = []
    for kind, tol in (("elevator", 20), ("stair", 30)):
        groups = []  # each: {"x","y","stops":{floor index: room}}
        for i, fl in enumerate(floors):
            pts = [r for r in fl.get("rooms", []) if r["kind"] == kind]
            merged = []  # several UP/DN labels mark one stair
            for r in pts:
                m = next((g for g in merged if abs(g["x"] - r["x"]) < tol and abs(g["y"] - r["y"]) < tol), None)
                if not m:
                    merged.append(r)
            for r in merged:
                g = next((g for g in groups if abs(g["x"] - r["x"]) < tol and abs(g["y"] - r["y"]) < tol and i not in g["stops"]), None)
                if not g:
                    g = {"x": r["x"], "y": r["y"], "stops": {}}
                    groups.append(g)
                g["stops"][i] = r
        for g in groups:
            if len(g["stops"]) < 2:
                continue
            name = "the elevator"
            if kind == "stair":
                names = [(abs(r["x"] - g["x"]) + abs(r["y"] - g["y"]), r["n"]) for fl in floors for r in fl.get("rooms", []) if r["kind"] == "stairname"]
                near = min(names, default=(999, ""))
                name = near[1].title() if near[0] < 160 else "the stairs"
            stops = {i: {"f": floors[i]["id"], "x": r["sx"], "y": r["sy"]} for i, r in g["stops"].items()}
            for i, fl in enumerate(floors):  # a named stair with no UP/DN label on a Floor still stops there
                if i not in stops and any(r["kind"] == "stairname" and r["n"].title() == name for r in fl.get("rooms", [])):
                    stops[i] = {"f": fl["id"], "x": round(g["x"]), "y": round(g["y"])}
            if kind == "elevator":  # a Floor with no elevator label at all: the label is missing, not the elevator
                for i, fl in enumerate(floors):
                    if i not in stops and fl.get("rooms") and not any(r["kind"] == "elevator" for r in fl["rooms"]):
                        stops[i] = {"f": fl["id"], "x": round(g["x"]), "y": round(g["y"])}
            out.append({"kind": kind, "name": name, "stops": [stops[i] for i in sorted(stops)]})
    return out


def to_geo(b):
    """Affine plan point -> lon/lat from two control points (similarity, plan y points down)."""
    import math
    (ax, ay, alon, alat), (bx, by, blon, blat) = b["geo"]
    kx, ky = 111320 * math.cos(math.radians(alat)), 110574
    e, n, dx, dy = (blon - alon) * kx, (blat - alat) * ky, bx - ax, by - ay
    # solve [e, n] = s * R * [dx, dy] with v = u rotated clockwise
    d = dx * dx + dy * dy
    p, q = (e * dx - n * dy) / d, (e * dy + n * dx) / d  # east = p*x + q*y ; north = q*x - p*y
    x0, y0 = b.get("crop", [0, 0])[:2]
    ax, ay = ax - x0, ay - y0
    return {"m": [p / kx, q / kx, alon - (p * ax + q * ay) / kx, q / ky, -p / ky, alat - (q * ax - p * ay) / ky],
            "bearing": round(math.degrees(math.atan2(-q, p)) % 360, 1), "metresPerPt": round(math.hypot(p, q), 4)}


def snap_points(code, floors, pts):
    """Hand-marked points (Entrances, Links) in page coordinates -> crop coordinates."""
    x0, y0 = CFG[code].get("crop", [0, 0])[:2]
    return [dict(p, x=p["x"] - x0, y=p["y"] - y0) for p in pts]


def main(code, debug=None):
    b = CFG[code]
    out = ROOT / "app/data" / code
    out.mkdir(parents=True, exist_ok=True)
    print(code)
    order = sorted(b["floors"], key=lambda f: f["id"] != b.get("ref"))  # the reference Floor sets the frame
    done = {f["id"]: floor(code, f, out, Path(debug) if debug else None) for f in order}
    floors = [done[f["id"]] for f in b["floors"]]
    crop = b.get("crop", [0, 0, 0, 0])
    pkg = {"code": code, "name": b["name"], "w": crop[2] - crop[0], "h": crop[3] - crop[1],
           "routable": any(f.get("routable") for f in b["floors"]), "floors": floors,
           "connectors": connectors(floors),
           "entrances": snap_points(code, floors, b.get("entrances", [])),
           "links": snap_points(code, floors, b.get("links", []))}
    if "geo" in b:
        pkg["geo"] = to_geo(b)
    for c in pkg["connectors"]:
        print("  ", c["kind"], c["name"], [s["f"] for s in c["stops"]])
    # package check: each grid is one connected area, so a Floor is reachable (and step-free) iff a connector stops there
    for kind, word in (("elevator", "no step-free access"), (None, "cut off from other Floors")):
        served = {s["f"] for c in pkg["connectors"] if kind in (None, c["kind"]) for s in c["stops"]} | {l["f"] for l in pkg["links"]}
        bad = [f["id"] for f in floors if f.get("rooms") and f["id"] not in served and len([g for g in floors if g.get("rooms")]) > 1]
        if bad:
            print(f"  CHECK: Floors {bad} {word}")
    (out / "building.json").write_text(json.dumps(pkg, separators=(",", ":")))


def campus():
    """Campus Map footprints from OpenStreetMap for every Building we know."""
    fp = footprints()
    feats = [{"type": "Feature", "geometry": {"type": "Polygon", "coordinates": [fp[c][1]]},
              "properties": {"code": c, "name": b["name"], "routable": any(f.get("routable") for f in b["floors"])}}
             for c, b in CFG.items() if c in fp]
    (ROOT / "app/data/campus.json").write_text(json.dumps({"type": "FeatureCollection", "features": feats}))
    print("campus:", len(feats), "buildings")


if __name__ == "__main__":
    if sys.argv[1] == "campus":
        campus()
    elif sys.argv[1] == "all":  # every Building that has no package yet
        [main(c) for c in CFG if not (ROOT / "app/data" / c / "building.json").exists()]
        campus()
    else:
        main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)
