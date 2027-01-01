from contextlib import nullcontext
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
import unittest.mock


SPEC = importlib.util.spec_from_file_location(
    "hermes_answer", Path(__file__).with_name("hermes-answer.py")
)
RECIPE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RECIPE)
ENDPOINT = "https://codex.example.invalid/backend-api/codex"


class HttpError(Exception):
    def __init__(self, status_code, body, code=None):
        self.status_code = status_code
        self.body = body
        self.code = code


class FakeTransport:
    def __init__(self):
        self.payload = {"model": "gpt-6.2-sol", "store": False}
        self.client_calls = []
        self.requests = []
        self.response = SimpleNamespace(
            status="completed", tools=[], output=[SimpleNamespace(type="message")],
            output_text="Bench answer.",
        )
        self.error = None
        self.events_before_completion = []

    def build_kwargs(self, **kwargs):
        self.build_options = kwargs
        return self.payload.copy()

    def client(self, **kwargs):
        self.client_calls.append(kwargs)
        return SimpleNamespace(base_url=kwargs["base_url"], responses=SimpleNamespace(create=self.create))

    def create(self, **payload):
        self.requests.append(payload)
        if self.error:
            raise self.error
        return nullcontext(iter([
            *self.events_before_completion,
            SimpleNamespace(type="response.completed", response=self.response),
        ]))


class HermesAnswerTest(unittest.TestCase):
    def invoke(self, configure=lambda fake: None, auth=lambda runtime: None, argv=(),
               prompt="Synthetic question."):
        fake = FakeTransport()
        configure(fake)

        def answer(question):
            runtime = {"api_key": "synthetic placeholder", "auth_mode": "chatgpt", "base_url": ENDPOINT}
            auth(runtime)
            return RECIPE.answer_once(question, fake, fake.client, runtime, ENDPOINT)

        stdout = io.StringIO()
        code = RECIPE.main(argv, io.StringIO(prompt), stdout, answer)
        return code, stdout.getvalue(), fake

    def test_builds_one_request_with_no_tools_or_session(self):
        code, output, fake = self.invoke()
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output), {"text": "Bench answer.", "tools": []})
        self.assertEqual(fake.build_options["tools"], [])
        self.assertEqual(fake.build_options["provider"], "openai-codex")
        self.assertTrue(fake.build_options["is_codex_backend"])
        self.assertFalse(fake.build_options["replay_encrypted_reasoning"])
        self.assertNotIn("session_id", fake.build_options)
        self.assertEqual(fake.build_options["messages"][-1],
                         {"role": "user", "content": "Synthetic question."})
        settings, = fake.client_calls
        self.assertEqual(settings["max_retries"], 0)
        self.assertEqual(fake.requests, [{"model": "gpt-6.2-sol", "store": False, "stream": True}])

    def test_rejects_provider_override_invalid_auth_and_arguments(self):
        for kwargs in (
            {"auth": lambda runtime: runtime.update(base_url="https://other.invalid")},
            {"auth": lambda runtime: runtime.update(auth_mode="api_key")},
            {"auth": lambda runtime: runtime.update(api_key="")},
            {"argv": ("--profile", "other")},
            {"prompt": ""},
            {"prompt": "x" * (RECIPE.MAX_PROMPT + 1)},
        ):
            with self.subTest(case=kwargs.keys()):
                code, output, fake = self.invoke(**kwargs)
                self.assertEqual(code, 1)
                self.assertEqual(output, "")
                self.assertEqual(fake.client_calls, [])

    def test_rejects_unsafe_wire_payload_before_creating_client(self):
        for change in (
            {"model": "other"}, {"store": True}, {"tools": [{"type": "web_search"}]},
            {"tool_choice": "auto"}, {"extra_body": {"tools": [{"type": "web_search"}]}},
            {"extra_headers": {"Authorization": "unexpected"}},
            {"extra_headers": {"session_id": "unexpected"}},
        ):
            with self.subTest(change=change):
                code, output, fake = self.invoke(lambda f: f.payload.update(change))
                self.assertEqual(code, 1)
                self.assertEqual(output, "")
                self.assertEqual(fake.client_calls, [])

    def test_rejects_response_tools_calls_or_failure(self):
        for change in (
            lambda f: f.response.tools.append({"type": "function"}),
            lambda f: f.response.output.append(SimpleNamespace(type="function_call")),
            lambda f: f.response.output.append(SimpleNamespace(type="web_search_call")),
            lambda f: f.events_before_completion.append(SimpleNamespace(
                type="response.output_item.added", item=SimpleNamespace(type="function_call"),
            )),
            lambda f: f.events_before_completion.append(SimpleNamespace(type="error")),
            lambda f: setattr(f.response, "status", "incomplete"),
            lambda f: setattr(f.response, "output_text", " "),
        ):
            with self.subTest(change=change):
                code, output, fake = self.invoke(change)
                self.assertIn(code, (1, 5))
                self.assertEqual(output, "")
                self.assertEqual(len(fake.requests), 1)

    def test_only_structured_http_429_subscription_limit_returns_exit_75(self):
        for status, body, sdk_code, expected in (
            (429, {"error": {"type": "usage_limit_reached"}}, None, 75),
            (429, {"code": "usage_limit_reached"}, None, 75),
            (429, None, "usage_limit_reached", 75),
            (429, {"error": {"code": "rate_limit_exceeded"}}, None, 3),
            (429, {"error": {"message": "usage_limit_reached"}}, None, 3),
            (429, "usage_limit_reached", None, 3),
            (401, {"code": "usage_limit_reached"}, None, 3),
            (503, None, None, 4),
        ):
            with self.subTest(status=status, body=body, sdk_code=sdk_code):
                code, output, fake = self.invoke(
                    lambda f: setattr(f, "error", HttpError(status, body, sdk_code))
                )
                self.assertEqual(code, expected)
                self.assertEqual(output, "")
                self.assertEqual(len(fake.requests), 1)

    def test_profile_mutation_guard_rejects_writes_and_subprocesses(self):
        RECIPE.prevent_mutations("open", ("unused", "rb", os.O_RDONLY))
        RECIPE.prevent_mutations("os.mkdir", (str(Path(__file__).parent),))
        for event, args in (
            ("open", ("unused", "wb", os.O_WRONLY | os.O_CREAT)),
            ("sqlite3.connect", ("unused",)),
            ("os.rename", ("unused", "also-unused")),
            ("subprocess.Popen", ()),
        ):
            with self.assertRaises(PermissionError):
                RECIPE.prevent_mutations(event, args)

    def test_a_renewed_login_can_be_saved_but_no_program_can_start(self):
        write = ("open", ("auth.json", "w", os.O_WRONLY | os.O_CREAT))
        RECIPE.renewing = True
        try:
            # Python reopens its own new file by number, and then renames it over the old login.
            for event, args in (write, ("open", (3, "w", os.O_WRONLY)), ("os.rename", ("new", "auth.json", -1, -1))):
                RECIPE.prevent_mutations(event, args)
            for event in ("subprocess.Popen", "os.system", "os.exec", "os.startfile", "sqlite3.connect"):
                with self.assertRaises(PermissionError):
                    RECIPE.prevent_mutations(event, ())
        finally:
            RECIPE.renewing = False
        with self.assertRaises(PermissionError):
            RECIPE.prevent_mutations(*write)


class GrokAnswerTest(unittest.TestCase):
    def invoke(self, change=lambda fake: None, runtime=None):
        fake = FakeTransport()
        fake.payload = {"model": "grok-4.6", "store": False}
        change(fake)

        def answer(question, grok=False):
            self.assertTrue(grok)
            return RECIPE.answer_grok(question, fake, fake.client, {
                "provider": "xai-oauth", "api_key": "synthetic placeholder", "base_url": "https://api.x.ai/v1", **(runtime or {})})

        stdout = io.StringIO()
        return RECIPE.main(["grok"], io.StringIO("Synthetic question."), stdout, answer), stdout.getvalue(), fake

    def test_asks_grok_once_with_no_tools(self):
        code, output, fake = self.invoke()
        self.assertEqual((code, json.loads(output)), (0, {"text": "Bench answer.", "tools": []}))
        self.assertEqual(fake.build_options["tools"], [])
        self.assertTrue(fake.build_options["is_xai_responses"])
        self.assertNotIn("session_id", fake.build_options)
        # A plan's login is always asked where the plan counts, whichever address this Hermes names.
        for address in ("https://api.x.ai/v1", "https://cli-chat-proxy.grok.com/v1",
                        "https://api.x.ai/v1/", "https://cli-chat-proxy.grok.com/v1/"):
            _, _, fake = self.invoke(runtime={"base_url": address})
            self.assertEqual(fake.client_calls[0]["base_url"], "https://cli-chat-proxy.grok.com/v1")
        self.assertEqual(fake.requests, [{"model": "grok-4.6", "store": False, "stream": True}])

    def test_refuses_another_login_address_model_or_any_tool_before_asking(self):
        for runtime in ({"provider": "xai"}, {"base_url": "https://example.invalid/v1"}, {"api_key": ""}):
            with self.subTest(runtime=runtime):
                code, output, fake = self.invoke(runtime=runtime)
                self.assertEqual((code, output, fake.client_calls), (1, "", []))
        for change in (
            {"model": "gpt-6.2-sol"}, {"store": True}, {"tools": []}, {"tools": [{"type": "x_search"}]}, {"tool_choice": "auto"},
            {"extra_body": {"search_parameters": {}}}, {"extra_headers": {"x-grok-conv-id": "a"}}, {"previous_response_id": "a"},
        ):
            with self.subTest(change=change):
                code, output, fake = self.invoke(lambda f: f.payload.update(change))
                self.assertEqual((code, output, fake.client_calls), (1, "", []))

    def test_refuses_an_answer_that_used_a_tool(self):
        for kind in ("function_call", "web_search_call", "custom_tool_call"):
            with self.subTest(kind=kind):
                code, output, _ = self.invoke(lambda f: f.response.output.append(SimpleNamespace(type=kind)))
                self.assertEqual((code, output), (1, ""))

    def test_a_used_up_plan_and_a_refused_login_are_told_apart(self):
        for status, body, expected in (
            (429, None, 75), (402, {"code": "personal-team-blocked:spending-limit"}, 75),
            (402, {"error": "Grok Build usage balance exhausted"}, 75), (402, None, 75),
            (403, {"code": "personal-team-blocked:spending-limit"}, 75), (403, {"error": "not allowed"}, 77), (401, None, 77),
            (None, {"error": "You have either run out of available resources"}, 75), (400, None, 3), (426, None, 3), (500, None, 4),
        ):
            with self.subTest(status=status, body=body):
                code, output, fake = self.invoke(lambda f: setattr(f, "error", HttpError(status, body)))
                self.assertEqual((code, output, len(fake.requests)), (expected, "", 1))

    def test_an_answer_that_breaks_off_says_why_by_number_only(self):
        for message, expected in (("", 5), ("personal-team-blocked:spending-limit", 75)):
            with self.subTest(message=message):
                event = SimpleNamespace(type="error", code="x", message=message)
                code, output, _ = self.invoke(lambda f: f.events_before_completion.append(event))
                self.assertEqual((code, output), (expected, ""))
        for name, expected in (("APITimeoutError", 6), ("APIConnectionError", 6), ("APIError", 5), ("Other", 1)):
            self.assertEqual(RECIPE.failure_code(type(name, (Exception,), {})()), expected)

    def test_no_grok_login_says_signed_out(self):
        with tempfile.TemporaryDirectory() as folder, unittest.mock.patch.dict(os.environ, {"LOCALAPPDATA": folder}):
            root = Path(folder) / "copy"
            (root / "app").mkdir(parents=True)
            (root / "app" / "run_agent.py").write_text("")
            answer = lambda prompt, grok=False: RECIPE.installed_answer(prompt, root, grok)
            self.assertEqual(RECIPE.main(["grok"], io.StringIO("Q"), io.StringIO(), answer), 77)
            self.assertEqual(RECIPE.main([], io.StringIO("Q"), io.StringIO(), answer), 1)


if __name__ == "__main__":
    unittest.main()
