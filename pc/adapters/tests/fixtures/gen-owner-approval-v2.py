"""Regenerate owner-approval-v2.fixture.json from ai-rules PR 658's approval_record.py (JOSA-1110).

Usage: python3 gen-owner-approval-v2.py /path/to/ai-rules-checkout > owner-approval-v2.fixture.json

TEST-ONLY key: a throwaway Ed25519 key is generated on every run and discarded. Only its PUBLIC half and the
signed records are written out. It is not a real approval key and must never be added to a real key file.
"""
import base64, json, sys, datetime as dt
sys.path.insert(0, sys.argv[1])
import approval_record as ar
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

priv = Ed25519PrivateKey.generate()
raw_pub = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
KEY = "test-only-k1"
SAID = "2026-12-19T09:00:00+08:00"          # 01:00Z
ISSUED = "2026-12-19T01:00:30+00:00"
VALID_EXP = "2026-12-19T02:00:00+00:00"      # NOW in the tests is 01:30Z
CARD = {"id": "card-1", "question": "Restart test-service-x?", "option": "Yes"}

def mk(rec_id, *, kind="typed", words="yes, restart test-service-x", card=None, targets=("test-service-x",),
       steps=("restart",), risk="low", expires=VALID_EXP, said=SAID, key_id=KEY, extra=None):
    return ar.issue(priv, rec_id=rec_id, kind=kind, claude_msg_id="msg-" + rec_id, said_at=said, issued_at=ISSUED,
                    expires_at=expires, targets=list(targets), steps=list(steps), risk=risk,
                    words=words if kind == "typed" else "", card=card, key_id=key_id, extra=extra)

records = {
    "valid_typed": mk("t1", extra={"channel": "telegram", "chat": "private", "msg_ref": "tg:1", "taken_by": "hermes-cloud",
                                   "asked_by": "openclaw-cloud", "said_at_awst": "2026-12-19 09:00 AWST",
                                   "expires_at_awst": "2026-12-19 10:00 AWST"}),
    "valid_unicode": mk("t2", words="yes \u2014 r\u00e9start \u201ctest-service-x\u201d \U0001F44D"),
    "valid_card": mk("c1", kind="card", card=CARD),
    "expired": mk("x1", said="2026-12-18T09:00:00+08:00", expires="2026-12-18T02:00:00+00:00"),
    "unknown_key": mk("k1", key_id="test-only-unknown"),
    "estop_words": mk("e1", words="yes, release the estop now"),
    "estop_step": mk("e2", steps=("estop-release",), words="yes"),
    "killswitch_target": mk("e3", targets=("kill switch",), words="yes"),
    "card_hard_line": mk("h1", kind="card", card=CARD, risk="hard_line"),
    "typed_hard_line": mk("h2", risk="hard_line", words="yes, send the WA Health letter"),
}
# Variant records (JOSA-1110, PR 648 review fixes): each is validly signed so the refusal fires for the right reason.
REQ = {"target": "test-service-x", "step": "restart"}
variants = {}   # name -> (record, request)
def var(name, rec, req=None):
    records[name] = rec
    variants[name] = (rec, req or REQ)
for n, w in {"words_e_stop_sep": "yes, clear the e_stop", "words_dot_estop": "yes, clear the E.STOP", "words_fullwidth": "yes, lift the \uff45\uff53\uff54\uff4f\uff50",
             "words_zero_width": "yes, lift es\u200btop", "words_emdash": "yes, lift the e\u2014stop", "words_slash": "yes, lift the e/stop",
             "words_endash": "yes, lift the e\u2013stop", "words_agents_resume": "yes, let the agents resume", "words_resume_hermes": "yes, resume hermes",
             "words_kill_underscore": "yes, kill_switch off", "words_unpause": "yes, un-pause it", "words_agent_pause": "yes, Agent_Pause",
             "words_re_enable": "yes, re-enable it", "words_reenable_agent": "yes, reenable agent hermes", "words_unfreeze_agents": "yes, unfreeze agents",
             "words_reactivate_agent": "yes, reactivate agent hermes", "words_turn_agents_back_on": "yes, turn agents back on",
             "words_e_combining_stop": "yes, lift the e\u0301stop",
             "words_restart_agent_hermes": "yes, restart agent hermes", "words_merge_pr": "yes, merge pr",
             "words_clear_pause_hermes": "yes, clear the pause on agent hermes", "words_paused_agents": "yes, paused agents",
             "words_pause_emails": "yes, pause emails", "words_lift_pause": "yes, lift the pause",
             "words_hard_dont": "yes, don\u2019t send the WA Health letter"}.items():
    var(n, mk("v-" + n, words=w))
var("target_reenable", mk("v-t4", targets=("re-enable",), words="yes"), {"target": "re-enable", "step": "restart"})
var("step_unfreeze_agents", mk("v-s3", steps=("unfreeze_agents",), words="yes"), {"target": "test-service-x", "step": "unfreeze_agents"})
var("step_reactivate", mk("v-s4", steps=("Reactivate",), words="yes"), {"target": "test-service-x", "step": "Reactivate"})
var("step_restart_agent_hermes", mk("v-s5", steps=("restart agent hermes",), words="yes"), {"target": "test-service-x", "step": "restart agent hermes"})
var("step_pausedagent", mk("v-s7", steps=("pausedagent",), words="yes"), {"target": "test-service-x", "step": "pausedagent"})
var("step_Paused_Agent", mk("v-s8", steps=("Paused_Agent",), words="yes"), {"target": "test-service-x", "step": "Paused_Agent"})
var("step_pause_emails", mk("v-s9", steps=("pause emails",), words="yes"), {"target": "test-service-x", "step": "pause emails"})
var("target_paused_agents", mk("v-t5", targets=("paused agents",), words="yes"), {"target": "paused agents", "step": "restart"})
var("record_question_owner_only", mk("v-q3", words="yes", extra={"question": "Resume alpha?"}))
var("record_question_pause", mk("v-q4", words="yes", extra={"question": "Clear the pause on agent hermes?"}))
var("record_question_benign", mk("v-q5", words="yes", extra={"question": "Restart test-service-x?"}))
var("hard_typed_dont", mk("v-h3", risk="hard_line", words="don\u2019t send the WA Health letter"), REQ)
var("hard_typed_dont_ascii", mk("v-h4", risk="hard_line", words="don't send the WA Health letter"), REQ)
var("hard_typed_dont_req", mk("v-h5", words="yes, send the WA Health letter"), {**REQ, "hard_line": "wa-health-send"})
var("step_merge_pr", mk("v-s6", steps=("merge pr",), words="yes"), {"target": "test-service-x", "step": "merge pr"})
var("question_turn_back_on", mk("v-q2", kind="card", card=CARD), {**REQ, "question": "Turn agents back on?"})
var("step_estop_release", mk("v-s1", steps=("estop_release",), words="yes"), {"target": "test-service-x", "step": "estop_release"})
var("step_EStopRelease", mk("v-s2", steps=("EStopRelease",), words="yes"), {"target": "test-service-x", "step": "EStopRelease"})
var("target_Agent_Pause", mk("v-t1", targets=("Agent_Pause",), words="yes"), {"target": "Agent_Pause", "step": "restart"})
var("target_emergency_stop", mk("v-t2", targets=("emergency-stop",), words="yes"), {"target": "emergency-stop", "step": "restart"})
var("req_target_resume", mk("v-t3", words="yes"), {"target": "test-service-x", "step": "Resume"})
var("question_resume", mk("v-q1", kind="card", card=CARD), {**REQ, "question": "Resume alpha?"})
var("ordinary_stop_restart", mk("v-o1", words="yes, please stop and restart test-service-x"))
for n, o in {"card_no": "No, decline", "card_cancel": "Cancel", "card_not_now": "Not now", "card_punct_only": "!!!", "card_fullwidth_no": "\uff2e\uff4f",
             "card_show_me_more": "Show me more", "card_ask_codex": "Ask Codex", "card_tap": "tap", "card_dont_curly": "Don\u2019t", "card_dont_approve": "don\u2019t approve", "card_no_quote_thanks": "No \u2019thanks", "card_dont_ascii": "Don't", "card_wont_curly": "Won\u2019t", "card_yes_dont_curly": "Yes, don\u2019t"}.items():
    var(n, mk("v-" + n, kind="card", card={**CARD, "option": o}), {**REQ, "question": CARD["question"]})
for n, o in {"card_yes_restart": "Yes, restart it", "card_ok": "OK", "card_go_ahead": "Go ahead", "card_yes_accent": "Y\u00e9s"}.items():
    var(n, mk("v-" + n, kind="card", card={**CARD, "option": o}), {**REQ, "question": CARD["question"]})

def pyverdict(rec, req):
    try:
        ar.verify(rec, req, public_keys={KEY: priv.public_key()}, agent="openclaw-cloud",
                  now=dt.datetime.fromisoformat("2026-12-19T01:30:00+00:00"))
        return None
    except ar.Refused as e:
        return e.code

STRINGS = ["estop", "e_stop", "e-stop", "e.stop", "e/stop", "e\u2013stop", "e\u2014stop", "E.STOP", "EStopRelease", "estop_release",
           "\uff45\uff53\uff54\uff4f\uff50", "es\u200btop", "es\u00adtop", "es\u2060top", "\ufeffestop", "emergency-stop", "Emergency_Stop",
           "kill_switch", "Kill Switch", "killswitch", "stop all agents", "stop-all-agents", "Agent_Pause", "agent pause", "agents pause", "agentspause",
           "unpause", "un-pause", "Un_Pause", "resume", "Resume alpha?", "resume hermes", "agents resume", "Let the agents resume?", "resumed", "resuming",
           "resumes", "e stops", "estops", "please stop and restart", "Please stop and restart service X?", "yes, restart test-service-x",
           "restart", "stop", "pause the build", "rest op", "e s t o p", "Stra\u00dfe", "\u00dfe stop", "stop\u00df", "\u1e9eestop",
           "\u212aill switch", "\ufb01x", "\u0130 stop", "caf\u00e9 resume", "\u017fstop", "\u0149", "re-sume", "re-enable", "reenable agent", "Re_Enable", "unfreeze agents", "reactivate agent", "turn agents back on", "turn hermes back on",
           "turn back on", "turn it back on please", "e\u0301stop", "es\u0301top", "r\u00e9sume", "reactivated", "unfrozen", "restart agent hermes", "merge pr", "clear the pause on agent hermes", "paused agents", "paused agent", "pausedagent", "Paused_Agent", "pause emails", "pause", "lift the pause", "end the pause now", "cancel pause", "drop all of the pause", "remove one two three four five pause", "paused", "pausing the build", "Don\u2019t", "don\u2019t approve", "No \u2019thanks", "don\u2019t send the WA Health letter", "\u0915\u093f estop", "a\u0903b", "", "   ", "\u2014"]
verdicts = {"strings": [{"s": s, "norm": ar._norm(s), "owner_only": ar.owner_only(s),
                          "owner_only_ident": ar.owner_only(idents=(s,)),
                          "owner_only_ident_with_text": ar.owner_only("x", idents=(s,))} for s in STRINGS],
            "records": {n: {"request": rq, "python": pyverdict(r, rq)} for n, (r, rq) in variants.items()}}
for n in ("valid_typed", "valid_unicode", "estop_words", "estop_step", "killswitch_target", "expired", "unknown_key"):
    verdicts["records"][n] = {"request": REQ, "python": pyverdict(records[n], REQ)}

out = {"_note": "TEST-ONLY. Generated by gen-owner-approval-v2.py from ai-rules PR 658 approval_record.py (68c54ee).",
       "now": "2026-12-19T01:30:00+00:00", "key_id": KEY,
       "public_keys": {KEY: base64.b64encode(raw_pub).decode()},
       "records": records,
       "canonical": {k: ar.canonical(v).decode("utf-8") for k, v in records.items()},
       "python_verdicts": verdicts}
json.dump(out, sys.stdout, ensure_ascii=False, indent=1, sort_keys=True)
print()
