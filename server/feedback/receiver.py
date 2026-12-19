#!/usr/bin/env python3
"""Flash home-server receiver. Stdlib only.

POST /flash-feedback  JSON {"message": str, "version": str, "os": str}
  Optional replyContact: {"channel": "email" | "discord" | "telegram", "handle": str}.
  Each accepted message is written as one markdown file in INBOX_DIR.
  Optional logs: str, last 12000 chars kept, written as an indented block.
  Guards: 96 KB body cap, 2000 char message cap, per-IP and global rate limits.

POST /flash-clips     raw MP4 body
  Stores the clip under a random id and answers 201 with
  {"id", "path", "expiresAt"}. Guards: size cap per clip, a cap on total
  storage, per-IP and global rate limits, and the body must start like an MP4.
GET|HEAD /c/<id>.mp4  serves the clip, with Range support so players can seek.
  A clip older than CLIP_TTL_SECONDS is deleted and answers 404.

POST /flash-game-reports  JSON {"exe": str, "productName": str, "vote": str}
  Sent only by installs that turned on "Help improve game detection", after
  the user answered Yes to "Is this a game?". exe is a bare file name,
  productName comes from that file's version info, vote is a sha256 of a
  secret kept on the user's machine and the file name: the same install gets
  the same token for the same program, a different one for every other
  program. Nothing here can be linked to a person, and the address is used
  only for the in-memory rate limit, never stored.
  Votes are counted per program in GAMES_DIR/votes.json. Once a program has
  GAME_MIN_INSTALLS distinct votes it is listed in GAMES_DIR/to-review.md.
  Nothing is added to Flash automatically; the list is for a person to check.

Nothing from the client is trusted: fields are length-capped and stripped of
control characters, and file names are generated server-side.
"""
import hmac
import json
import os
import re
import secrets
import threading
import time
import unicodedata
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

INBOX_DIR = os.environ.get("INBOX_DIR", "/data/inbox")
CLIPS_DIR = os.environ.get("CLIPS_DIR", "/data/clips")
PORT = int(os.environ.get("PORT", "8796"))
MAX_BODY = 96 * 1024
MAX_MESSAGE = 2000
MAX_LOGS = 12000
MAX_CONTACT_HANDLE = 254
PER_IP_PER_HOUR = 5
GLOBAL_PER_HOUR = 100
PATH = "/flash-feedback"
PROXY_KEY = os.environ.get("PROXY_KEY", "")

CLIP_PATH = "/flash-clips"
MAX_CLIP_BYTES = int(os.environ.get("MAX_CLIP_BYTES", str(100 * 1024 * 1024)))
MAX_STORE_BYTES = int(os.environ.get("MAX_STORE_BYTES", str(20 * 1024 * 1024 * 1024)))
CLIP_TTL_SECONDS = int(os.environ.get("CLIP_TTL_SECONDS", str(7 * 24 * 3600)))
CLIP_PER_IP_PER_HOUR = int(os.environ.get("CLIP_PER_IP_PER_HOUR", "10"))
CLIP_GLOBAL_PER_HOUR = int(os.environ.get("CLIP_GLOBAL_PER_HOUR", "60"))
CLEANUP_EVERY_SECONDS = 600
MAX_INFLIGHT_UPLOADS = int(os.environ.get("MAX_INFLIGHT_UPLOADS", "4"))
UPLOAD_DEADLINE_SECONDS = int(os.environ.get("UPLOAD_DEADLINE_SECONDS", "600"))
uploads_slots = threading.BoundedSemaphore(MAX_INFLIGHT_UPLOADS)
# One upload at a time per client address.
active_ips = set()
active_lock = threading.Lock()
CLIP_NAME = re.compile(r"^[A-Za-z0-9_-]{12}\.mp4$")
CLIP_URL = re.compile(r"^/c/([A-Za-z0-9_-]{12}\.mp4)$")
CHUNK = 1024 * 1024

CTRL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

GAME_PATH = "/flash-game-reports"
GAMES_DIR = os.environ.get("GAMES_DIR", os.path.join(INBOX_DIR, "games"))
GAME_MIN_INSTALLS = int(os.environ.get("GAME_MIN_INSTALLS", "3"))
GAME_PER_IP_PER_HOUR = int(os.environ.get("GAME_PER_IP_PER_HOUR", "30"))
GAME_GLOBAL_PER_HOUR = int(os.environ.get("GAME_GLOBAL_PER_HOUR", "600"))
MAX_GAME_BODY = 512
MAX_GAME_EXE = 80
MAX_GAME_PRODUCT = 100
# Bounds on what the vote file can grow to: programs tracked, and votes kept per
# program (counting past this changes nothing about whether it gets reviewed).
MAX_GAMES_TRACKED = int(os.environ.get("MAX_GAMES_TRACKED", "5000"))
MAX_VOTES_PER_GAME = 50
MAX_PRODUCTS_PER_GAME = 5
GAME_EXE = re.compile(r"^[^\\/:*?\"<>|]+\.exe$", re.IGNORECASE)
GAME_VOTE = re.compile(r"^[0-9a-f]{64}$")


class RateLimiter:
    def __init__(self, per_ip, total):
        self.per_ip = per_ip
        self.total = total
        self.by_ip = defaultdict(deque)
        self.all = deque()
        self.lock = threading.Lock()

    def allow(self, ip):
        now = time.time()
        with self.lock:
            for q in (self.by_ip[ip], self.all):
                while q and now - q[0] > 3600:
                    q.popleft()
            # Forget addresses with no recent hits so the table cannot grow
            # without bound.
            for stale in [k for k, q in self.by_ip.items() if not q and k != ip]:
                del self.by_ip[stale]
            if len(self.by_ip[ip]) >= self.per_ip or len(self.all) >= self.total:
                return False
            self.by_ip[ip].append(now)
            self.all.append(now)
            return True


# Bytes promised to uploads still in flight, so two large uploads that start
# together cannot both pass a cap that only one of them fits under.
reserved = 0
reserved_lock = threading.Lock()


def reserve(length):
    global reserved
    with reserved_lock:
        if store_bytes() + reserved + length > MAX_STORE_BYTES:
            return False
        reserved += length
        return True


def release(length):
    global reserved
    with reserved_lock:
        reserved -= length


feedback_limit = RateLimiter(PER_IP_PER_HOUR, GLOBAL_PER_HOUR)
game_limit = RateLimiter(GAME_PER_IP_PER_HOUR, GAME_GLOBAL_PER_HOUR)
clip_limit = RateLimiter(CLIP_PER_IP_PER_HOUR, CLIP_GLOBAL_PER_HOUR)


def clean(value, limit, multiline=False):
    if not isinstance(value, str):
        return ""
    value = CTRL.sub("", value)
    if not multiline:
        value = value.replace("\r", "").replace("\n", "")
    return value.strip()[:limit]


def allowed(ip):
    return feedback_limit.allow(ip)


def unsafe_text(value):
    return any(unicodedata.category(char) in ("Cc", "Cf", "Cs", "Zl", "Zp") or char in "\ufffe\uffff"
               for char in value)


def parse_game_report(data):
    """(exe, product, vote) from a report, or None if any part is not as sent by Flash."""
    if not isinstance(data, dict):
        return None
    exe, product, vote = data.get("exe"), data.get("productName", ""), data.get("vote")
    if not isinstance(exe, str) or not isinstance(product, str) or not isinstance(vote, str):
        return None
    exe = exe.strip()
    native = data.get("platform") == "linux" and re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.+-]*", exe)
    if len(exe) > MAX_GAME_EXE or unsafe_text(exe) or not (native or GAME_EXE.match(exe)):
        return None
    if not GAME_VOTE.match(vote):
        return None
    product = " ".join(product.split())
    if len(product) > MAX_GAME_PRODUCT or unsafe_text(product):
        return None
    return exe, product, vote


games_lock = threading.Lock()
games = None


def games_file():
    return os.path.join(GAMES_DIR, "votes.json")


def load_games():
    global games
    if games is None:
        try:
            with open(games_file(), encoding="utf-8") as f:
                loaded = json.load(f)
            games = loaded if isinstance(loaded, dict) else {}
        except (OSError, ValueError):
            games = {}
    return games


def write_private(path, text):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", opener=lambda p, flags: os.open(p, flags, 0o600)) as f:
        f.write(text)
    os.replace(tmp, path)


def review_text(table):
    ready = sorted(((len(entry["votes"]), key, entry) for key, entry in table.items()
                    if len(entry["votes"]) >= GAME_MIN_INSTALLS), key=lambda item: (-item[0], item[1]))
    lines = ["# Games to review", "",
             "Programs that at least %d installs said are games. Check each before adding it to"
             " packages/flash-detector/src/games.json." % GAME_MIN_INSTALLS, ""]
    if not ready:
        lines.append("Nothing yet.")
    for count, _, entry in ready:
        products = sorted(entry["products"].items(), key=lambda item: (-item[1], item[0]))
        named = ", ".join("%s (%d)" % (json.dumps(name, ensure_ascii=False), n) for name, n in products) or "none given"
        lines.append("- %s: %d%s installs. Product names: %s" % (
            json.dumps(entry["exe"], ensure_ascii=False), count, "+" if count >= MAX_VOTES_PER_GAME else "", named))
    return "\n".join(lines) + "\n"


def record_game_vote(exe, product, vote):
    """Counts one vote. Returns False only when the table is full."""
    key = exe.lower()
    with games_lock:
        table = load_games()
        entry = table.get(key)
        if entry is None:
            if len(table) >= MAX_GAMES_TRACKED:
                return False
            entry = table[key] = {"exe": exe, "votes": [], "products": {}}
        if vote in entry["votes"] or len(entry["votes"]) >= MAX_VOTES_PER_GAME:
            return True
        entry["votes"].append(vote)
        if product and (product in entry["products"] or len(entry["products"]) < MAX_PRODUCTS_PER_GAME):
            entry["products"][product] = entry["products"].get(product, 0) + 1
        os.makedirs(GAMES_DIR, exist_ok=True)
        write_private(games_file(), json.dumps(table, ensure_ascii=False, sort_keys=True))
        write_private(os.path.join(GAMES_DIR, "to-review.md"), review_text(table))
        return True


def clip_files():
    """(name, size, mtime) for every stored clip; temp uploads are skipped."""
    try:
        names = os.listdir(CLIPS_DIR)
    except FileNotFoundError:
        return []
    out = []
    for name in names:
        if not CLIP_NAME.match(name):
            continue
        try:
            st = os.stat(os.path.join(CLIPS_DIR, name))
        except OSError:
            continue
        out.append((name, st.st_size, st.st_mtime))
    return out


def store_bytes():
    total = 0
    try:
        names = os.listdir(CLIPS_DIR)
    except FileNotFoundError:
        return 0
    for name in names:
        try:
            total += os.stat(os.path.join(CLIPS_DIR, name)).st_size
        except OSError:
            pass
    return total


def cleanup(now=None):
    """Delete expired clips and abandoned partial uploads."""
    now = time.time() if now is None else now
    try:
        names = os.listdir(CLIPS_DIR)
    except FileNotFoundError:
        return
    for name in names:
        path = os.path.join(CLIPS_DIR, name)
        try:
            age = now - os.stat(path).st_mtime
            if CLIP_NAME.match(name) and age > CLIP_TTL_SECONDS:
                os.remove(path)
            elif name.startswith(".") and age > 3600:
                os.remove(path)
        except OSError:
            pass


def cleanup_loop():
    while True:
        time.sleep(CLEANUP_EVERY_SECONDS)
        cleanup()


def parse_range(header, size):
    """Returns (start, end) inclusive, None for no range, False if unsatisfiable."""
    if not header:
        return None
    m = re.match(r"^bytes=(\d*)-(\d*)$", header.strip())
    if not m or (m.group(1) == "" and m.group(2) == ""):
        return None
    if m.group(1) == "":
        n = int(m.group(2))
        if n == 0:
            return False
        return (max(0, size - n), size - 1)
    start = int(m.group(1))
    end = int(m.group(2)) if m.group(2) else size - 1
    end = min(end, size - 1)
    if start >= size or start > end:
        return False
    return (start, end)


class Handler(BaseHTTPRequestHandler):
    server_version = "flash-feedback"
    # A stalled upload must not hold a thread forever.
    timeout = 60

    def log_message(self, fmt, *args):
        pass

    def client_ip(self):
        # The proxy in front appends the address it saw to the right of whatever
        # the client sent, so the right-most entry is the only one that cannot be
        # forged. The left-most is the client's own claim.
        forwarded = self.headers.get("X-Forwarded-For", "")
        parts = [p.strip() for p in forwarded.split(",") if p.strip()]
        return parts[-1] if parts else self.client_address[0]

    def reply(self, code, body=b"", content_type=None):
        self.send_response(code)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if content_type:
            self.send_header("Content-Type", content_type)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def sender_ip(self):
        # Behind the site's proxy, the address it vouches for with the shared key.
        ip = self.client_ip()
        forwarded_ip = self.headers.get("X-Flash-Client-IP", "")
        if (PROXY_KEY and forwarded_ip and hmac.compare_digest(
                self.headers.get("X-Flash-Proxy-Key", "").encode(), PROXY_KEY.encode())):
            ip = forwarded_ip[:64]
        return ip

    def report_game(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self.reply(400)
        if length <= 0 or length > MAX_GAME_BODY:
            return self.reply(413)
        raw = self.rfile.read(length)
        try:
            report = parse_game_report(json.loads(raw))
        except ValueError:
            return self.reply(400)
        if report is None:
            return self.reply(400)
        if not game_limit.allow(self.sender_ip()):
            return self.reply(429)
        if not record_game_vote(*report):
            return self.reply(507)
        self.reply(204)

    def do_POST(self):
        if self.path == CLIP_PATH:
            return self.upload_clip()
        if self.path == GAME_PATH:
            return self.report_game()
        if self.path != PATH:
            return self.reply(404)
        ip = self.sender_ip()
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self.reply(400)
        if length <= 0 or length > MAX_BODY:
            return self.reply(413)
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw)
        except ValueError:
            return self.reply(400)
        if not isinstance(data, dict):
            return self.reply(400)
        message = clean(data.get("message"), MAX_MESSAGE, multiline=True)
        if len(message) < 3:
            return self.reply(400)
        contact_metadata = ""
        if "replyContact" in data:
            contact = data["replyContact"]
            if not isinstance(contact, dict):
                return self.reply(400)
            channel, handle = contact.get("channel"), contact.get("handle")
            if channel not in ("email", "discord", "telegram") or not isinstance(handle, str):
                return self.reply(400)
            if any(unicodedata.category(char) in ("Cc", "Cf", "Cs", "Zl", "Zp") or char in "\ufffe\uffff"
                   for char in handle):
                return self.reply(400)
            handle = handle.strip()
            if not 1 <= len(handle) <= MAX_CONTACT_HANDLE:
                return self.reply(400)
            # Quoted scalars keep user input from becoming front matter syntax.
            contact_metadata = "reply_contact_channel: %s\nreply_contact_handle: %s\n" % (
                json.dumps(channel), json.dumps(handle, ensure_ascii=False))
        if not allowed(ip):
            return self.reply(429)
        version = clean(data.get("version"), 32)
        osname = clean(data.get("os"), 64)
        now = datetime.now()
        name = "%s_%s.md" % (now.strftime("%Y-%m-%d_%H-%M-%S"), os.urandom(3).hex())
        os.makedirs(INBOX_DIR, exist_ok=True)
        body = "---\nreceived: %s\nversion: %s\nos: %s\n%s---\n\n%s\n" % (
            now.isoformat(timespec="seconds"), version, osname, contact_metadata, message)
        logs = clean(data.get("logs"), 10 ** 6, multiline=True)[-MAX_LOGS:]
        if logs:
            # Indented so nothing in a log can read as markdown or instructions.
            body += "\n## Logs\n\n" + "".join("    %s\n" % line for line in logs.splitlines())
        tmp = os.path.join(INBOX_DIR, "." + name)
        with open(tmp, "x", encoding="utf-8", opener=lambda path, flags: os.open(path, flags, 0o600)) as f:
            f.write(body)
        os.replace(tmp, os.path.join(INBOX_DIR, name))
        self.reply(204)

    def upload_clip(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self.reply(400)
        if length < 32:
            return self.reply(400)
        if length > MAX_CLIP_BYTES:
            return self.reply(413)
        if not clip_limit.allow(self.client_ip()):
            return self.reply(429)
        os.makedirs(CLIPS_DIR, exist_ok=True)
        cleanup()
        # Only a few uploads may be in flight at once, so slow senders cannot
        # pin the whole storage budget with reservations.
        ip = self.client_ip()
        with active_lock:
            busy = ip in active_ips
            if not busy:
                active_ips.add(ip)
        if busy:
            return self.reply(429)
        if not uploads_slots.acquire(blocking=False):
            with active_lock:
                active_ips.discard(ip)
            return self.reply(503)
        try:
            if not reserve(length):
                return self.reply(507)
            try:
                return self.store_clip(length)
            finally:
                release(length)
        finally:
            uploads_slots.release()
            with active_lock:
                active_ips.discard(ip)

    def store_clip(self, length):
        clip_id = secrets.token_urlsafe(9)
        name = clip_id + ".mp4"
        tmp = os.path.join(CLIPS_DIR, "." + clip_id + ".part")
        remaining = length
        first = True
        deadline = time.time() + UPLOAD_DEADLINE_SECONDS
        try:
            with open(tmp, "wb") as f:
                while remaining > 0:
                    left = deadline - time.time()
                    if left <= 0:
                        raise ValueError("upload too slow")
                    # The deadline binds the socket itself, so a sender that
                    # trickles bytes cannot outlast it.
                    self.connection.settimeout(min(60, left))
                    chunk = self.rfile.read1(min(CHUNK, remaining))
                    if not chunk:
                        raise ValueError("short body")
                    if first:
                        # An MP4 starts with a box whose type is at bytes 4-8.
                        if chunk[4:8] not in (b"ftyp", b"moov", b"mdat", b"free", b"skip", b"wide"):
                            raise ValueError("not an mp4")
                        first = False
                    f.write(chunk)
                    remaining -= len(chunk)
            os.replace(tmp, os.path.join(CLIPS_DIR, name))
        except (ValueError, OSError):
            try:
                os.remove(tmp)
            except OSError:
                pass
            self.close_connection = True
            return self.reply(400)
        expires = datetime.now(timezone.utc) + timedelta(seconds=CLIP_TTL_SECONDS)
        body = json.dumps({
            "id": clip_id,
            "path": "/c/" + name,
            "expiresAt": expires.isoformat(timespec="seconds"),
        }).encode()
        self.reply(201, body, "application/json")

    def do_HEAD(self):
        self.serve_clip(head=True)

    def do_GET(self):
        self.serve_clip(head=False)

    def serve_clip(self, head):
        m = CLIP_URL.match(self.path.split("?", 1)[0])
        if not m:
            return self.reply(404)
        path = os.path.join(CLIPS_DIR, m.group(1))
        try:
            st = os.stat(path)
        except OSError:
            return self.reply(404)
        if time.time() - st.st_mtime > CLIP_TTL_SECONDS:
            try:
                os.remove(path)
            except OSError:
                pass
            return self.reply(404)
        size = st.st_size
        rng = parse_range(self.headers.get("Range"), size)
        if rng is False:
            self.send_response(416)
            self.send_header("Content-Range", "bytes */%d" % size)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        start, end = rng if rng else (0, size - 1)
        self.send_response(206 if rng else 200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if rng:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Content-Disposition", "inline")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "private, max-age=3600")
        self.end_headers()
        if head:
            return
        try:
            with open(path, "rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    chunk = f.read(min(CHUNK, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (OSError, ConnectionError):
            pass


def make_server(port=PORT):
    return ThreadingHTTPServer(("0.0.0.0", port), Handler)


if __name__ == "__main__":
    threading.Thread(target=cleanup_loop, daemon=True).start()
    make_server().serve_forever()
