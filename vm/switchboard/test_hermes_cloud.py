import base64
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import random
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CLOUD = load("hermes_cloud_answer", "hermes-cloud-answer.py")
EP = load("hermes_text_endpoint", "hermes-text-endpoint.py")


def is_prime(n, rng):
    if n < 4:
        return n in (2, 3)
    d, r = n - 1, 0
    while d % 2 == 0:
        d //= 2
        r += 1
    for _ in range(20):
        x = pow(rng.randrange(2, n - 1), d, n)
        if x in (1, n - 1):
            continue
        for _ in range(r - 1):
            x = pow(x, 2, n)
            if x == n - 1:
                break
        else:
            return False
    return True


def prime(bits, rng):
    while True:
        p = rng.getrandbits(bits) | (1 << (bits - 1)) | 1
        if is_prime(p, rng):
            return p


def synthetic_key(seed):
    rng = random.Random(seed)
    e = 65537
    while True:
        p, q = prime(512, rng), prime(512, rng)
        phi = (p - 1) * (q - 1)
        if p != q and phi % e:
            return p * q, e, pow(e, -1, phi)


N, E, D = synthetic_key(1)
N2, E2, D2 = synthetic_key(2)
TEAM, AUD, CID = "synthetic.cloudflareaccess.com", "synthetic-aud", "synthetic-client.access"
NOW = 1_800_000_000


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def sign(claims, kid="k1", d=D, n=N, alg="RS256"):
    head = b64(json.dumps({"alg": alg, "kid": kid}).encode())
    body = b64(json.dumps(claims).encode())
    k = (n.bit_length() + 7) // 8
    digest = EP.SHA256_PREFIX + hashlib.sha256(f"{head}.{body}".encode()).digest()
    em = b"\x00\x01" + b"\xff" * (k - len(digest) - 3) + b"\x00" + digest
    sig = pow(int.from_bytes(em, "big"), d, n).to_bytes(k, "big")
    return f"{head}.{body}.{b64(sig)}"


def claims(**extra):
    base = {"aud": [AUD], "iss": f"https://{TEAM}", "exp": NOW + 300, "nbf": NOW - 5, "common_name": CID}
    base.update(extra)
    return base


def jwks():
    return {"keys": [{"kty": "RSA", "kid": "k1", "n": b64(N.to_bytes(128, "big")), "e": b64(E.to_bytes(3, "big"))}]}


class JwtTests(unittest.TestCase):
    def setUp(self):
        self.fetches = 0

        def fetch(url):
            self.fetches += 1
            self.assertEqual(url, f"https://{TEAM}/cdn-cgi/access/certs")
            return jwks()

        self.keys = EP.Keys(TEAM, fetch=fetch, now=lambda: NOW)

    def ok(self, token):
        return EP.check_jwt(token, self.keys, TEAM, AUD, CID, now=lambda: NOW)

    def test_valid_service_token_jwt_passes(self):
        self.assertTrue(self.ok(sign(claims())))

    def test_wrong_audience_issuer_client_or_expired_fails(self):
        self.assertFalse(self.ok(sign(claims(aud=["other"]))))
        self.assertFalse(self.ok(sign(claims(iss="https://other.cloudflareaccess.com"))))
        self.assertFalse(self.ok(sign(claims(common_name="other-client"))))
        self.assertFalse(self.ok(sign(claims(exp=NOW - 120))))
        self.assertFalse(self.ok(sign(claims(nbf=NOW + 600))))

    def test_bad_signature_algorithm_or_unknown_key_fails(self):
        self.assertFalse(self.ok(sign(claims(), d=D2, n=N2)))
        self.assertFalse(self.ok(sign(claims(), alg="none")))
        self.assertFalse(self.ok(sign(claims(), kid="unknown")))
        self.assertFalse(self.ok(""))
        self.assertFalse(self.ok("a.b.c"))
        token = sign(claims())
        head, body, sig = token.split(".")
        forged = b64(json.dumps(claims(common_name="x")).encode())
        self.assertFalse(self.ok(f"{head}.{forged}.{sig}"))

    def test_failed_fetch_fails_closed_and_backs_off(self):
        calls = []
        clock = [NOW]

        def broken(url):
            calls.append(url)
            raise OSError("synthetic network failure")

        keys = EP.Keys(TEAM, fetch=broken, now=lambda: clock[0])
        for _ in range(5):
            self.assertFalse(EP.check_jwt(sign(claims()), keys, TEAM, AUD, CID, now=lambda: NOW))
        self.assertEqual(len(calls), 1)
        clock[0] += 31
        EP.check_jwt(sign(claims()), keys, TEAM, AUD, CID, now=lambda: NOW)
        self.assertEqual(len(calls), 2)

    def test_signature_not_below_modulus_is_refused(self):
        self.assertFalse(EP.rsa_verify(N, E, b"m", (N).to_bytes(128, "big")))

    def test_unknown_kid_does_not_refetch_in_a_loop(self):
        self.ok(sign(claims()))
        self.ok(sign(claims(), kid="unknown"))
        self.ok(sign(claims(), kid="unknown"))
        self.assertEqual(self.fetches, 1)


class EndpointTests(unittest.TestCase):
    def start(self, enabled=True, answer=None, config=None):
        self.calls = []

        def fake_answer(text):
            self.calls.append(text)
            return answer(text) if answer else (200, {"text": "Synthetic answer.", "tools": []})

        keys = EP.Keys(TEAM, fetch=lambda url: jwks(), now=lambda: NOW)
        real = EP.check_jwt
        EP_check = lambda token, k, t, a, c: real(token, k, t, a, c, now=lambda: NOW)
        self.addCleanup(setattr, EP, "check_jwt", real)
        EP.check_jwt = EP_check
        cfg = config if config is not None else {"team_domain": TEAM, "aud": AUD, "client_id": CID}
        server = ThreadingHTTPServer(("127.0.0.1", 0), EP.make_handler(cfg, keys, answer=fake_answer, enabled=lambda: enabled))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_address[1]}"

    def post(self, body=b"Synthetic question", token=None, path="/answer"):
        headers = {"Content-Type": "text/plain"}
        if token is not None:
            headers["Cf-Access-Jwt-Assertion"] = token
        request = urllib.request.Request(self.url + path, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read() or b"null")
        except urllib.error.HTTPError as error:
            return error.code, None

    def test_answers_with_a_valid_token(self):
        self.start()
        self.assertEqual(self.post(token=sign(claims())), (200, {"text": "Synthetic answer.", "tools": []}))
        self.assertEqual(self.calls, ["Synthetic question"])

    def test_refuses_without_token_when_switched_off_or_unconfigured(self):
        self.start()
        self.assertEqual(self.post()[0], 403)
        self.assertEqual(self.post(token=sign(claims(common_name="x")))[0], 403)
        self.start(enabled=False)
        self.assertEqual(self.post(token=sign(claims()))[0], 503)
        self.start(config={"team_domain": TEAM, "aud": "", "client_id": CID})
        self.assertEqual(self.post(token=sign(claims()))[0], 503)
        self.assertEqual(self.calls, [])

    def test_size_path_and_limit_mapping(self):
        self.start(answer=lambda text: (429, None))
        self.assertEqual(self.post(body=b"x" * 4097, token=sign(claims()))[0], 413)
        self.assertEqual(self.post(token=sign(claims()), path="/other")[0], 404)
        self.assertEqual(self.post(token=sign(claims()))[0], 429)

    def test_switch_off_during_an_answer_discards_it(self):
        state = {"on": True}

        def answer(text):
            state["on"] = False
            return 200, {"text": "Synthetic answer.", "tools": []}

        self.start(answer=answer)
        handler_enabled = lambda: state["on"]
        keys = EP.Keys(TEAM, fetch=lambda url: jwks(), now=lambda: NOW)
        server = ThreadingHTTPServer(("127.0.0.1", 0), EP.make_handler(
            {"team_domain": TEAM, "aud": AUD, "client_id": CID}, keys, answer=answer, enabled=handler_enabled))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_address[1]}"
        self.assertEqual(self.post(token=sign(claims()))[0], 503)

    def test_only_one_answer_runs_at_a_time(self):
        release = threading.Event()
        entered = threading.Event()

        def slow(text):
            entered.set()
            release.wait(5)
            return 200, {"text": "Synthetic answer.", "tools": []}

        self.start(answer=slow)
        results = []
        first = threading.Thread(target=lambda: results.append(self.post(token=sign(claims()))[0]))
        first.start()
        self.assertTrue(entered.wait(5))
        self.assertEqual(self.post(token=sign(claims()))[0], 429)
        release.set()
        first.join(5)
        self.assertEqual(results, [200])


class RunAnswerTests(unittest.TestCase):
    def test_maps_exit_codes_and_checks_output_shape(self):
        import subprocess
        real = subprocess.run
        outcomes = iter([
            (0, b'{"text": "ok", "tools": []}'), (75, b""), (1, b""),
            (0, b'{"text": "ok", "tools": [{"x": 1}]}'), (0, b"not json"),
        ])

        def fake(cmd, **kwargs):
            code, out = next(outcomes)
            self.assertEqual(kwargs["env"]["HERMES_HOME"], "/opt/data")
            self.assertNotIn("shell", kwargs)
            self.assertEqual(cmd[1:5], ["-I", "-B", "-X", "utf8"])
            self.assertEqual(kwargs["timeout"], 60)
            return subprocess.CompletedProcess(cmd, code, out, b"")

        subprocess.run = fake
        self.addCleanup(setattr, subprocess, "run", real)
        self.assertEqual(EP.run_answer("q"), (200, {"text": "ok", "tools": []}))
        self.assertEqual(EP.run_answer("q")[0], 429)
        self.assertEqual(EP.run_answer("q")[0], 502)
        self.assertEqual(EP.run_answer("q")[0], 502)
        self.assertEqual(EP.run_answer("q")[0], 502)


class CloudAnswerTests(unittest.TestCase):
    def test_reuses_the_reviewed_checks_and_refuses_a_missing_install(self):
        self.assertIs(CLOUD.base.answer_once.__module__, "hermes_answer")
        out = io.StringIO()
        self.assertEqual(CLOUD.main([], io.StringIO("q"), out, answer=lambda p: "Synthetic answer."), 0)
        self.assertEqual(json.loads(out.getvalue()), {"text": "Synthetic answer.", "tools": []})
        self.assertEqual(CLOUD.main(["x"], io.StringIO("q"), io.StringIO()), 1)
        with self.assertRaises(RuntimeError):
            CLOUD.cloud_answer("q", install=Path("/nonexistent-hermes"), home=Path("/nonexistent-home"))
        self.assertEqual(CLOUD.INSTALL, Path("/opt/hermes"))


if __name__ == "__main__":
    unittest.main()
