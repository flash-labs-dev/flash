"""Self-check for the receiver endpoints. Run: python test_receiver.py"""
import http.client
import json
import os
import stat
import tempfile
import threading
import time
import hashlib
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

tmp = tempfile.TemporaryDirectory()
os.environ["CLIPS_DIR"] = os.path.join(tmp.name, "clips")
os.environ["INBOX_DIR"] = os.path.join(tmp.name, "inbox")
os.environ["MAX_CLIP_BYTES"] = "4096"
os.environ["MAX_STORE_BYTES"] = "10000"
os.environ["CLIP_TTL_SECONDS"] = "3600"
os.environ["CLIP_PER_IP_PER_HOUR"] = "6"
os.environ["GAMES_DIR"] = os.path.join(tmp.name, "games")
os.environ["GAME_MIN_INSTALLS"] = "3"

import receiver  # noqa: E402

MP4 = b"\x00\x00\x00\x18ftypmp42" + bytes(range(256)) * 4  # 1048 bytes


def call(port, method, path, body=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(method, path, body=body, headers=headers or {})
    res = conn.getresponse()
    data = res.read()
    conn.close()
    return res.status, dict(res.getheaders()), data


class ClipTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), receiver.Handler)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        receiver.clip_limit.by_ip.clear()
        receiver.clip_limit.all.clear()
        receiver.feedback_limit.by_ip.clear()
        receiver.feedback_limit.all.clear()

    def upload(self, body=MP4):
        return call(self.port, "POST", "/flash-clips", body, {"Content-Type": "video/mp4"})

    def test_upload_then_download(self):
        status, _, data = self.upload()
        self.assertEqual(status, 201)
        info = json.loads(data)
        self.assertRegex(info["path"], r"^/c/[A-Za-z0-9_-]{12}\.mp4$")
        status, headers, body = call(self.port, "GET", info["path"])
        self.assertEqual(status, 200)
        self.assertEqual(body, MP4)
        self.assertEqual(headers["Content-Type"], "video/mp4")
        self.assertEqual(headers["Accept-Ranges"], "bytes")

    def test_range_requests(self):
        info = json.loads(self.upload()[2])
        status, headers, body = call(self.port, "GET", info["path"], headers={"Range": "bytes=10-19"})
        self.assertEqual((status, body), (206, MP4[10:20]))
        self.assertEqual(headers["Content-Range"], "bytes 10-19/%d" % len(MP4))
        status, _, body = call(self.port, "GET", info["path"], headers={"Range": "bytes=-5"})
        self.assertEqual((status, body), (206, MP4[-5:]))
        status, _, _ = call(self.port, "GET", info["path"], headers={"Range": "bytes=99999-"})
        self.assertEqual(status, 416)
        status, _, body = call(self.port, "HEAD", info["path"])
        self.assertEqual((status, body), (200, b""))

    def test_rejects_non_mp4(self):
        self.assertEqual(self.upload(b"not a video at all, just some text bytes here!!!")[0], 400)

    def test_rejects_oversize_and_tiny(self):
        self.assertEqual(self.upload(MP4 + b"\0" * 4096)[0], 413)
        self.assertEqual(self.upload(b"abc")[0], 400)

    def test_bad_ids_are_404(self):
        for path in ("/c/short.mp4", "/c/../../etc/passwd", "/c/AAAAAAAAAAAA.mp4", "/c/AAAAAAAAAAAA"):
            self.assertEqual(call(self.port, "GET", path)[0], 404, path)

    def test_expired_clip_is_gone(self):
        info = json.loads(self.upload()[2])
        path = os.path.join(receiver.CLIPS_DIR, info["path"].split("/")[-1])
        old = time.time() - 7200
        os.utime(path, (old, old))
        self.assertEqual(call(self.port, "GET", info["path"])[0], 404)
        self.assertFalse(os.path.exists(path))

    def test_cleanup_removes_old_and_partial(self):
        info = json.loads(self.upload()[2])
        name = info["path"].split("/")[-1]
        old = time.time() - 7200
        os.utime(os.path.join(receiver.CLIPS_DIR, name), (old, old))
        part = os.path.join(receiver.CLIPS_DIR, ".abandoned.part")
        with open(part, "wb") as f:
            f.write(b"x")
        os.utime(part, (old, old))
        receiver.cleanup()
        self.assertFalse(os.path.exists(os.path.join(receiver.CLIPS_DIR, name)))
        self.assertFalse(os.path.exists(part))

    def clear_store(self):
        for p in os.listdir(receiver.CLIPS_DIR):
            os.remove(os.path.join(receiver.CLIPS_DIR, p))

    def test_rate_limit(self):
        self.clear_store()
        codes = [self.upload()[0] for _ in range(8)]
        self.assertEqual(codes[:6], [201] * 6)
        self.assertEqual(codes[6:], [429, 429])

    def test_forged_forwarded_for_does_not_dodge_the_limit(self):
        self.clear_store()
        codes = []
        for i in range(8):
            headers = {"Content-Type": "video/mp4", "X-Forwarded-For": "10.9.9.%d, 203.0.113.7" % i}
            codes.append(call(self.port, "POST", "/flash-clips", MP4, headers)[0])
        self.assertEqual(codes[6:], [429, 429])

    def test_inflight_uploads_count_against_the_cap(self):
        self.clear_store()
        original = receiver.MAX_STORE_BYTES
        receiver.MAX_STORE_BYTES = 2500
        try:
            self.assertTrue(receiver.reserve(2000))
            self.assertEqual(self.upload()[0], 507)
            receiver.release(2000)
            self.assertEqual(self.upload()[0], 201)
        finally:
            receiver.MAX_STORE_BYTES = original

    def test_too_many_uploads_in_flight(self):
        self.clear_store()
        taken = 0
        while receiver.uploads_slots.acquire(blocking=False):
            taken += 1
        try:
            self.assertEqual(self.upload()[0], 503)
        finally:
            for _ in range(taken):
                receiver.uploads_slots.release()
        self.assertEqual(self.upload()[0], 201)

    def test_storage_cap(self):
        self.clear_store()
        original = receiver.MAX_STORE_BYTES
        receiver.MAX_STORE_BYTES = 2500
        try:
            codes = [self.upload()[0] for _ in range(3)]
        finally:
            receiver.MAX_STORE_BYTES = original
        self.assertEqual(codes, [201, 201, 507])

    def test_feedback_still_works(self):
        _, markdown = self.send_feedback()
        self.assertNotIn("reply_contact", markdown)
        self.assertTrue(markdown.endswith("\n\nhello there\n"))

    def send_feedback(self, **extra):
        inbox = Path(receiver.INBOX_DIR)
        before = set(inbox.glob("*.md"))
        body = json.dumps({"message": "hello there", "version": "1", "os": "win32", **extra}).encode()
        status, _, response = call(self.port, "POST", "/flash-feedback", body)
        self.assertEqual((status, response), (204, b""))
        path, = set(inbox.glob("*.md")) - before
        return path, path.read_text(encoding="utf-8")

    def test_feedback_reply_contact_is_stored_only_in_private_inbox(self):
        for channel, handle in (("email", "reply@example.test"), ("discord", "reply.user"), ("telegram", "@reply_user")):
            with self.subTest(channel=channel):
                path, markdown = self.send_feedback(replyContact={"channel": channel, "handle": " " + handle + " "})
                self.assertIn(f'reply_contact_channel: "{channel}"\nreply_contact_handle: "{handle}"\n---\n', markdown)
                self.assertEqual(call(self.port, "GET", "/" + path.name)[0], 404)
                if os.name != "nt":
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_feedback_metadata_cannot_add_front_matter_fields(self):
        self.assertNotIn("\n", receiver.clean("1\nadmin: true", 32))

    def test_feedback_rejects_malformed_reply_contact_without_writing(self):
        inbox = Path(receiver.INBOX_DIR)
        before = set(inbox.iterdir()) if inbox.exists() else set()
        for contact in (None, [], "email", {"channel": "sms", "handle": "abc"}, {"channel": "email"},
                        {"channel": "email", "handle": 9}, *(
                            {"channel": "email", "handle": handle}
                            for handle in ("   ", "ab\nc", "ab\u0085c", "ab\u2028c", "\u202eabc", "ab\ud800c", "a" * 255)
                        )):
            with self.subTest(contact=contact):
                body = json.dumps({"message": "hello there", "replyContact": contact}).encode()
                status, _, response = call(self.port, "POST", "/flash-feedback", body)
                self.assertEqual((status, response), (400, b""))
        self.assertEqual(set(inbox.iterdir()) if inbox.exists() else set(), before)

    def test_feedback_quotes_reply_contact_as_one_literal_scalar(self):
        handle = 'name: "test" # [tag] \\ 😁'
        _, markdown = self.send_feedback(replyContact={"channel": "discord", "handle": handle})
        line, = [line for line in markdown.splitlines() if line.startswith("reply_contact_handle: ")]
        self.assertEqual(json.loads(line.removeprefix("reply_contact_handle: ")), handle)

    def test_feedback_proxy_key_uses_forwarded_client_ip(self):
        body = json.dumps({"message": "hello there"}).encode()
        original = receiver.PROXY_KEY
        receiver.PROXY_KEY = "secret"
        receiver.feedback_limit.by_ip.clear()
        receiver.feedback_limit.all.clear()
        try:
            headers = {"X-Flash-Proxy-Key": "secret", "X-Flash-Client-IP": "192.0.2.1"}
            self.assertEqual([call(self.port, "POST", "/flash-feedback", body, headers)[0]
                              for _ in range(6)], [204] * 5 + [429])
            headers["X-Flash-Client-IP"] = "192.0.2.2"
            self.assertEqual(call(self.port, "POST", "/flash-feedback", body, headers)[0], 204)
            headers["X-Flash-Proxy-Key"] = "wrong"
            self.assertEqual([call(self.port, "POST", "/flash-feedback", body, headers)[0]
                              for _ in range(6)], [204] * 5 + [429])
        finally:
            receiver.PROXY_KEY = original
            receiver.feedback_limit.by_ip.clear()
            receiver.feedback_limit.all.clear()


def vote(install, exe):
    return hashlib.sha256(("flash-game-vote:%s:%s" % (install, exe.lower())).encode()).hexdigest()


class GameReportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), receiver.Handler)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        receiver.game_limit.by_ip.clear()
        receiver.game_limit.all.clear()
        with receiver.games_lock:
            receiver.games = None
            for name in ("votes.json", "to-review.md"):
                try:
                    os.remove(os.path.join(receiver.GAMES_DIR, name))
                except OSError:
                    pass

    def report(self, exe="Indie.exe", product="Indie Game", install="a", **override):
        body = {"exe": exe, "productName": product, "vote": vote(install, exe), **override}
        return call(self.port, "POST", "/flash-game-reports", json.dumps(body).encode())[0]

    def stored(self):
        with open(os.path.join(receiver.GAMES_DIR, "votes.json"), encoding="utf-8") as f:
            return json.load(f)

    def review(self):
        path = Path(receiver.GAMES_DIR) / "to-review.md"
        return path.read_text(encoding="utf-8") if path.exists() else ""

    def test_counts_distinct_installs_once_each(self):
        self.assertEqual([self.report(install=i) for i in ("a", "a", "b", "a")], [204] * 4)
        entry = self.stored()["indie.exe"]
        self.assertEqual(len(entry["votes"]), 2)
        self.assertEqual(entry["products"], {"Indie Game": 2})
        self.assertNotIn("Indie.exe", self.review())
        self.assertEqual(self.report(exe="INDIE.EXE", install="c"), 204)
        self.assertIn('"Indie.exe": 3 installs. Product names: "Indie Game" (3)', self.review())

    def test_stores_only_name_product_and_vote(self):
        self.assertEqual(self.report(path="C:\\Users\\sam\\Indie.exe", windowTitle="chat", user="sam"), 204)
        raw = Path(receiver.GAMES_DIR, "votes.json").read_text(encoding="utf-8")
        for leaked in ("sam", "chat", "Users", "127.0.0.1"):
            self.assertNotIn(leaked, raw)
        self.assertEqual(set(self.stored()["indie.exe"]), {"exe", "votes", "products"})
        if os.name != "nt":
            for name in ("votes.json", "to-review.md"):
                self.assertEqual(stat.S_IMODE(Path(receiver.GAMES_DIR, name).stat().st_mode), 0o600)

    def test_rejects_anything_that_is_not_a_bare_program_name(self):
        for exe in ("", ".exe", "game", "game.dll", "C:\\Games\\game.exe", "Games/game.exe", "ga\nme.exe",
                    "\u202egame.exe", "a" * 77 + ".exe", 42, None):
            with self.subTest(exe=exe):
                body = {"exe": exe, "productName": "x", "vote": vote("a", "x.exe")}
                status = call(self.port, "POST", "/flash-game-reports", json.dumps(body).encode())[0]
                self.assertEqual(status, 400)
        for override in ({"vote": "nope"}, {"vote": vote("a", "x").upper()}, {"productName": "a" * 101},
                         {"productName": "bad\u202ename"}, {"productName": 5}):
            with self.subTest(override=override):
                self.assertEqual(self.report(**override), 400)
        self.assertEqual(call(self.port, "POST", "/flash-game-reports", b"[]")[0], 400)
        self.assertEqual(call(self.port, "POST", "/flash-game-reports", b"x" * 600)[0], 413)
        self.assertFalse(Path(receiver.GAMES_DIR, "votes.json").exists())

    def test_product_names_are_capped_per_program(self):
        for i in range(8):
            self.assertEqual(self.report(product="Name %d" % i, install=str(i)), 204)
        self.assertEqual(len(self.stored()["indie.exe"]["products"]), receiver.MAX_PRODUCTS_PER_GAME)

    def test_rate_limit_and_table_cap(self):
        original = receiver.MAX_GAMES_TRACKED
        receiver.MAX_GAMES_TRACKED = 2
        try:
            self.assertEqual([self.report(exe="g%d.exe" % i) for i in range(3)], [204, 204, 507])
        finally:
            receiver.MAX_GAMES_TRACKED = original
        receiver.game_limit.by_ip.clear()
        receiver.game_limit.all.clear()
        codes = [self.report(install=str(i)) for i in range(receiver.GAME_PER_IP_PER_HOUR + 1)]
        self.assertEqual(codes[-1], 429)

    def test_votes_survive_a_restart(self):
        self.assertEqual(self.report(), 204)
        with receiver.games_lock:
            receiver.games = None
        self.assertEqual(self.report(install="b"), 204)
        self.assertEqual(len(self.stored()["indie.exe"]["votes"]), 2)


if __name__ == "__main__":
    unittest.main()
