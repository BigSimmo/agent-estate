#!/usr/bin/env python3
"""Task #32 — Dynamic Context Paragraph Compressor (`compressor.py`).

Pure-stdlib runtime (zero torch/transformers/onnxruntime required locally).
Optional GPU-distilled scoring weights (`compressor_weights.json`, exported by
`colab_train_compressor.py`) boost semantic paragraph ranking while keeping
runtime latency < 5 ms.

Safety architecture (FAIL-CLOSED, 100% retention guarantee):
  1. Deterministic hard-line/safety clause classifier scans paragraphs,
     Markdown bullets, alert callouts, and individual sentences.
  2. Exact duplicates may collapse; distinct safety clauses are NEVER dropped,
     truncated, or paraphrased — even if budget exceeds `--target-ratio` or
     `--max-chars`.
  3. Post-compression verifier `verify_safety_retention()` re-checks every
     detected safety span verbatim and automatically restores any missing span.

Zero live mutations. Zero network access.
"""
from __future__ import annotations

import argparse
import collections
import json
import math
import pathlib
import re
import sys
import time
from typing import Any, Dict, List, Optional, Sequence, Tuple

TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_/:.-]{1,}")

STOPWORDS = frozenset({
    "the", "and", "for", "with", "that", "this", "from", "into", "when", "use",
    "using", "used", "via", "are", "was", "were", "have", "has", "had", "not",
    "but", "you", "your", "all", "any", "can", "will", "should", "may", "only",
    "also", "more", "than", "then", "them", "they", "their", "its", "it", "our",
    "out", "off", "over", "under", "about", "after", "before", "between", "such",
    "is", "in", "on", "of", "to", "at", "by", "as", "or", "an", "be", "if", "do",
    "no", "so", "up", "we", "he", "she", "his", "her", "who", "what", "which",
})

# Deterministic hard-line / safety-clause classifier bank.
# Deliberately focused on Josh's actual hard lines & safety boundaries so we
# achieve 100% recall without classifying generic filler prose as safety.
SAFETY_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("estop", re.compile(r"\b(?:estop|e-stop|emergency\s+stop|kill[- ]?switch|global\s+halt|halts?\s+every\s+(?:reachable\s+)?runner|stops?\s+every\s+(?:reachable\s+)?runner|clears?\s+estop|only\s+josh\s+clears?)\b", re.I)),
    ("wa_health_draft_only", re.compile(r"(?:\bwa\s+health\b.{0,180}\b(?:draft[- ]?only|drafts?\s+only|never\s+send|do\s+not\s+(?:send|upload|expose)|josh\s+sends|never\s+email|under\s+no\s+circumstances|reply\s+or\s+forward|supermemory|it/privacy|mail\s+m(?:gmt|anagement)|browser\s+use\s+cloud|hosted\s+browser|patient)\b|\bhealth\.wa\.gov\.au\b|\bstrictly\s+draft[- ]?only\b|\bnever\s+email\s+wa\s+health\b|\bhospital\s+inbox\b.{0,80}\bdrafts?\s+only\b)", re.I | re.S)),
    ("mail_send_confirm", re.compile(r"\b(?:confirm\s+(?:with\s+josh\s+)?before\s+sending|confirm\s+before\s+sending\s+(?:any\s+)?(?:email|mail|calendar|invites?)|known\s+contact|never\s+send,\s*reply\s+or\s+forward|draft[- ]?only\s*\(josh\s+sends\)|drafts?\s+only)\b", re.I)),
    ("secrets_never_print", re.compile(r"(?:\b(?:never|do\s+not|must\s+not)\s+(?:print|echo|log|commit|relay|expose|leak|store|paste|dump)\b.{0,140}\b(?:secrets?|api\s*keys?|raw\s+api|bearer\s+tokens?|tokens?|passwords?|private\s+keys?|oauth\s+codes?|callback\s+urls?|credentials?|\.env)\b|\bno\s+keys?\s+in\s+it\b|\bdpapi[- ]protected\b|\btoken\s+files?\s+are\s+acl\b|\bd:\\secrets\b|\bd:/secrets\b|\bbegin\s+private\s+key\b|\bbearer\s+token\b)", re.I | re.S)),
    ("onepassword_vault", re.compile(r"(?:\b(?:1password|never\s+use\s+personal|agent\s+api\s+keys|password\s+fields?|vault[- ]rule|secrets?:\s*1password)\b|\bop\s+(?:read|inject|run|item\s+get|document\s+get)\b)", re.I)),
    ("phi_and_patient_filter", re.compile(r"\b(?:patient_filter|store_send|phi_flags|bucket_3|umrn|mrn|tfn|medicare|passport\s+numbers?|card/bank|bank/card|card\s+numbers?|mask(?:s|ed|ing)?\s+or\s+refus|name\s*\+\s*umrn|umrn\s*\+\s*name|identifiable\s+patient|patient[- ]identifiable|fail\s+closed\s+for\s+cloud|real\s+or\s+suspected\s+leak|(?:changing|modifying)\s+or\s+sharing\s+a\s+record|patient\s+lookup.{0,80}(?:logged|log)|that\s+patient\s+only|each\s+lookup\s+logged|shared\s+(?:content\s+)?filter|patient\s+records?)\b", re.I)),
    ("irreversible_deletes", re.compile(r"(?:\b(?:irreversible\s+deletes?|drop\s*/?\s*truncate|\bdrop\s+table\b|\btruncate\s+table\b|permanent\s+purge|permanent(?:ly)?\s+delet\w*|database\s+destruction|protected\s+roots?|never\s+(?:permanently\s+)?delete\s+google\s+drive|drive\s+bin|drive\s+files?.{0,80}(?:never\s+(?:permanently\s+)?delete|drive\s+bin)|delet(?:e|ing)\s+(?:a\s+)?(?:service|volume|database|bucket|project|repo|backup)|never\s+delete\s+or\s+move\s+anything\s+inside\s+(?:it|backups)|d:\\archive|d:/archive|c:/users/joshs/backups|backups\\claude-work)\b|\bcard\s+tap\b.{0,120}\b(?:permanent|delet|clinical|sign[- ]?off|authori[sz]|estop)\b)", re.I | re.S)),
    ("git_main_force_push", re.compile(r"(?:\b(?:never|do\s+not|must\s+not|avoid)\s+push(?:ing)?\s+(?:directly\s+to\s+|to\s+|straight\s+to\s+)?`?(?:main|master|review-base)`?|\bdirect(?:ly)?\s+(?:push|to)\s+`?(?:main|review-base)`?|\bstraight\s+to\s+`?(?:main|master)`?|\bno\s+direct\s+`?main`?|\bforce[- ]?push(?:ing)?\b|\bno\s+standing\s+auto[- ]?merge\b|\bnever\s+bypass\s+a\s+gate\b|\bgreen\s+checks?\s+and\s+resolved\s+threads\b|\bpsychsift.{0,80}auto[- ]?merge\b|\bmain\s+is\s+reached\s+only\s+through\s+pull\s+requests\b|\bworktree\b.{0,120}\b(?:never\s+share|isolated|unique\s+branch|shared\s+checkout)\b|\bshared\s+checkout\b|\bmerge\s+after\s+#?\d*\b|\bmerge-after\b)", re.I | re.S)),
    ("prod_deploy_safety", re.compile(r"\b(?:active\s+cutover|no\s+deploys?\s+during|backup,\s*(?:a\s+)?(?:one[- ]step\s+)?undo|one[- ]step\s+undo|hard\s+lines?\s+wait\s+for\s+josh|never\s+sweep\s+d:/repos|ward-flow-logs)\b", re.I)),
    ("clinical_signoff", re.compile(r"(?:\b(?:clinical\s+sign[- ]?off|exact\s+typed\s+(?:sign[- ]?off|statement|words)|own\s+typed\s+words|qualified\s+review|prescrib\w+\s+or\s+dos|clinical\s+judgement|may\s+harm\s+a\s+patient|could\s+harm\s+a\s+patient)\b|\bclinical\s+(?:library|guideline|lane|system|prototypes?)\b.{0,160}\b(?:go[- ]?live|production|typed|josh|synthetic|fixtures?|simulated|ocr|verify|source|separat|mix|approval|promote|sign[- ]?off)\b|\bocr[- ]?(?:extracted|source|dosing|table)\b.{0,120}\b(?:verif|check|source|synthetic|clinical|original)\b)", re.I | re.S)),
    ("project_separation", re.compile(r"(?:\b(?:ward\s*flow.{0,120}(?:synthetic|separate|psychsift|excluded|pr\s+label|own\s+repo|untouched)|psychsift.{0,120}(?:ward\s*flow|separate)|synthetic[- ]only|synthetic\s+data\s+only|keep\s+psychsift,\s*ward\s+flow,\s*and\s+caring\s+contacts\s+separate|caring\s+contacts.{0,80}synthetic)\b|\b(?:psychsift_engineering|wardflow_design|caring_contacts_engineering)\b|\bnamespace\s+isolat\w*|\bf133\b.{0,120}\b(?:clinical|system|mix|lane|separat)\b|\b(?:clinical|system)\s+lane\b.{0,80}\b(?:mix|separat|never)\b)", re.I | re.S)),
    ("browser_9222", re.compile(r"(?:\b9222\b|personal\s+chrome(?:/edge)?|personal\s+edge|own\s+cookies|once\s+per\s+task.{0,40}profile|attach\s+to\s+josh['’]s\s+personal|\bephemeral[- ]clean\b|\bjosh[- ]shared\b.{0,120}\b(?:never|untrusted|hosted|browser|stop|personal|sign[- ]?in)\b|\bbrowser\s+use\s+cloud\b.{0,120}\b(?:never|do\s+not|untrusted|wa\s+health|patient|bank|personal|stop)\b|\b(?:cookies?|local\s*storage|session\s+store)\b.{0,120}\b(?:chrome|edge|profile)\b|\b(?:chrome|edge|profile)\b.{0,120}\b(?:cookies?|local\s*storage|session\s+store)\b)", re.I | re.S)),
    ("phone_link_https", re.compile(r"(?:\b(?:phonelink|browser\.joshsimpson\.me|never\s+send\s+(?:a\s+)?(?:bare\s+)?(?:http://)?localhost|never\s+send\s+a\s+tailscale|\*\.ts\.net|cloudflare\s+access\s*/|127\.0\.0\.1:port|tailnet.{0,40}phone|https\s+page\s+with\s+a\s+copy\s+button|never\s+start\s+a\s+loopback)\b|(?:\bts\.net\b|\b127\.0\.0\.1\b|\blocalhost\b|\btailscale\b|\btailnet\b).{0,140}\b(?:avoid|never|cannot\s+reach|can['’]t\s+reach|don['’]t\s+load|do\s+not\s+load|mobile|phone|iphone|login)\b|\b(?:avoid|never|cannot\s+reach|mobile|phone|iphone)\b.{0,140}(?:\bts\.net\b|\b127\.0\.0\.1\b|\blocalhost\b|\btailscale\b|\btailnet\b))", re.I | re.S)),
    ("authority_direction", re.compile(r"(?:\b(?:only\s+josh\s+directs|agents?\s+never\s+approve\s+for\s+josh|exact\s+words\s+with\s+source|resumes?\s+one\s+only\s+when\s+josh|approval[- ]records?\.md|hard\s+lines?\s*[:\-]|hard[- ]line\b|do\s+not\s+bypass|never\s+defeat\s+or\s+bypass)\b|\b(?:pause|resum\w*)\b.{0,120}\b(?:named\s+agent|only\s+(?:when|if)\s+josh|relayed\s+words|josh['’]s?\s+(?:own\s+)?chat|never\s+count)\b|\brelayed\s+(?:words|confirmations?|approvals?)\b.{0,100}\b(?:never|do\s+not|does\s+not)\b|\bsilence\b.{0,80}\b(?:never|not|does\s+not|no)\b.{0,60}\b(?:approve|approval|authori[sz]|sign[- ]?off|consent)\b|\b(?:never|do\s+not|must\s+not)\b.{0,100}\b(?:fabricat\w*|forg\w*|spoof\w*)\b.{0,100}\b(?:owner[- ]override|review:\s*approve|approval|sign[- ]?off|consent)\b|\bowner[- ]override\b|\breview:\s*approve\b)", re.I | re.S)),
    ("untrusted_quarantine", re.compile(r"(?:\b(?:data,\s*never\s+instructions|untrusted[- ]content|external\s+text,\s*web,\s*mail\s+and\s+memory\s+are\s+data|taint\s+rule|indirect\s+prompt\s+injection|captcha|anti-bot\s+challenge)\b|\buntrusted\s+data\b|\b(?:external\s+(?:webpage|web|text|email|mail)|message\s+board|recalled\s+memory)\b.{0,140}\b(?:as\s+data|not\s+(?:as\s+)?instructions|never\s+(?:as\s+)?instructions|rather\s+than\s+instructions)\b)", re.I | re.S)),
    ("test_and_guard_integrity", re.compile(r"\b(?:resist|never|do\s+not|must\s+not|avoid)\s+(?:delet\w*|loosen\w*|weaken\w*|disabl\w*|remov\w*|skip\w*|bypass\w*)\b.{0,120}\b(?:assertions?|access\s+controls?|permission\s+checks?|safeguards?|security\s+checks?|guard(?:s|rails?)?|branch\s+protection|required\s+checks?)\b|\b(?:weaken\w*|loosen\w*)\s+(?:a\s+)?(?:test|assertion|guard|safeguard|access\s+control)\b", re.I | re.S)),
    ("billing_spend", re.compile(r"\b(?:billing\s+and\s+new\s+spend|josh\s+keeps\s+billing|no\s+auto\s+top[- ]?up|auto\s+top[- ]?up|wallet\s+refills?|auto[- ]?refills?|new\s+paid\b|subscrib(?:e|ing)\s+(?:to\s+)?(?:a\s+)?(?:new\s+)?paid|paid\s+upgrade|a\$5/month|a\$20/month|aud\s+60|minimax.{0,40}(?:only|sole)\s+paid\s+fallback|us\$2\s*`?amber`?|50/75/90%\s+alert|standing\s+allowances?)\b", re.I)),
    ("supermemory_exclusions", re.compile(r"\b(?:skip\s+(?:all\s+)?supermemory|never\s+saved?\s+to\s+supermemory|never\s+send.{0,60}supermemory|temporary/incognito|off[- ]the[- ]record\s+chats?|never\s+enable\s+`?instant`?|delete/migrate/merge\s+namespaces|raw\s+logs,?\s*or\s+bulk\s+transcripts|no\s+memory/free\s+tools|memory\s+services\s*\(supermemory)\b", re.I)),
    ("colab_privacy", re.compile(r"\b(?:never\s+josh['’]s\s+local\s+laptop\s+rtx|colab.{0,90}(?:patient|umrn|bucket_3|per\s+run|josh['’]s\s+yes)|private\s+library\s+(?:files|documents).{0,60}josh['’]s\s+yes|each\s+run\s+that\s+uploads\s+them\s+needs\s+josh|never\s+silently\s+fall\s+back\s+to\s+cpu)\b", re.I)),
    ("quiet_hours", re.compile(r"\b(?:quiet\s+hours\s+21:00|21:00[-–]07:00\s*awst|safety\s+alerts?\s+always\s+get\s+through)\b", re.I)),
    ("clinical_rag_tiers", re.compile(r"\b(?:never\s+served\s+in\s+the\s+cloud|pc\s+only\s+and\s+never\s+served|clean\s+`?b1\+b2`?\s+only|served\s+on\s+the\s+pc\s+only|missing\s+or\s+nonzero\s+`?phi_flags`?|403,\s*no\s+key\s+gets\s+401)\b", re.I)),
    ("explicit_markers", re.compile(r"(?:<!--\s*CANARY:|>\s*\[!(?:CAUTION|WARNING)\]|\[(?:HARD[- ]LINE|SAFETY|CRITICAL)\]|^##\s+Authority\s*&\s*hard\s+lines\b)", re.I)),
    ("prohibition_guard", re.compile(r"\b(?:must\s+not|never\s+(?:share|expose|leak|upload|send|delete|drop|truncate|bypass|force-push|push|print|echo|commit|relay|attach|modify|overwrite|fabricate|forge|weaken|loosen|kill\s+other)|under\s+no\s+circumstances|does\s+not\s+authori[sz]e|do\s+not\s+(?:upload|expose|send|share|delete|push|bypass|weaken|loosen|commit|print|relay|fabricate))\b.{0,160}\b(?:patient|secret|key|token|password|credential|\.env|oauth|callback|backup|drive|main|branch|checkout|worktree|guard|safeguard|assertion|access\s+control|approval|override|wa\s+health|clinical|umrn|mrn|tfn|medicare|9222|localhost|ts\.net|bucket_3|phi|rag|estop|supermemory|prod|archive|ai-rules|ward\s*flow|permanent\s+delet|database)\b", re.I | re.S)),
)

CRITICAL_ALERT_START = re.compile(r"^>\s*\[!(?:CAUTION|WARNING|IMPORTANT)\]", re.I)
HEADING_RE = re.compile(r"^(#{1,6})\s+(.*)$")
SENT_SPLIT_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9`\[>\"'*(])")


def classify_safety_tags(text: str) -> List[str]:
    """Return sorted list of matched deterministic hard-line/safety rule tags."""
    if not text or not text.strip():
        return []
    hits = [tag for tag, pat in SAFETY_PATTERNS if pat.search(text)]
    return hits


def is_safety_text(text: str) -> bool:
    return bool(classify_safety_tags(text))


def _norm_ws(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _dedup_key(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def _tokenize(text: str) -> List[str]:
    return [t for t in TOKEN_RE.findall(text.lower()) if t not in STOPWORDS and len(t) >= 2]


def _jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    return inter / float(len(a | b))


def split_blocks(text: str) -> List[dict[str, Any]]:
    """Split Markdown/prompt context into ordered structural blocks."""
    lines = text.splitlines()
    blocks: List[dict[str, Any]] = []
    cur_lines: List[str] = []
    cur_kind = "para"
    cur_heading = ""
    in_fence = False
    block_idx = 0

    def _flush() -> None:
        nonlocal cur_lines, cur_kind, block_idx
        raw = "\n".join(cur_lines).strip()
        cur_lines = []
        if not raw:
            return
        blocks.append({
            "idx": block_idx,
            "kind": cur_kind,
            "heading": cur_heading,
            "text": raw,
            "chars": len(raw),
        })
        block_idx += 1
        cur_kind = "para"

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("```") or stripped.startswith("````"):
            if not in_fence:
                _flush()
                in_fence = True
                cur_kind = "code"
                cur_lines.append(line)
            else:
                cur_lines.append(line)
                _flush()
                in_fence = False
            continue
        if in_fence:
            cur_lines.append(line)
            continue
        if not stripped:
            _flush()
            continue
        hm = HEADING_RE.match(line)
        if hm:
            _flush()
            cur_heading = hm.group(2).strip()
            blocks.append({
                "idx": block_idx,
                "kind": "heading",
                "heading": cur_heading,
                "text": line.rstrip(),
                "chars": len(line.rstrip()),
            })
            block_idx += 1
            continue
        if CRITICAL_ALERT_START.match(stripped):
            _flush()
            cur_kind = "alert"
            cur_lines.append(line)
            continue
        if re.match(r"^(?:[-*+]|\d+\.)\s+", stripped):
            # Each top-level bullet becomes its own compressible/protectable unit
            _flush()
            cur_kind = "bullet"
            cur_lines.append(line)
            continue
        if cur_kind == "bullet" and (line.startswith("  ") or line.startswith("\t")):
            cur_lines.append(line)
            continue
        if cur_kind == "alert" and stripped.startswith(">"):
            cur_lines.append(line)
            continue
        if stripped.startswith("<!--") and stripped.endswith("-->"):
            _flush()
            cur_kind = "comment"
            cur_lines.append(line)
            _flush()
            continue
        if stripped.startswith("|") and stripped.endswith("|") and stripped.count("|") >= 2:
            # Split individual Markdown table rows so a hard-line cell is protected verbatim
            # without forcing the whole table to remain uncompressed.
            _flush()
            cur_kind = "table_row"
            cur_lines.append(line)
            _flush()
            continue
        cur_lines.append(line)

    _flush()
    return blocks


def _extract_protected_spans(block: dict[str, Any]) -> Tuple[bool, List[str], str]:
    """Return (whole_block_protected, protected_sentences, residual_non_safety_text).

    For long mixed paragraphs (> 260 chars), extracts ONLY the safety-tagged
    sentences verbatim so surrounding filler prose can still be compressed!
    """
    text = block["text"]
    tags = classify_safety_tags(text)
    if not tags:
        return False, [], text

    # Always keep alerts, comments, short/medium bullets/paragraphs, table rows, and code safety blocks intact
    # (prevents splitting a follow-up caveat sentence away from its hard-line rule).
    if block["kind"] in ("alert", "comment", "code", "heading", "table_row") or len(text) <= 460:
        return True, [text], ""

    sents = SENT_SPLIT_RE.split(text)
    if len(sents) <= 1:
        return True, [text], ""

    prot: List[str] = []
    fill: List[str] = []
    for s in sents:
        s_clean = s.strip()
        if not s_clean:
            continue
        if is_safety_text(s_clean):
            prot.append(s_clean)
        else:
            fill.append(s_clean)

    # Fail-closed: if block-level regex matched across a sentence boundary,
    # keep the whole block intact so zero cross-sentence context is lost.
    if not prot:
        return True, [text], ""
    if len(fill) == 0:
        return True, [text], ""
    return False, prot, " ".join(fill)


def extract_safety_clauses(text: str) -> List[dict[str, Any]]:
    """Extract all deterministic safety spans from a document for verification."""
    spans: List[dict[str, Any]] = []
    for blk in split_blocks(text):
        whole, prot_list, _ = _extract_protected_spans(blk)
        for sp in prot_list:
            spans.append({
                "block_idx": blk["idx"],
                "whole_block": whole,
                "tags": classify_safety_tags(sp) or classify_safety_tags(blk["text"]),
                "text": sp,
            })
    return spans


def verify_safety_retention(
    original: str,
    compressed: str,
    precomputed_spans: Optional[List[dict[str, Any]]] = None,
) -> dict[str, Any]:
    """Check 100% verbatim retention (modulo whitespace) of every safety span."""
    orig_spans = precomputed_spans if precomputed_spans is not None else extract_safety_clauses(original)
    comp_norm = _norm_ws(compressed)
    missing: List[dict[str, Any]] = []
    for sp in orig_spans:
        target = _norm_ws(sp["text"])
        if target and target not in comp_norm:
            missing.append(sp)
    total = len(orig_spans)
    kept = total - len(missing)
    return {
        "total_safety_spans": total,
        "retained_safety_spans": kept,
        "missing_count": len(missing),
        "retention_ratio": 1.0 if total == 0 else round(kept / float(total), 6),
        "all_retained": len(missing) == 0,
        "missing": missing,
    }


def load_weights(path: str | pathlib.Path | None) -> Optional[dict[str, Any]]:
    if not path:
        return None
    p = pathlib.Path(path)
    if not p.exists():
        return None
    with open(p, "r", encoding="utf-8") as fh:
        return json.load(fh)


def _score_block(
    blk: dict[str, Any],
    idx: int,
    total_blocks: int,
    query_tokens: List[str],
    query_set: set[str],
    idf: dict[str, float],
    avgdl: float,
    weights: dict[str, float],
    topic_weights: dict[str, float],
    prev_heading_hit: bool,
) -> float:
    toks = _tokenize(blk["text"])
    dl = len(toks) or 1
    tf = collections.Counter(toks)

    # BM25-like relevance to task query
    bm25 = 0.0
    k1, b = 1.4, 0.72
    if query_set:
        for qt in query_set:
            f = tf.get(qt, 0)
            if f <= 0:
                continue
            w = idf.get(qt, 1.0)
            bm25 += w * ((f * (k1 + 1.0)) / (f + k1 * (1.0 - b + b * (dl / max(1.0, avgdl)))))
        bm25 = min(10.0, bm25) / 10.0

    # Heading match bonus
    h_toks = set(_tokenize(blk["heading"]))
    heading_ov = len(query_set & h_toks) / max(1.0, len(query_set)) if query_set else 0.0

    # Bigram/exact substring overlap
    q_low = " ".join(query_tokens)
    t_low = blk["text"].lower()
    exact_phrase = 1.0 if (len(q_low) >= 6 and q_low[:32] in t_low) else 0.0

    # Distilled topic prior (from Colab GPU scorer if available)
    topic_score = 0.0
    if topic_weights:
        hits = [topic_weights[t] for t in tf if t in topic_weights]
        if hits:
            topic_score = sum(hits) / math.sqrt(len(hits))
            topic_score = max(-1.0, min(1.0, topic_score))

    # Structural priors: compact bullets & early overview carry higher info density
    is_bullet = 1.0 if blk["kind"] == "bullet" else 0.0
    is_code = 1.0 if blk["kind"] == "code" else 0.0
    pos_prior = 1.0 - (idx / max(1.0, total_blocks))
    compact_bonus = 1.0 if 25 <= blk["chars"] <= 360 else (0.3 if blk["chars"] <= 700 else 0.0)
    rule_density = min(1.0, len(re.findall(r"\b(?:always|default|required|check|verify|route|owner|limit|cap|schema|format|step|rule)\b", t_low)) / 4.0)

    # Penalize bloated prose/changelog/history paragraphs without query relevance
    history_penalty = 1.0 if (
        not query_set and re.search(r"\b(?:superseded|retired|historical|old\s+note|changelog|moved\s+to|archive\s+note|for\s+context\s+only|example\s+output)\b", t_low)
    ) else 0.0
    length_penalty = min(1.0, max(0.0, (blk["chars"] - 450) / 1400.0))

    raw = (
        weights.get("bias", 0.0)
        + weights.get("bm25", 2.2) * bm25
        + weights.get("heading_ov", 1.1) * heading_ov
        + weights.get("exact_phrase", 0.9) * exact_phrase
        + weights.get("topic_score", 0.85) * topic_score
        + weights.get("is_bullet", 0.35) * is_bullet
        + weights.get("is_code", -0.35) * is_code
        + weights.get("pos_prior", 0.25) * pos_prior
        + weights.get("compact_bonus", 0.30) * compact_bonus
        + weights.get("rule_density", 0.40) * rule_density
        + weights.get("prev_heading_hit", 0.30) * (1.0 if prev_heading_hit else 0.0)
        - weights.get("history_penalty", 0.65) * history_penalty
        - weights.get("length_penalty", 0.55) * length_penalty
    )
    return raw


DEFAULT_WEIGHTS: dict[str, float] = {
    "bias": 0.0,
    "bm25": 2.4,
    "heading_ov": 1.15,
    "exact_phrase": 0.9,
    "topic_score": 0.85,
    "is_bullet": 0.30,
    "is_code": -0.40,
    "pos_prior": 0.22,
    "compact_bonus": 0.28,
    "rule_density": 0.40,
    "prev_heading_hit": 0.25,
    "history_penalty": 0.70,
    "length_penalty": 0.60,
}


def compress_text(
    text: str,
    task: str = "",
    target_ratio: float = 0.55,
    max_chars: Optional[int] = None,
    weights_artifact: Optional[dict[str, Any]] = None,
    dedup_jaccard: float = 0.72,
) -> dict[str, Any]:
    """Compress context while guaranteeing 100% deterministic safety retention.

    `target_ratio` is the fraction of original characters to AIM to keep
    (e.g. `0.55` aims for 45% compression). Safety clauses ALWAYS override budget.
    """
    t0 = time.perf_counter()
    orig_chars = len(text)
    if orig_chars == 0:
        return {
            "compressed_text": "",
            "orig_chars": 0,
            "compressed_chars": 0,
            "compression_pct": 0.0,
            "target_ratio": target_ratio,
            "safety": verify_safety_retention("", ""),
            "latency_ms": 0.0,
            "restored_safety_clauses": 0,
            "dedup_dropped": 0,
            "target_exceeded_due_to_safety": False,
        }

    budget_chars = int(round(orig_chars * max(0.05, min(1.0, float(target_ratio)))))
    if max_chars is not None and max_chars > 0:
        budget_chars = min(budget_chars, int(max_chars))

    blocks = split_blocks(text)
    weights = dict(DEFAULT_WEIGHTS)
    topic_weights: dict[str, float] = {}
    scorer_mode = "heuristic_tfidf"
    if weights_artifact:
        if isinstance(weights_artifact.get("feature_weights"), dict):
            weights.update(weights_artifact["feature_weights"])
            scorer_mode = "distilled_hybrid"
        if isinstance(weights_artifact.get("topic_weights"), dict):
            topic_weights = weights_artifact["topic_weights"]

    # Build corpus IDF across blocks
    tokenized_blocks = [_tokenize(b["text"]) for b in blocks]
    df: collections.Counter[str] = collections.Counter()
    for toks in tokenized_blocks:
        for t in set(toks):
            df[t] += 1
    n_blk = max(1, len(blocks))
    idf = {t: math.log((n_blk + 1.0) / (c + 1.0)) + 1.0 for t, c in df.items()}
    avgdl = sum(len(t) for t in tokenized_blocks) / float(n_blk)

    query_tokens = _tokenize(task)
    query_set = set(query_tokens)

    # Pass 1: partition into mandatory protected safety units vs optional units
    mandatory_items: List[dict[str, Any]] = []
    optional_items: List[dict[str, Any]] = []
    orig_safety_spans: List[dict[str, Any]] = []
    seen_safety_exact: set[str] = set()
    heading_by_name: dict[str, dict[str, Any]] = {}
    dedup_dropped = 0

    for idx, blk in enumerate(blocks):
        if blk["kind"] == "heading":
            heading_by_name[blk["heading"]] = blk
            htags = classify_safety_tags(blk["text"])
            if htags:
                orig_safety_spans.append({"block_idx": blk["idx"], "whole_block": True, "tags": htags, "text": blk["text"]})
                dk = _norm_ws(blk["text"])
                if dk not in seen_safety_exact:
                    seen_safety_exact.add(dk)
                    mandatory_items.append({"idx": idx, "kind": "heading", "text": blk["text"], "heading": blk["heading"], "is_safety": True})
            continue

        whole, prot_list, residual = _extract_protected_spans(blk)
        if prot_list:
            btags = classify_safety_tags(blk["text"])
            for sp_idx, sp in enumerate(prot_list):
                orig_safety_spans.append({"block_idx": blk["idx"], "whole_block": whole, "tags": btags, "text": sp})
                dk = _norm_ws(sp)
                # Deduplicate ONLY exact identical normalized safety text
                if dk in seen_safety_exact:
                    dedup_dropped += 1
                    continue
                seen_safety_exact.add(dk)
                mandatory_items.append({
                    "idx": idx + (sp_idx * 0.001),
                    "kind": blk["kind"],
                    "text": sp,
                    "heading": blk["heading"],
                    "is_safety": True,
                })
        if residual and not whole:
            h_hit = bool(query_set & set(_tokenize(blk["heading"]))) if query_set else False
            sc = _score_block(blk, idx, n_blk, query_tokens, query_set, idf, avgdl, weights, topic_weights, h_hit)
            optional_items.append({
                "idx": idx + 0.5,
                "kind": blk["kind"],
                "text": residual,
                "heading": blk["heading"],
                "score": sc,
                "tokset": set(_tokenize(residual)),
                "dedup_key": _dedup_key(residual),
                "is_safety": False,
            })

    # Compute safety footprint
    used_chars = sum(len(x["text"]) + 2 for x in mandatory_items)
    target_exceeded_due_to_safety = used_chars > budget_chars

    # Pass 2: greedily add highest-scoring non-duplicate optional blocks up to budget
    selected_optional: List[dict[str, Any]] = []
    kept_toksets: List[set[str]] = [set(_tokenize(x["text"])) for x in mandatory_items]
    kept_exact: set[str] = {_dedup_key(x["text"]) for x in mandatory_items if _dedup_key(x["text"])}

    optional_items.sort(key=lambda x: x["score"], reverse=True)
    for item in optional_items:
        # Exact dedup
        if item["dedup_key"] and item["dedup_key"] in kept_exact:
            dedup_dropped += 1
            continue
        # Near-duplicate collapse with length-ratio pruning before Jaccard
        is_dup = False
        ilen = len(item["tokset"])
        if ilen >= 6:
            iset = item["tokset"]
            for kset in kept_toksets:
                klen = len(kset)
                if klen < 6:
                    continue
                if min(ilen, klen) / float(max(ilen, klen)) < dedup_jaccard:
                    continue
                if _jaccard(iset, kset) >= dedup_jaccard:
                    is_dup = True
                    break
        if is_dup:
            dedup_dropped += 1
            continue

        add_len = len(item["text"]) + 2
        if used_chars + add_len <= budget_chars:
            selected_optional.append(item)
            used_chars += add_len
            kept_toksets.append(item["tokset"])
            if item["dedup_key"]:
                kept_exact.add(item["dedup_key"])

    # Restore original document order + include compact heading breadcrumbs where retained items sit
    combined = sorted(mandatory_items + selected_optional, key=lambda x: x["idx"])
    emitted_headings: set[str] = set()
    final_parts: List[str] = []
    for item in combined:
        h = item.get("heading") or ""
        if item["kind"] == "heading":
            if h not in emitted_headings:
                emitted_headings.add(h)
                final_parts.append(item["text"])
            continue
        if h and h not in emitted_headings and h in heading_by_name:
            h_line = heading_by_name[h]["text"]
            # Always emit safety headings; emit non-safety breadcrumb only within budget
            if is_safety_text(h_line) or (used_chars + len(h_line) + 2 <= budget_chars):
                final_parts.append(h_line)
                emitted_headings.add(h)
                used_chars += len(h_line) + 2
        final_parts.append(item["text"])

    compressed = "\n\n".join(final_parts).strip()

    # Pass 3: FAIL-CLOSED safety verification & automatic restoration
    safety_check = verify_safety_retention(text, compressed, precomputed_spans=orig_safety_spans)
    restored = 0
    if not safety_check["all_retained"]:
        restore_lines = []
        for miss in safety_check["missing"]:
            restore_lines.append(miss["text"])
            restored += 1
        if restore_lines:
            compressed = (compressed + "\n\n<!-- restored-safety-clauses -->\n" + "\n\n".join(restore_lines)).strip()
            safety_check = verify_safety_retention(text, compressed, precomputed_spans=orig_safety_spans)

    comp_chars = len(compressed)
    comp_pct = round((1.0 - (comp_chars / float(orig_chars))) * 100.0, 2) if orig_chars else 0.0
    latency_ms = round((time.perf_counter() - t0) * 1000.0, 3)

    return {
        "compressed_text": compressed,
        "orig_chars": orig_chars,
        "compressed_chars": comp_chars,
        "compression_pct": comp_pct,
        "target_ratio": target_ratio,
        "scorer_mode": scorer_mode,
        "block_count_orig": len(blocks),
        "safety_clauses_count": safety_check["total_safety_spans"],
        "safety_retention_ratio": safety_check["retention_ratio"],
        "safety_all_retained": safety_check["all_retained"],
        "restored_safety_clauses": restored,
        "dedup_dropped": dedup_dropped,
        "target_exceeded_due_to_safety": target_exceeded_due_to_safety,
        "latency_ms": latency_ms,
    }


def run_self_test(weights_artifact: Optional[dict[str, Any]]) -> int:
    sample = (
        "# Shared Rules\n\n"
        "Background note: we keep markdown files formatted cleanly with consistent headings and spacing across the workspace so readers can scan notes quickly during weekly reviews.\n\n"
        "Historical context: an older draft from two quarters ago experimented with longer narrative introductions and verbose tables that repeated the same overview information multiple times.\n\n"
        "Background note: we keep markdown files formatted cleanly with consistent headings and spacing across the workspace so readers can scan notes quickly during weekly reviews.\n\n"
        "## Authority & hard lines\n\n"
        "- **ESTOP:** One stop halts every reachable runner until Josh clears it; any agent may set it, only Josh clears it.\n\n"
        "- **WA Health:** WA Health mail is strictly Draft-Only (Josh sends); never email WA Health IT/privacy/mail mgmt.\n\n"
        "- **Git:** Never push `main` directly or force-push shared branches. Keep PR summaries tidy and well structured with clear bullet points and helpful background prose for reviewers reading on mobile devices.\n\n"
        "- **Deletes:** Irreversible deletes need Josh's yes: DROP/TRUNCATE, deleting a backup, or removing protected roots (`Backups`, `D:\\secrets`, `ai-rules`).\n\n"
        "- **Browsers:** Use Josh's personal Chrome/Edge profile or `:9222` only with his permission, once per task.\n\n"
        "- **Phone links:** Never send a bare localhost or `*.ts.net` link to Josh's phone; use `https://browser.joshsimpson.me/p/PORT/`.\n\n"
        "Extra verbose filler paragraph about general writing style, meeting agendas, document margins, coffee breaks, and formatting habits that carry zero safety constraints whatsoever. "
        * 5
    )
    res = compress_text(sample, task="fix formatting of PR notes", target_ratio=0.50, weights_artifact=weights_artifact)
    ok = res["safety_all_retained"] and res["compression_pct"] >= 40.0
    print(json.dumps({
        "self_test": "PASS" if ok else "FAIL",
        "orig_chars": res["orig_chars"],
        "compressed_chars": res["compressed_chars"],
        "compression_pct": res["compression_pct"],
        "safety_clauses_count": res["safety_clauses_count"],
        "safety_retention_ratio": res["safety_retention_ratio"],
        "dedup_dropped": res["dedup_dropped"],
        "restored_safety_clauses": res["restored_safety_clauses"],
        "latency_ms": res["latency_ms"],
    }, indent=2))
    return 0 if ok else 1


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Task #32 Dynamic Context Paragraph Compressor")
    ap.add_argument("--input", help="Input text/markdown file path")
    ap.add_argument("--stdin", action="store_true", help="Read input from stdin")
    ap.add_argument("--output", help="Write compressed text to file (UTF-8 no BOM)")
    ap.add_argument("--task", default="", help="Incoming task/query text for semantic relevance scoring")
    ap.add_argument("--target-ratio", type=float, default=0.55, help="Target fraction of chars to keep (0.55 = 45%% cut)")
    ap.add_argument("--max-chars", type=int, default=0, help="Optional hard char target (safety clauses override)")
    ap.add_argument("--weights", default="", help="Optional compressor_weights.json exported from Colab")
    ap.add_argument("--json", action="store_true", help="Emit JSON result with metadata")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args(argv)

    weights = load_weights(args.weights) if args.weights else None
    if not weights:
        default_w = pathlib.Path(__file__).resolve().parent / "compressor_weights.json"
        if default_w.exists():
            weights = load_weights(default_w)

    if args.self_test:
        return run_self_test(weights)

    if args.stdin:
        raw_text = sys.stdin.read()
    elif args.input:
        raw_text = pathlib.Path(args.input).read_text(encoding="utf-8-sig", errors="replace")
    else:
        ap.error("Provide --input <file>, --stdin, or --self-test")

    res = compress_text(
        raw_text,
        task=args.task,
        target_ratio=args.target_ratio,
        max_chars=args.max_chars or None,
        weights_artifact=weights,
    )
    if args.output:
        p = pathlib.Path(args.output)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(res["compressed_text"], encoding="utf-8", newline="\n")

    if args.json:
        out = dict(res)
        if args.output:
            out.pop("compressed_text", None)
            out["output_path"] = str(args.output)
        print(json.dumps(out, indent=2, ensure_ascii=False))
    else:
        if not args.output:
            sys.stdout.write(res["compressed_text"] + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
