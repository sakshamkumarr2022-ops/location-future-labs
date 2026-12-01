"""Self-check for the Test Session endpoints. Run: python3 tools/test_serve.py"""
import json, os, sys, tempfile, threading, urllib.error, urllib.request
from pathlib import Path

os.environ["RESULTS_KEY"] = "k"
sys.path.insert(0, str(Path(__file__).parent))
import serve

tmp = Path(tempfile.mkdtemp()) / "sessions.json"
srv = serve.make_server(0, serve.FileStore(tmp))
threading.Thread(target=srv.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{srv.server_address[1]}"


def call(path, body=None):
    req = urllib.request.Request(base + path, json.dumps(body).encode() if body is not None else None, {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, b""


s, out = call("/api/sessions", {"qr": "E7 main", "building": "E7", "from": "2416", "to": "5338", "stepFree": True, "extra": "x" * 9})
sid = json.loads(out)["id"]
assert s == 200 and len(sid) == 32
assert call(f"/api/sessions/{sid}/finish", {"rating": 6})[0] == 400, "rating above 5 refused"
assert call(f"/api/sessions/{sid}/finish", {"rating": "5"})[0] == 400, "rating must be a number"
assert call(f"/api/sessions/{'0' * 32}/finish", {"rating": 4})[0] == 404, "unknown session"
assert call(f"/api/sessions/{sid}/finish", {"rating": 4, "comment": "=cmd()\x07 clear " + "y" * 600})[0] == 200
assert call(f"/api/sessions/{sid}/finish", {"rating": 1})[0] == 404, "a session is rated once"
assert call("/api/results")[0] == 403 and call("/api/results?key=wrong")[0] == 403, "results need the key"
rows = json.loads(call("/api/results?key=k")[1])
r = rows[0]
assert len(rows) == 1 and r["rating"] == 4 and r["startedAt"] <= r["finishedAt"] and "minutes" in r and "extra" not in r
assert len(r["comment"]) == 500 and "\x07" not in r["comment"], "comment capped and cleaned"
csv_text = call("/api/results?key=k&format=csv")[1].decode()
assert "'=cmd()" in csv_text, "formula-looking comment neutralised in the spreadsheet file"
assert call("/api/sessions", {"x": "y" * 9000})[0] == 400, "oversized body refused"
assert call("/index.html")[0] == 200, "static files still served"
print("all server checks passed")
