#!/usr/bin/env python3
"""
Compact building data for fast web & mobile loading.

Splits each floor's walkable clearance grid out of `app/data/<CODE>/building.json`
into a per-floor binary varint-RLE file `app/data/<CODE>/grid-<floorId>.rle`
and removes the inline base64 `grid` field from `building.json`.

Original `building.json` files are the source of truth; running this script
verifies exact byte-for-byte round-trip fidelity of every grid.
"""

import base64
import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "app" / "data"


def encode_rle(raw: bytes) -> bytes:
    """Encode raw uint8 grid bytes as [varint(count), uint8(value)] pairs."""
    out = bytearray()
    if not raw:
        return bytes(out)

    def put_varint(n: int) -> None:
        while n >= 0x80:
            out.append((n & 0x7F) | 0x80)
            n >>= 7
        out.append(n)

    cur = raw[0]
    cnt = 1
    for b in raw[1:]:
        if b == cur:
            cnt += 1
        else:
            put_varint(cnt)
            out.append(cur)
            cur = b
            cnt = 1
    put_varint(cnt)
    out.append(cur)
    return bytes(out)


def decode_rle(encoded: bytes, expected_len: int) -> bytes:
    """Decode binary varint-RLE back to raw uint8 grid bytes."""
    out = bytearray(expected_len)
    pos = 0
    i = 0
    n = len(encoded)
    while i < n:
        cnt = 0
        shift = 0
        while True:
            b = encoded[i]
            i += 1
            cnt |= (b & 0x7F) << shift
            if not (b & 0x80):
                break
            shift += 7
        val = encoded[i]
        i += 1
        out[pos : pos + cnt] = bytes((val,)) * cnt
        pos += cnt
    if pos != expected_len:
        raise ValueError(f"Decoded length {pos} != expected {expected_len}")
    return bytes(out)


def compact_all() -> None:
    total_before = 0
    total_after = 0
    buildings_processed = 0

    for entry in sorted(DATA_DIR.iterdir()):
        if not entry.is_dir():
            continue
        bjson = entry / "building.json"
        if not bjson.is_file():
            continue

        orig_size = bjson.stat().st_size
        total_before += orig_size
        with bjson.open("r", encoding="utf-8") as f:
            pkg = json.load(f)

        changed = False
        new_grid_bytes = 0
        for fl in pkg.get("floors", []):
            fid = fl["id"]
            if "grid" in fl:
                raw = base64.b64decode(fl.pop("grid"))
                expected_len = fl["w"] * fl["h"]
                if len(raw) != expected_len:
                    raise ValueError(f"{entry.name} floor {fid}: {len(raw)} != {expected_len}")
                rle = encode_rle(raw)
                # Verify exact round-trip
                decoded = decode_rle(rle, expected_len)
                if decoded != raw:
                    raise AssertionError(f"Round-trip mismatch in {entry.name} floor {fid}")
                grid_name = f"grid-{fid}.rle"
                (entry / grid_name).write_bytes(rle)
                fl["gridFile"] = grid_name
                new_grid_bytes += len(rle)
                changed = True
            elif "gridFile" in fl:
                gp = entry / fl["gridFile"]
                if gp.is_file():
                    new_grid_bytes += gp.stat().st_size

        if changed:
            compact_json = json.dumps(pkg, separators=(",", ":"), ensure_ascii=False)
            bjson.write_text(compact_json, encoding="utf-8")
            buildings_processed += 1

        after_size = bjson.stat().st_size + new_grid_bytes
        total_after += after_size
        if changed:
            print(
                f"{entry.name}: building.json {orig_size/1024:.1f} KB -> "
                f"{bjson.stat().st_size/1024:.1f} KB (+ {new_grid_bytes/1024:.1f} KB split grids)"
            )

    print(
        f"\nDone: compacted {buildings_processed} buildings. "
        f"Total {total_before/1024/1024:.2f} MB -> {total_after/1024/1024:.2f} MB"
    )


if __name__ == "__main__":
    compact_all()
