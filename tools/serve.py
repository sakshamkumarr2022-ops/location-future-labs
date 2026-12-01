"""WayIn server: the app's static files, the Chat endpoint, and Test Session records.

Local:        python3 tools/serve.py [port]          (records go to data/sessions.json)
Google Cloud: runs in Cloud Run; records go to Firestore, the Chat uses Gemini on Vertex AI.

POST /api/chat                 {"messages": [{"role", "text"}]} -> the model's interpretation, or 503 (app falls back)
POST /api/sessions             {"qr", "building", "from", "to", "stepFree"} -> {"id"}; the start time is taken here
POST /api/sessions/<id>/finish {"rating": 1-5, "comment": "..."} -> {}; the finish time is taken here
GET  /api/results?key=...      every record as JSON (add &format=csv for a spreadsheet file)

Settings (environment or a .env file in the project root):
  RESULTS_KEY     secret for the results page; without it results are closed
  GEMINI_API_KEY  use the Gemini API with a key (local testing)
  On Cloud Run, GOOGLE_CLOUD_PROJECT is set and the service's own identity is used for Firestore and Vertex AI.
"""
import base64, csv, hmac, io, json, os, re, smtplib, sys, threading, time, urllib.parse, urllib.request, uuid
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from email.utils import formataddr
from functools import partial
from zoneinfo import ZoneInfo
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if (ROOT / ".env").exists():
    for line in (ROOT / ".env").read_text().splitlines():
        if "=" in line and not line.startswith("#"):
            os.environ.setdefault(*line.strip().split("=", 1))
PROJECT = os.environ.get("GOOGLE_CLOUD_PROJECT")
KEY = os.environ.get("GEMINI_API_KEY")
MODEL = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash")
VERTEX_LOCATION = os.environ.get("VERTEX_LOCATION", "global")
RESULTS_KEY = os.environ.get("RESULTS_KEY", "")
FIELDS = ["id", "qr", "building", "from", "to", "stepFree", "startedAt", "finishedAt", "minutes", "rating", "comment"]
BQ_PROJECT = os.environ.get("BQ_PROJECT") or PROJECT
BQ_DATASET = os.environ.get("BQ_DATASET", "floornav")
BQ_TABLE = os.environ.get("BQ_TABLE", "feedback")
BQ_SESSIONS_TABLE = os.environ.get("BQ_SESSIONS_TABLE", "sessions")
BQ_HELP_TABLE = os.environ.get("BQ_HELP_TABLE", "help_requests")
BQ_BUG_TABLE = os.environ.get("BQ_BUG_TABLE", "bug_reports")
BQ_REPORTS_TABLE = os.environ.get("BQ_REPORTS_TABLE", "issue_reports")
GCS_REPORT_BUCKET = os.environ.get("GCS_REPORT_BUCKET", "")
SUPPORT_EMAIL = os.environ.get("SUPPORT_EMAIL", "wayinsupport@gmail.com")
REPORT_CATEGORIES = {
    "incorrect_room_location", "missing_room", "incorrect_route", "inaccessible_route",
    "wrong_floor_info", "washroom_issue", "elevator_stair_issue", "closed_entrance",
    "missing_signage", "facility_issue", "other",
}
LOCATION_SOURCES = {"qr", "manual", "gps", "motion", "unknown"}
try:
    from google.cloud import bigquery as _bigquery
except ImportError:
    _bigquery = None
_bq_client = None
PROMPT = """You help people find their way inside University of Waterloo buildings.
Read the conversation and work out where the person is and where they want to go.
You never give directions yourself: a routing engine does that from your answer.
Reply with JSON only, with exactly these keys:
  "start": room number where the person is now, like "2416", or null
  "startBuilding": building code for the start if they said one, like "E7", or null
  "dest": room number they want to reach, or null
  "destBuilding": building code for the destination if they said one, or null
  "nearest": "washroom", "elevator" or "exit" if they want the nearest one instead of a room, else null
  "washroomType": for a washroom only: "M" men's, "W" women's, "N" all-gender or single-use; null if they did not say
  "stepFree": true if they need to avoid stairs (wheelchair, stroller, crutches, no stairs), false if they said stairs are fine, else null
  "outOfScope": true if they want to go somewhere outside the University of Waterloo campus, else false
  "reply": one short, plain, friendly sentence. If something is missing or unclear, ask for it
           (ask for a room number near them, or which room they want). If out of scope, say this
           app only covers buildings on the Waterloo campus. Otherwise confirm what you understood.
Carry forward anything stated earlier in the conversation. Never invent room numbers."""


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def clean(value, limit):
    """Text from a tester: a string, trimmed, control characters out, length capped."""
    return re.sub(r"[\x00-\x1f\x7f]", " ", str(value or ""))[:limit].strip()


class FileStore:
    """Test Session records in one local JSON file. For running on a laptop."""
    def __init__(self, path):
        self.path, self.lock = path, threading.Lock()
        path.parent.mkdir(exist_ok=True)

    def _load(self):
        return json.loads(self.path.read_text()) if self.path.exists() else {}

    def start(self, rec):
        with self.lock:
            data = self._load(); data[rec["id"]] = rec; self.path.write_text(json.dumps(data, indent=1))

    def finish(self, sid, fields):
        with self.lock:
            data = self._load()
            if sid not in data or data[sid].get("finishedAt"):
                return False  # unknown, or already rated: a record is finished once
            data[sid].update(fields); self.path.write_text(json.dumps(data, indent=1))
            return True

    def all(self):
        with self.lock:
            return sorted(self._load().values(), key=lambda r: r["startedAt"])


class BigQueryStore:
    """Test Session records in BigQuery (append-only start + finish rows combined by id)."""
    def __init__(self, project=BQ_PROJECT, dataset=BQ_DATASET, table=BQ_SESSIONS_TABLE):
        if not (_bigquery and project):
            raise RuntimeError("BigQuery is not configured")
        self.client = _bigquery.Client(project=project)
        self.table_id = f"{project}.{dataset}.{table}"

    def start(self, rec):
        row = {
            "id": rec["id"],
            "qr": rec["qr"],
            "building": rec["building"],
            "from": rec["from"],
            "to": rec["to"],
            "stepFree": bool(rec["stepFree"]),
            "startedAt": rec["startedAt"],
            "finishedAt": None,
            "minutes": None,
            "rating": None,
            "comment": "",
        }
        errors = self.client.insert_rows_json(self.table_id, [row])
        if errors:
            raise RuntimeError(f"BigQuery insert error: {errors}")

    def finish(self, sid, fields):
        q = f"SELECT startedAt, finishedAt FROM `{self.table_id}` WHERE id = @sid"
        cfg = _bigquery.QueryJobConfig(
            query_parameters=[_bigquery.ScalarQueryParameter("sid", "STRING", sid)]
        )
        rows = list(self.client.query(q, job_config=cfg).result())
        if not rows or any(r["finishedAt"] is not None for r in rows):
            return False
        started_at = next((r["startedAt"] for r in rows if r["startedAt"] is not None), None)
        minutes = None
        if started_at is not None and fields.get("finishedAt"):
            finished_dt = datetime.fromisoformat(fields["finishedAt"])
            if started_at.tzinfo is None:
                started_at = started_at.replace(tzinfo=timezone.utc)
            minutes = round((finished_dt - started_at).total_seconds() / 60, 1)
        row = {
            "id": sid,
            "finishedAt": fields["finishedAt"],
            "minutes": minutes,
            "rating": fields["rating"],
            "comment": fields["comment"],
        }
        errors = self.client.insert_rows_json(self.table_id, [row])
        if errors:
            raise RuntimeError(f"BigQuery finish insert error: {errors}")
        return True

    def all(self):
        q = f"""
            SELECT
              id,
              ANY_VALUE(qr) AS qr,
              ANY_VALUE(building) AS building,
              ANY_VALUE(`from`) AS `from`,
              ANY_VALUE(`to`) AS `to`,
              LOGICAL_OR(stepFree) AS stepFree,
              MIN(startedAt) AS startedAt,
              MAX(finishedAt) AS finishedAt,
              MAX(minutes) AS minutes,
              MAX(rating) AS rating,
              MAX(NULLIF(comment, '')) AS comment
            FROM `{self.table_id}`
            GROUP BY id
            ORDER BY startedAt ASC
        """
        out = []
        for r in self.client.query(q).result():
            s_at = r["startedAt"]
            f_at = r["finishedAt"]
            out.append({
                "id": r["id"],
                "qr": r["qr"] or "",
                "building": r["building"] or "",
                "from": r["from"] or "",
                "to": r["to"] or "",
                "stepFree": bool(r["stepFree"]),
                "startedAt": s_at.astimezone(timezone.utc).isoformat(timespec="seconds") if s_at else None,
                "finishedAt": f_at.astimezone(timezone.utc).isoformat(timespec="seconds") if f_at else None,
                "minutes": r["minutes"],
                "rating": r["rating"],
                "comment": r["comment"] or "",
            })
        return out


def ask_model(contents):
    """The Chat model's JSON answer, via a Gemini key if one is set, else Vertex AI with the service's identity."""
    body = {"systemInstruction": {"parts": [{"text": PROMPT}]}, "contents": contents,
            "generationConfig": {"responseMimeType": "application/json", "temperature": 0}}
    if KEY:
        url, auth = f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent", {"x-goog-api-key": KEY}
    else:
        import google.auth, google.auth.transport.requests
        creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        creds.refresh(google.auth.transport.requests.Request())
        host = "aiplatform.googleapis.com" if VERTEX_LOCATION == "global" else f"{VERTEX_LOCATION}-aiplatform.googleapis.com"
        url = f"https://{host}/v1/projects/{PROJECT}/locations/{VERTEX_LOCATION}/publishers/google/models/{MODEL}:generateContent"
        auth = {"Authorization": "Bearer " + creds.token}
    req = urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json", **auth})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(json.load(r)["candidates"][0]["content"]["parts"][0]["text"])  # must be valid JSON before it reaches the app


class Handler(SimpleHTTPRequestHandler):
    store = None

    def end_headers(self):  # a prototype changes often: never serve a stale page from the browser cache
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def reply(self, obj, status=200, kind="application/json", extra=()):
        out = obj if isinstance(obj, bytes) else json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(out)))
        for k, v in extra:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(out)

    def body(self, max_bytes=8000):
        n = int(self.headers.get("Content-Length", 0))
        if not 0 < n <= max_bytes:
            raise ValueError("body size")
        data = json.loads(self.rfile.read(n))
        if not isinstance(data, dict):
            raise ValueError("not an object")
        return data

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if not os.environ.get("K_SERVICE"):
            m_img = re.fullmatch(r"/api/reports/uploads/([0-9a-f]{32}\.(?:png|jpg|webp))", url.path)
            if m_img:
                p = ROOT / "data/report_uploads" / m_img.group(1)
                if not p.exists():
                    return self.send_error(404)
                ext = p.suffix.lower()
                mime = "image/png" if ext == ".png" else "image/webp" if ext == ".webp" else "image/jpeg"
                return self.reply(p.read_bytes(), kind=mime)
        if url.path == "/api/reports":
            return self._handle_list_reports(urllib.parse.parse_qs(url.query))
        if url.path != "/api/results":
            return super().do_GET()
        q = urllib.parse.parse_qs(url.query)
        if not RESULTS_KEY or not hmac.compare_digest(q.get("key", [""])[0], RESULTS_KEY):
            return self.send_error(403)
        rows = self.store.all()
        for r in rows:  # minutes from start to finish, for finished sessions
            if r.get("finishedAt"):
                r["minutes"] = round((datetime.fromisoformat(r["finishedAt"]) - datetime.fromisoformat(r["startedAt"])).total_seconds() / 60, 1)
        if q.get("format") == ["csv"]:
            buf = io.StringIO()
            w = csv.DictWriter(buf, FIELDS, extrasaction="ignore")
            w.writeheader()
            # a comment starting with = + - @ would run as a formula in a spreadsheet: neutralise it
            w.writerows({k: ("'" + v if isinstance(v, str) and v[:1] in "=+-@" else v) for k, v in r.items()} for r in rows)
            return self.reply(buf.getvalue().encode(), kind="text/csv; charset=utf-8", extra=[("Content-Disposition", 'attachment; filename="wayfinding-test-sessions.csv"')])
        self.reply(rows)

    def do_POST(self):
        if self.path == "/api/feedback":  # feedback popup -> BigQuery
            return self._handle_feedback()
        if self.path == "/api/help":
            return self._handle_help()
        if self.path == "/api/bug":
            return self._handle_bug()
        if self.path == "/api/reports":
            return self._handle_create_report()
        m_vote = re.fullmatch(r"/api/reports/([0-9a-f]{32})/vote", self.path)
        if m_vote:
            return self._handle_vote_report(m_vote.group(1))
        try:
            data = self.body()
            if self.path == "/api/chat":
                contents = [{"role": "model" if m["role"] == "assistant" else "user", "parts": [{"text": str(m["text"])[:500]}]} for m in data["messages"][-20:]]
                if not (KEY or PROJECT):
                    return self.send_error(503, "no model configured")
                try:
                    return self.reply(ask_model(contents))
                except Exception as e:  # any model failure -> the app's stand-in takes over
                    print("chat model error:", type(e).__name__, e, file=sys.stderr)
                    return self.send_error(502)
            if self.path == "/api/sessions":
                rec = {"id": uuid.uuid4().hex, "qr": clean(data.get("qr"), 60), "building": clean(data.get("building"), 12),
                       "from": clean(data.get("from"), 60), "to": clean(data.get("to"), 60), "stepFree": bool(data.get("stepFree")),
                       "startedAt": now(), "finishedAt": None, "rating": None, "comment": ""}
                self.store.start(rec)
                return self.reply({"id": rec["id"]})
            m = re.fullmatch(r"/api/sessions/([0-9a-f]{32})/finish", self.path)
            if m:
                rating = data.get("rating")
                if not isinstance(rating, int) or isinstance(rating, bool) or not 1 <= rating <= 5:
                    return self.send_error(400, "rating must be 1 to 5")
                ok = self.store.finish(m.group(1), {"finishedAt": now(), "rating": rating, "comment": clean(data.get("comment"), 500)})
                return self.reply({}) if ok else self.send_error(404)
        except (ValueError, KeyError, TypeError):
            return self.send_error(400)
        self.send_error(404)

    def _handle_feedback(self):
        global _bq_client
        try:
            n = int(self.headers.get("Content-Length", 0))
            if not 0 < n <= 4000:
                return self.send_error(413)
            data = json.loads(self.rfile.read(n))
            rating = int(data["rating"])
            if not 1 <= rating <= 5:
                raise ValueError("rating out of range")
            text = str(data.get("feedbackText") or "").strip()[:500]
            building = data.get("building")
            row = {
                "rating": rating,
                "feedback_text": text,
                "submitted_at": str(data.get("timestamp") or datetime.now(timezone.utc).isoformat()),
                "building": str(building)[:16] if building else None,
                "used_ai": bool(data.get("usedAI", False)),
                "used_directions": bool(data.get("usedDirections", False)),
            }
        except (ValueError, KeyError, TypeError):
            return self.send_error(400)
        if not (_bigquery and BQ_PROJECT):
            return self.send_error(503, "BigQuery not configured")
        try:
            if _bq_client is None:
                _bq_client = _bigquery.Client(project=BQ_PROJECT)
            table_id = f"{BQ_PROJECT}.{BQ_DATASET}.{BQ_TABLE}"
            errors = _bq_client.insert_rows_json(table_id, [row])
            if errors:
                print("bigquery insert error:", errors, file=sys.stderr)
                return self.send_error(502)
        except Exception as e:
            print("bigquery error:", type(e).__name__, file=sys.stderr)
            return self.send_error(502)
        out = json.dumps({"ok": True}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    _rate_lock = threading.Lock()
    _rate_hits = {}
    _local_lock = threading.Lock()

    def _client_ip(self):
        fwd = self.headers.get("X-Forwarded-For", "")
        return fwd.split(",")[0].strip() if fwd else self.client_address[0]

    def _check_rate_limit(self, endpoint, limit=5, window=600):
        now_ts = time.monotonic()
        key = (self._client_ip(), endpoint)
        with self._rate_lock:
            hits = [t for t in self._rate_hits.get(key, []) if now_ts - t < window]
            if len(hits) >= limit:
                self._rate_hits[key] = hits
                return False
            hits.append(now_ts)
            self._rate_hits[key] = hits
            return True

    def _save_support_row(self, bq_table, local_name, row):
        global _bq_client
        if os.environ.get("K_SERVICE"):
            if not (_bigquery and BQ_PROJECT):
                self.send_error(503, "BigQuery not configured")
                return False
            try:
                if _bq_client is None:
                    _bq_client = _bigquery.Client(project=BQ_PROJECT)
                table_id = f"{BQ_PROJECT}.{BQ_DATASET}.{bq_table}"
                errors = _bq_client.insert_rows_json(table_id, [row])
                if errors:
                    print("bigquery insert error:", errors, file=sys.stderr)
                    self.send_error(502)
                    return False
            except Exception as e:
                print("bigquery error:", type(e).__name__, file=sys.stderr)
                self.send_error(502)
                return False
        else:
            path = ROOT / "data" / local_name
            path.parent.mkdir(exist_ok=True)
            with self._local_lock:
                items = json.loads(path.read_text()) if path.exists() else []
                items.append(row)
                path.write_text(json.dumps(items, indent=1))
        self.reply({"ok": True})
        return True

    def _send_support_emails_bg(self, subject_a, body_a, user_email=None):
        pw = os.environ.get("GMAIL_APP_PASSWORD", "").strip()
        if not pw or not SUPPORT_EMAIL:
            return
        safe_email = re.sub(r"[\r\n]", "", user_email or "").strip()

        def worker():
            try:
                msg_a = EmailMessage()
                msg_a["From"] = SUPPORT_EMAIL
                msg_a["To"] = SUPPORT_EMAIL
                msg_a["Subject"] = re.sub(r"[\r\n]", " ", subject_a).strip()
                if safe_email:
                    msg_a["Reply-To"] = safe_email
                msg_a.set_content(body_a)

                with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=15) as smtp:
                    smtp.login(SUPPORT_EMAIL, pw)
                    smtp.send_message(msg_a)
                    if safe_email:
                        msg_b = EmailMessage()
                        msg_b["From"] = formataddr(("WayIn Support", SUPPORT_EMAIL))
                        msg_b["To"] = safe_email
                        msg_b["Subject"] = "We've received your message | WayIn Support"
                        msg_b.set_content(
                            "Hello,\n\n"
                            "Thank you for contacting WayIn Support. This is an automated confirmation that we have received your message.\n\n"
                            "Our team will review your request and respond within 1\u20132 business days.\n\n"
                            "Please do not reply to this email, as this inbox does not monitor automated messages. If you have additional details to share, please submit another message using the Help button in the WayIn app.\n\n"
                            "Kind regards,\n"
                            "The WayIn Team\n"
                            "University of Waterloo Futures Lab\n"
                        )
                        smtp.send_message(msg_b)
            except Exception as e:
                print("help email error:", type(e).__name__, e, file=sys.stderr)

        threading.Thread(target=worker, daemon=True).start()

    @staticmethod
    def _toronto_now():
        try:
            tz = ZoneInfo("America/Toronto")
        except Exception:
            tz = timezone(timedelta(hours=-5))
        return datetime.now(tz).strftime("%Y-%m-%d %I:%M:%S %p %Z")

    def _handle_help(self):
        if not self._check_rate_limit("/api/help"):
            return self.send_error(429, "Too many requests")
        try:
            data = self.body()
            help_type = clean(data.get("type") or "other", 20).lower()
            if help_type not in ("complaint", "other"):
                return self.send_error(400, "Invalid type")
            email = clean(data.get("email"), 254)
            message = str(data.get("message") or "").strip()
            if not email or not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
                return self.send_error(400, "Invalid email")
            if not message or len(message) > 2000:
                return self.send_error(400, "Invalid message")
            row = {
                "id": uuid.uuid4().hex,
                "created_at": now(),
                "type": help_type,
                "email": email,
                "message": message,
                "building": clean(data.get("building"), 16) or None,
                "page_url": clean(data.get("page_url"), 500) or None,
                "user_agent": clean(data.get("user_agent"), 300) or None,
            }
        except (ValueError, KeyError, TypeError):
            return self.send_error(400)
        if self._save_support_row(BQ_HELP_TABLE, "help_requests.json", row):
            tag = "[Complaint]" if help_type == "complaint" else "[Other]"
            safe_email = re.sub(r"[\r\n]", "", email).strip()
            body = (
                f"Type: {help_type}\n"
                f"Message:\n{row['message']}\n\n"
                f"User email: {safe_email}\n"
                f"Building: {row.get('building') or 'N/A'}\n"
                f"Page URL: {row.get('page_url') or 'N/A'}\n"
                f"Time (Toronto): {self._toronto_now()}\n"
                f"Row ID: {row['id']}\n"
            )
            self._send_support_emails_bg(f"{tag} New message from {safe_email}", body, safe_email)

    def _handle_bug(self):
        if not self._check_rate_limit("/api/bug"):
            return self.send_error(429, "Too many requests")
        try:
            data = self.body()
            description = str(data.get("description") or "").strip()
            if len(description) > 2000:
                return self.send_error(400, "Description too long")
            email = clean(data.get("email"), 254)
            if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
                return self.send_error(400, "Invalid email")
            ts = str(data.get("timestamp") or "").strip() or now()
            row = {
                "id": uuid.uuid4().hex,
                "created_at": ts,
                "description": description,
                "email": email or None,
                "building": clean(data.get("building"), 16) or None,
                "floor": clean(data.get("floor"), 16) or None,
                "route_from": clean(data.get("route_from"), 80) or None,
                "route_to": clean(data.get("route_to"), 80) or None,
                "qr_label": clean(data.get("qr_label"), 80) or None,
                "page_url": clean(data.get("page_url"), 500) or None,
                "user_agent": clean(data.get("user_agent"), 300) or None,
                "screen": clean(data.get("screen"), 32) or None,
            }
        except (ValueError, KeyError, TypeError):
            return self.send_error(400)
        if self._save_support_row(BQ_BUG_TABLE, "bug_reports.json", row):
            body = (
                f"Description:\n{row['description'] or '(none)'}\n\n"
                f"User email: {email or 'Not provided'}\n"
                f"Building: {row.get('building') or 'N/A'}\n"
                f"Floor: {row.get('floor') or 'N/A'}\n"
                f"Route: {row.get('route_from') or 'N/A'} -> {row.get('route_to') or 'N/A'}\n"
                f"QR label: {row.get('qr_label') or 'N/A'}\n"
                f"Screen: {row.get('screen') or 'N/A'}\n"
                f"Page URL: {row.get('page_url') or 'N/A'}\n"
                f"User agent: {row.get('user_agent') or 'N/A'}\n"
                f"Time (Toronto): {self._toronto_now()}\n"
                f"Row ID: {row['id']}\n"
            )
            self._send_support_emails_bg("[Bug] New report", body, email or None)

    def _save_report_image(self, report_id, data_url):
        if not data_url:
            return None
        m = re.fullmatch(r"data:image/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)", str(data_url))
        if not m:
            raise ValueError("invalid image format")
        raw = base64.b64decode(m.group(2), validate=True)
        if not 0 < len(raw) <= 5 * 1024 * 1024:
            raise ValueError("image too large")
        if raw.startswith(b"\x89PNG\r\n\x1a\n"):
            ext, mime = "png", "image/png"
        elif raw.startswith(b"\xff\xd8\xff"):
            ext, mime = "jpg", "image/jpeg"
        elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
            ext, mime = "webp", "image/webp"
        else:
            raise ValueError("unsupported image bytes")

        obj_name = f"{report_id}.{ext}"
        if os.environ.get("K_SERVICE"):
            if not GCS_REPORT_BUCKET:
                print("report image skipped: GCS_REPORT_BUCKET not configured", file=sys.stderr)
                return None
            import google.auth, google.auth.transport.requests
            creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/devstorage.read_write"])
            creds.refresh(google.auth.transport.requests.Request())
            upload_url = f"https://storage.googleapis.com/upload/storage/v1/b/{urllib.parse.quote(GCS_REPORT_BUCKET)}/o?uploadType=media&name={urllib.parse.quote('report_uploads/' + obj_name)}"
            req = urllib.request.Request(upload_url, data=raw, method="POST", headers={"Authorization": "Bearer " + creds.token, "Content-Type": mime})
            with urllib.request.urlopen(req, timeout=15) as r:
                if r.status >= 300:
                    raise RuntimeError("GCS upload failed")
            return f"gs://{GCS_REPORT_BUCKET}/report_uploads/{obj_name}"

        up_dir = ROOT / "data/report_uploads"
        up_dir.mkdir(parents=True, exist_ok=True)
        (up_dir / obj_name).write_bytes(raw)
        return f"/api/reports/uploads/{obj_name}"

    _live_reports_mem = []
    REPORT_TTL_SECONDS = 7200  # 2 hours

    @classmethod
    def _is_report_active(cls, item, now_dt=None):
        if item.get("status") == "resolved":
            return False
        if item.get("coord_x") is None or item.get("coord_y") is None or not item.get("building_id"):
            return False
        now_dt = now_dt or datetime.now(timezone.utc)
        try:
            c_dt = datetime.fromisoformat(str(item.get("created_at") or "").replace("Z", "+00:00"))
            if c_dt.tzinfo is None:
                c_dt = c_dt.replace(tzinfo=timezone.utc)
            return 0 <= (now_dt - c_dt).total_seconds() < cls.REPORT_TTL_SECONDS
        except Exception:
            return False

    @classmethod
    def _public_report(cls, item):
        try:
            c_dt = datetime.fromisoformat(str(item.get("created_at") or "").replace("Z", "+00:00"))
            if c_dt.tzinfo is None:
                c_dt = c_dt.replace(tzinfo=timezone.utc)
            exp = (c_dt + timedelta(seconds=cls.REPORT_TTL_SECONDS)).isoformat(timespec="seconds")
        except Exception:
            exp = None
        return {
            "report_id": item.get("report_id"),
            "category": item.get("category"),
            "category_group": item.get("category_group"),
            "blocks_navigation": bool(item.get("blocks_navigation", False)),
            "building_id": item.get("building_id"),
            "floor_id": item.get("floor_id"),
            "room_id": item.get("room_id"),
            "coord_x": item.get("coord_x"),
            "coord_y": item.get("coord_y"),
            "lng": item.get("lng"),
            "lat": item.get("lat"),
            "created_at": item.get("created_at"),
            "expires_at": exp,
            "confirmations": int(item.get("confirmations") or 0),
            "dismissals": int(item.get("dismissals") or 0),
            "last_verified_at": item.get("last_verified_at"),
        }

    def _load_live_reports_locked(self):
        if os.environ.get("K_SERVICE"):
            return self._live_reports_mem
        path = ROOT / "data/issue_reports.json"
        return json.loads(path.read_text()) if path.exists() else []

    def _save_live_reports_locked(self, items):
        if os.environ.get("K_SERVICE"):
            Handler._live_reports_mem = items[-300:]
            return
        path = ROOT / "data/issue_reports.json"
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(items, indent=1))

    def _handle_list_reports(self, query):
        want_bldg = (query.get("building") or [""])[0].strip().upper()
        now_dt = datetime.now(timezone.utc)
        with self._local_lock:
            items = self._load_live_reports_locked()
            active = [
                self._public_report(it)
                for it in items
                if self._is_report_active(it, now_dt)
                and (not want_bldg or str(it.get("building_id") or "").upper() == want_bldg)
            ]
        return self.reply({"reports": active})

    _voted_reports = set()

    def _handle_vote_report(self, report_id):
        if not self._check_rate_limit("/api/reports/vote", limit=20, window=600):
            return self.send_error(429, "Too many requests")
        try:
            data = self.body(max_bytes=1024)
            vote = clean(data.get("vote"), 24)
            if vote not in ("still_there", "not_there"):
                return self.send_error(400, "Invalid vote")
            voter_id = clean(data.get("voter_id"), 64)
        except (ValueError, KeyError, TypeError):
            return self.send_error(400)

        ip = self._client_ip()
        vote_key_ip = (ip, report_id)
        vote_key_sess = (voter_id, report_id) if voter_id else None
        now_dt = datetime.now(timezone.utc)
        with self._local_lock:
            if vote_key_ip in self._voted_reports or (vote_key_sess and vote_key_sess in self._voted_reports):
                return self.reply({"ok": False, "error": "Already voted"}, status=409)
            items = self._load_live_reports_locked()
            target = next((it for it in items if it.get("report_id") == report_id), None)
            if not target or not self._is_report_active(target, now_dt):
                return self.send_error(404, "Report expired or not found")
            if vote == "still_there":
                target["confirmations"] = int(target.get("confirmations") or 0) + 1
                target["last_verified_at"] = now()
            else:
                target["dismissals"] = int(target.get("dismissals") or 0) + 1
                if target["dismissals"] >= max(1, int(target.get("confirmations") or 0)):
                    target["status"] = "resolved"
            self._save_live_reports_locked(items)
            self._voted_reports.add(vote_key_ip)
            if vote_key_sess:
                self._voted_reports.add(vote_key_sess)
            active = self._is_report_active(target, now_dt)
            pub = self._public_report(target)
        return self.reply({"ok": True, "active": active, "resolved": not active, "report": pub})

    def _handle_create_report(self):
        if not self._check_rate_limit("/api/reports", limit=10, window=600):
            return self.send_error(429, "Too many requests")
        try:
            data = self.body(max_bytes=8_000_000)
            category = clean(data.get("category"), 48)
            if category not in REPORT_CATEGORIES:
                return self.send_error(400, "Invalid category")
            description = str(data.get("description") or "").strip()
            if len(description) > 1000:
                return self.send_error(400, "Description too long")
            loc_src = clean(data.get("location_source") or "unknown", 16)
            if loc_src not in LOCATION_SOURCES:
                loc_src = "unknown"
            report_id = uuid.uuid4().hex
            image_url = self._save_report_image(report_id, data.get("image_data"))
            def opt_float(v):
                return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None
            route_info = data.get("route_info")
            row = {
                "report_id": report_id,
                "category": category,
                "category_group": clean(data.get("category_group"), 32) or None,
                "description": description,
                "blocks_navigation": bool(data.get("blocks_navigation", False)),
                "building_id": clean(data.get("building_id"), 16) or None,
                "floor_id": clean(data.get("floor_id"), 16) or None,
                "room_id": clean(data.get("room_id"), 60) or None,
                "coord_x": opt_float(data.get("coord_x")),
                "coord_y": opt_float(data.get("coord_y")),
                "lng": opt_float(data.get("lng")),
                "lat": opt_float(data.get("lat")),
                "location_source": loc_src,
                "destination": clean(data.get("destination"), 80) or None,
                "route_info": json.dumps(route_info)[:500] if isinstance(route_info, dict) else None,
                "image_url": image_url,
                "app_version": clean(data.get("app_version"), 32) or None,
                "created_at": now(),
                "status": "new",
            }
        except (ValueError, KeyError, TypeError) as e:
            return self.send_error(400, str(e))
        except Exception as e:
            print("report upload error:", type(e).__name__, e, file=sys.stderr)
            return self.send_error(502)

        live_row = {**row, "confirmations": 0, "dismissals": 0, "last_verified_at": row["created_at"]}
        if os.environ.get("K_SERVICE"):
            global _bq_client
            with self._local_lock:
                self._live_reports_mem.append(live_row)
                if len(self._live_reports_mem) > 300:
                    self._live_reports_mem = self._live_reports_mem[-300:]
            if not (_bigquery and BQ_PROJECT):
                return self.send_error(503, "BigQuery not configured")
            try:
                if _bq_client is None:
                    _bq_client = _bigquery.Client(project=BQ_PROJECT)
                errors = _bq_client.insert_rows_json(f"{BQ_PROJECT}.{BQ_DATASET}.{BQ_REPORTS_TABLE}", [row])
                if errors:
                    print("bigquery report insert error:", errors, file=sys.stderr)
                    return self.send_error(502)
            except Exception as e:
                print("bigquery report error:", type(e).__name__, file=sys.stderr)
                return self.send_error(502)
        else:
            with self._local_lock:
                items = self._load_live_reports_locked()
                items.append(live_row)
                self._save_live_reports_locked(items)
        self.reply({"ok": True, "report_id": report_id, "status": "new", "image_url": image_url, "report": self._public_report(live_row)})


def make_server(port, store, host="127.0.0.1"):
    Handler.store = store
    return ThreadingHTTPServer((host, port), partial(Handler, directory=str(ROOT / "app")))


if __name__ == "__main__":
    # shortcut: Python's built-in server, fine for a test with tens of people; move to a production server before a wide launch
    port = int(os.environ.get("PORT") or (sys.argv[1] if len(sys.argv) > 1 else 8130))
    cloud = bool(os.environ.get("K_SERVICE"))  # set by Cloud Run
    store = BigQueryStore() if cloud else FileStore(ROOT / "data/sessions.json")
    print(f"WayIn on port {port} | records: {'BigQuery' if cloud else 'data/sessions.json'} | "
          f"chat: {'Gemini key' if KEY else 'Vertex AI' if PROJECT else 'stand-in'} | results: {'on' if RESULTS_KEY else 'closed (no RESULTS_KEY)'}")
    make_server(port, store, "0.0.0.0" if cloud else "127.0.0.1").serve_forever()
