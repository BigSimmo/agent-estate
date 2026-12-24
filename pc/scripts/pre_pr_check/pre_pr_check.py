"""Offline, advisory pre-PR review. Treat findings as prompts for human verification."""
import argparse
from collections import Counter, defaultdict
from functools import lru_cache
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import shlex
import sys

HERE = Path(__file__).resolve().parent
RULES = Path(os.environ.get("AI_RULES_DIR") or next(
    (p for p in [HERE.parents[2].parent / "ai-rules"] if p.is_dir()), r"C:\Users\joshs\ai-rules"))
CONFIG = HERE.parents[2] / "tools/guard-review/guard-review.config.json"
DOC = re.compile(r"\.(md|mdx|rst|txt|adoc)$", re.I)
TEST = re.compile(r"(^|/)test_[^/]+|[._-](test|spec|tests)\.[^/]+$", re.I)
CODE = re.compile(r"\.(py|m?js|cjs|ts|tsx|sh|ps1|ya?ml|rb|go|rs)$", re.I)
RULE_FILE = re.compile(r"(^|/)(global-rules|working-rules|core|public-rules|agent-contract)\.md$|(^|/)public/(rules|adapters)/", re.I)
MODEL_GUARD = re.compile(r"estop|e-stop|hardstop|hard-stop|guard|safety|protect|phi|secret|credential|auth|permission|oauth|token|filter", re.I)
MODEL_RULES = re.compile(r"global-rules|working-rules|agent-contract|manifest|standing-decisions|core\.md|rules\.json|agents\.md|claude\.md|gemini\.md", re.I)
MODEL_WORKFLOW = re.compile(r"\.github/workflows/|\.githooks/|hooks?/|hook", re.I)
MODEL_WRITE = re.compile(r"live|restart|deploy|sidecar|worker|cron|watchdog|sweeper|merge|apply|migrate|proxy|write|sync", re.I)
MODEL_DOC = re.compile(r"\.(?:md|txt|rst)$", re.I)
LIVE = re.compile(r"\b(?:update_task|put_issue|patch_issue|post_comment|delete_issue|remove_item|assign_task|reassign|write_(?:text|bytes)|os\.(?:remove|unlink)|systemctl\s+(?:start|stop|restart)|(?:api|client|session)\.(?:post|put|patch|delete)|method\s*:\s*['\"](?:POST|PUT|PATCH|DELETE)['\"])", re.I)
AUTH = re.compile(r"^AUTHOR-AGENT:\s*[a-z][a-z0-9_-]*(?:\s*)$", re.I | re.M)
DEPENDENCY = re.compile(r"\bmerge[ -]after\s+#\d+\b", re.I)
SHA = r"[0-9a-f]{40}"
SEVERITY = {"none": 0, "warn": 1, "high": 2, "critical": 3}
RISK = {"low": 0, "high": 1, "top": 2}


@lru_cache
def load_shared(relative):
    path = RULES / relative
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[path.stem] = module
    spec.loader.exec_module(module)
    return module


@lru_cache
def privacy_policy():
    patient = load_shared("patient_filter.py")
    spec = RULES / "sensitive-patterns.json"
    if not spec.is_file():
        raise OSError("privacy policy unavailable")
    loaded = patient.load_patient_spec(spec)
    if loaded.get("degraded"):
        raise ValueError("privacy policy degraded")
    return patient, loaded


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def path_name(raw, prefix=False):
    value = raw.split("\t", 1)[0]
    if value.startswith('"') and value.endswith('"'):
        # Git quotes non-ASCII path bytes with octal escapes.
        parts = re.findall(r"\\[0-7]{3}|\\.|[^\\]+", value[1:-1])
        value = b"".join(bytes([int(part[1:], 8)]) if re.fullmatch(r"\\[0-7]{3}", part)
                         else json.loads('"' + part + '"').encode() if part.startswith("\\")
                         else part.encode() for part in parts).decode("utf-8")
    if value == "/dev/null":
        return None
    if prefix and value.startswith(("a/", "b/")):
        value = value[2:]
    return value.replace("\\", "/").removeprefix("./")


def parse_diff(diff, supplied):
    files = dict.fromkeys(filter(None, (path_name(path) for path in supplied)))
    hunks = defaultdict(list)
    block = None
    path = None
    added = removed = old_left = new_left = 0
    lines = diff.splitlines()
    for index, line in enumerate(lines):
        # Lines still owed to the current hunk are content, whatever they look like.
        sign = line[:1] or " "
        in_old, in_new = sign in ("-", " "), sign in ("+", " ")
        if (in_old or in_new) and old_left >= in_old and new_left >= in_new:
            old_left -= in_old
            new_left -= in_new
            if line:
                block.append((sign, line[1:]))
                added += sign == "+"
                removed += sign == "-"
            continue
        if line.startswith("diff --git "):
            old_left = new_left = 0
            block = None
            path = None
            parts = shlex.split(line, posix=False)
            names = parts[2:] if len(parts) == 4 else []
            for name in names:
                path = path_name(name, prefix=True)
                if path:
                    files[path] = None
        elif line.startswith(("rename from ", "rename to ", "copy from ", "copy to ")):
            path = path_name(line.split(" ", 2)[2])
            if path:
                files[path] = None
        elif line.startswith("@@ "):
            block = []
            hunks[path].append(block)
            counts = re.match(r"@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@", line)
            old_left, new_left = (int(n or 1) for n in counts.groups()) if counts else (0, 0)
        elif (line.startswith("--- ") and index + 1 < len(lines) and lines[index + 1].startswith("+++ ")) or (
                line.startswith("+++ ") and index > 0 and lines[index - 1].startswith("--- ")):
            block = None
            path = path_name(line[4:], prefix=True)
            if path:
                files[path] = None
        elif block is not None and line[:1] in {"+", "-", " "}:
            block.append((line[0], line[1:]))
            added += line[0] == "+"
            removed += line[0] == "-"
        elif line.startswith(("--- ", "+++ ")):
            path = path_name(line[4:], prefix=True)
            if path:
                files[path] = None
    return list(files), hunks, added, removed


def visible_lines(text):
    lines = text.splitlines()
    index = 0
    while index < len(lines):
        opening = re.fullmatch(r"([~]{3,}|[\x60]{3,})[^\r\n]*", lines[index])
        if opening:
            fence = opening[1]
            for closing in range(index + 1, len(lines)):
                if re.fullmatch(re.escape(fence[0]) + "{" + str(len(fence)) + r",}[ \t]*", lines[closing]):
                    index = closing + 1
                    break
            else:
                yield lines[index]
                index += 1
        else:
            yield lines[index]
            index += 1


def has_word(path, words):
    tokens = lambda value: " ".join(re.findall(r"[^/._\-\s]+", value.lower()))
    rendered = " " + tokens(path) + " "
    return any(" " + tokens(word) + " " in rendered for word in words)


@lru_cache
def risk_config():
    return read_json(CONFIG)


def risk_for(path, repo):
    low = path.lower()
    base = low.rsplit("/", 1)[-1]
    if repo.lower().split("/")[-1] == "ai-rules":
        canonical = load_shared("scripts/agent_approved_merge.py")
        if canonical.top_risk_paths([path]):
            return "top"
        if canonical.high_risk_paths([path]):
            return "high"
        return "low" if canonical.never_reviewed(path) or CODE.search(path) else "high"
    config = risk_config()
    explicit = low in config["paths"] or base in config["basenames"]
    owner = (low in config["ownerWordsPaths"] or base in config["ownerWordsBasenames"]
             or has_word(low, config["ownerWordsWords"]))
    if owner:
        return "top"
    if not explicit and not low.startswith((".github/", ".githooks/")) and (DOC.search(path) or TEST.search(path)
                         or low.endswith(".json") and low.startswith(tuple(config["recordPrefixes"]))):
        return "low"
    if (low in config["topPaths"] or low.startswith(tuple(config["topPrefixes"]))
            or has_word(low, config["topWords"] + config["topSegments"] + config["topCodeWords"])):
        return "top"
    if explicit or low.startswith(tuple(config["prefixes"])) or has_word(low, config["words"]):
        return "high"
    return "low" if CODE.search(path) or low.endswith((".json", ".html", ".css")) else "high"


def predict(model, files, body, diff, comments, adds, dels):
    joined = "\n".join([body, diff, " ".join(files), *comments])
    features = {
        "file_count_log": math.log1p(len(files)),
        "churn_log": math.log1p(adds + dels),
        "dir_spread_log": math.log1p(len({str(Path(path).parent) for path in files})),
        "has_guard_word": bool(MODEL_GUARD.search(joined)),
        "has_rules_file": any(MODEL_RULES.search(path) for path in files),
        "has_workflow_or_hook": any(MODEL_WORKFLOW.search(path) for path in files),
        "has_live_write_hint": bool(MODEL_WRITE.search(joined)),
        "missing_author_agent": "author-agent:" not in body.lower(),
        "has_merge_after": bool(re.search(r"merge[ -]after", joined, re.I)),
        "is_docs_only": bool(files) and all(MODEL_DOC.search(path) for path in files),
    }
    names = model["feature_names"]
    means, stds, weights = (model[key] for key in ("feature_mean", "feature_std", "weights"))
    if (model["model_status"] != "calibrated_monotonic_v2"
            or set(names) != features.keys() or len(names) != len(means) or len(names) != len(stds)):
        raise ValueError("Unexpected model")
    score = float(model["bias"]) + sum(float(weights[name]) * (features[name] - float(means[i]))
                                      / max(float(stds[i]), 1e-6) for i, name in enumerate(names))
    if not math.isfinite(score) or float(model["recommended_threshold"]) != 0.55:
        raise ValueError("Invalid model")
    return math.exp(-max(0, -score)) / (1 + math.exp(-abs(score)))


def live_findings(path, hunks, add):
    for hunk in hunks:
        current = [line for sign, line in hunk if sign != "-"]
        context = "\n".join(current)
        positions = [i for i, (sign, line) in enumerate((p for p in hunk if p[0] != "-"))
                     if sign == "+" and LIVE.search(line) and not line.lstrip().startswith(("#", "//"))]
        if not positions:
            continue
        for pos in positions:
            line = current[pos]
            before = "\n".join(current[max(0, pos - 14):pos])
            local = re.split(r"(?mi)^[ \t]*(?:export[ \t]+)?(?:async[ \t]+)?(?:def|function)\s+\w+\s*\(", before)[-1]
            if not re.search(r"(?:assert|read|check|refresh)\w*_?estop\w*\s*\(|\bestop\w*\.\w+\(", local, re.I):
                add("missing_estop_reread", "high", "Re-read ESTOP immediately before the added live write.", path)
            if not re.search(r"(?:get|fetch|read|reload|refetch)_?(?:task|issue|state|current|fresh)|if.match|expected.version", before, re.I):
                add("missing_fresh_reread", "warn", "Verify fresh state immediately before writing.", path)
            if re.search(r"['\"](?:priority|title|labels|assigneeUserId)['\"]\s*:|\bput_issue\(", line, re.I):
                add("overwrites_human_fields", "high", "Preserve fields set by a person when constructing the update.", path)
            if re.search(r"\b(?:project|assignee|agent)\b", line, re.I):
                if not re.search(r"(?:parked|deferred).{0,100}(?:continue|return|skip)|(?:continue|return|skip).{0,100}(?:parked|deferred)", before, re.I | re.S):
                    add("touches_parked_deferred", "warn", "Verify the write skips parked and deferred tasks.", path)
                if not re.search(r"available|healthy|runnable|online", before, re.I):
                    add("unavailable_agent", "warn", "Check the target agent is available before assigning work.", path)
            if re.search(r"\b(?:dry.run|report)\b", context, re.I):
                write_indent = len(line) - len(line.lstrip())
                guarded = any(
                    len(match["indent"]) == write_indent and len(match["inner"]) > write_indent
                    for match in re.finditer(
                        r"(?mi)^(?P<indent>[ \t]*)if[ \t]+"
                        r"(?:dry.run|(?:mode[ \t]*==[ \t]*['\"]report['\"]|mode[ \t]*!=[ \t]*['\"]live['\"]))"
                        r"[ \t]*:[ \t]*\n(?P<inner>[ \t]+)return\b", before)
                )
                if not guarded:
                    add("report_mode_write_leak", "high", "Trace each report or dry-run branch to verify it cannot write.", path)
            elif re.search(r"\b(?:update_task|patch_issue|post_comment|put_issue|reassign)\b", line, re.I):
                add("report_mode_default", "warn", "Verify new live automation defaults to report mode.", path)
            if re.search(r"(?mi)^\s*(?:except\b[^\n]*:|catch\b[^\n]*)\s*\n\s*return\s+(?:True|true|allow)\b", context):
                add("fail_open_on_unreadable_state", "high", "Stop on unreadable or invalid state.", path)


def analyze(diff, files, body, comments, repo, model):
    findings = {}
    def add(rule, severity, fix, path=None):
        findings[(rule, path)] = dict(id=rule, severity=severity, file=path,
                                     rule_ref="docs/KNOWN-BUILD-PROBLEMS.md",
                                     message=rule.replace("_", " "), fix=fix)

    patient, policy = privacy_policy()
    privacy = patient.check_object_patient_data(
        {"diff": diff, "files": files, "pr_body": body, "comments": comments, "repo": repo},
        tier="store_send", spec=policy, switch_state=(True, True))
    if privacy["degraded"]:
        raise ValueError("Privacy policy degraded")
    if privacy["blocked"]:
        add("sensitive_content", "critical", "Remove sensitive data and follow the shared screening workflow.")
        return result("withheld", [], 0, 0, "top", None, list(findings.values()))

    files, hunks, adds, dels = parse_diff(diff, files)
    lowfiles = [path.lower() for path in files]
    texts = [body, *comments]
    visible = [line for text in texts for line in visible_lines(text)]
    metadata = "\n".join(visible)
    overall = max((risk_for(path, repo) for path in files), key=RISK.get, default="high")
    for level in ("high", "top"):
        if re.search(r"(?mi)^RISK:\s*" + level + r"\b", metadata) and RISK[level] > RISK[overall]:
            overall = level

    for line in visible:
        if re.search(r"\bREVIEW:\s*CHANGES\b", line, re.I):
            if re.fullmatch(r"REVIEW:\s*CHANGES(?:\s+" + SHA + r")?\s*", line, re.I):
                add("active_changes_verdict", "high", "Resolve the open changes verdict before any merge.")
            else:
                add("review_changes_in_prose", "high", "Use ordinary prose when discussing a changes verdict.")
        if re.match(r"^\s+(?:REVIEW|REVIEWER|SELF-REVIEW):", line, re.I):
            add("indented_verdict", "high", "Put actual control lines in column zero.")
        if re.match(r"^(?:REVIEW:\s*APPROVE|SELF-REVIEW:\s*PASS)\b", line, re.I) and not re.fullmatch(
                r"(?:REVIEW:\s*APPROVE|SELF-REVIEW:\s*PASS)\s+" + SHA + r"\s*", line, re.I):
            add("invalid_approval_line", "high", "Use one full SHA and place conditions on a separate line.")
        if re.match(r"^REVIEWER:", line, re.I) and not re.fullmatch(r"REVIEWER:\s*[a-z][a-z0-9_-]*\s*", line, re.I):
            add("invalid_reviewer", "high", "Supply one reviewer agent identifier.")

    if not AUTH.search(body):
        add("missing_author_agent", "warn", "Name the owning agent in the PR body.")
    if files and overall != "low" and not re.search(r"(?mi)^REVIEW:\s*APPROVE\s+" + SHA + r"\s*$", metadata):
        add("independent_review", "warn", "Confirm the required independent verdict on the current head before merging.")
    if DEPENDENCY.search(metadata):
        add("merge_after_ignored", "warn", "Verify the named prerequisite PR has merged before merging this one.")
    if any(RULE_FILE.search(path) for path in files) and not any(Path(path).name == "adapter-manifest.json" for path in lowfiles):
        add("missing_refresh_manifest", "high", "Refresh the manifest and include it in the same PR.")
    if len({path.split("/")[0] for path in lowfiles if not DOC.search(path) and not TEST.search(path)}) >= 4:
        add("bundled_multi_concern_pr", "warn", "Check whether the changes need separate PRs.")
    if any(has_word(path, ["patient", "clinical"]) for path in lowfiles) and any(
            has_word(path, ["guard", "hook"]) for path in lowfiles):
        add("clinical_system_lane_mix", "high", "Review clinical and system guard changes in their respective project lanes.")

    for path, chunks in hunks.items():
        if not path or not CODE.search(path) or DOC.search(path) or TEST.search(path):
            continue
        added = "\n".join(line for hunk in chunks for sign, line in hunk if sign == "+")
        live_findings(path, chunks, add)
        if re.search(r"\b(?:git\s+push\b[^\n]*(?:--force(?:-with-lease)?\b|\s-f\b|[ :/]main\b)|git\s+push\s+[^ \n]+\s+\+)", added, re.I):
            add("direct_push_or_force_push", "critical", "Push a dedicated feature branch through a PR.", path)
        if re.search(r"\bmerge_all_green\b|gh\s+pr\s+list[^\n]*\|\s*(?:xargs|while)", added, re.I):
            add("batch_green_merge", "high", "Evaluate requirements and merge one named PR at a time.", path)
        if re.search(r"checkout['\"\s,]+-B\b|switch['\"\s,]+-C\b", added) and not re.search(r"worktree\s+add", added):
            add("shared_checkout_hazard", "high", "Give each worker its own worktree and branch.", path)
        if re.search(r"(?mi)^\s*(?:except\b[^\n]*:|catch\b[^\n]*)\s*\n\s*return\s+(?:True|true|allow)\b", added):
            add("fail_open_on_unreadable_state", "high", "Stop on unreadable or invalid state.", path)
        if re.search(r"\b(?:HIGH_RISK|RISK_FILES)\s*=\s*[\[{]", added) and re.search(r"\b(?:risk_of|classify|risk)\b", added):
            add("hand_listed_risk_filenames", "warn", "Use the canonical path-kind and token policy.", path)
        if repo.lower().split("/")[-1] in {"psychsift", "database"} and re.search(r"gh\s+pr\s+merge\b[^\n]*--auto\b", added):
            add("psychsift_auto_merge_violation", "high", "Keep PsychSift merge authorization explicit.", path)

    if re.search(r"(?mi)^OWNER-OVERRIDE:", metadata) and not re.search(r"(?mi)^JOSH-WORDS:", metadata):
        add("owner_override_without_words", "high", "Bind the owner's actual instructions to the current head.")
    for text in texts:
        verdict = "\n".join(visible_lines(text))
        if not re.search(r"(?mi)^REVIEW:\s*APPROVE\s+" + SHA + r"\s*$", verdict):
            continue
        author = re.search(r"(?mi)^AUTHOR-AGENT:\s*(\S+)", body)
        reviewers = re.findall(r"(?mi)^REVIEWER:\s*(\S+)", verdict)
        if author and author[1].lower() in [r.lower() for r in reviewers]:
            add("same_agent_review", "high", "Use a reviewer independent of the author when approval is needed.")

    prob = predict(model, files, body, diff, comments, adds, dels)
    return result(repo, files, adds, dels, overall, prob, list(findings.values()))


def result(repo, files, adds, dels, risk, prob, findings):
    counts = Counter(finding["severity"] for finding in findings)
    return dict(schema_version=1, repo=repo, overall_risk=risk, files_checked=len(files),
                total_added=adds, total_deleted=dels, severity_counts={key: counts[key] for key in
                ("critical", "high", "warn")}, predicted_finding_risk_prob=prob,
                model_loaded=prob is not None, advisory_model_flag=None if prob is None else prob >= 0.55,
                findings=findings)


def comments_from(text):
    if not text.lstrip().startswith(("[", "{")):
        return [text] if text else []
    value = json.loads(text)
    if isinstance(value, dict):
        value = value.get("comments", [value])
    if not isinstance(value, list):
        raise ValueError("Comments must be a list")
    return [comment if isinstance(comment, str) else comment["body"] for comment in value]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--diff", required=True, help="Diff file or - for stdin")
    parser.add_argument("--files", nargs="*", default=[])
    parser.add_argument("--pr-body", type=Path)
    parser.add_argument("--comments", type=Path)
    parser.add_argument("--repo", default="agent-estate")
    parser.add_argument("--model", type=Path, default=HERE / "catcher_model.json")
    parser.add_argument("--fail-on", choices=SEVERITY, default="none")
    parser.add_argument("--format", choices=("json", "text"), default="text")
    args = parser.parse_args(argv)
    try:
        diff = sys.stdin.read() if args.diff == "-" else Path(args.diff).read_text(encoding="utf-8-sig")
        body = args.pr_body.read_text(encoding="utf-8-sig") if args.pr_body else ""
        comments = comments_from(args.comments.read_text(encoding="utf-8-sig")) if args.comments else []
        report = analyze(diff, args.files, body, comments, args.repo, read_json(args.model))
    except (OSError, TypeError, ValueError, KeyError, AttributeError, ImportError, RuntimeError) as exc:
        print(f"Pre-PR check could not complete ({type(exc).__name__}).", file=sys.stderr)
        return 3
    if args.format == "json":
        print(json.dumps(report))
    else:
        print(f"Risk: {report['overall_risk']}. Model probability: {report['predicted_finding_risk_prob']}.")
        for finding in report["findings"]:
            print(f"{finding['severity']} {finding['id']}: {finding['fix']}")
    threshold = SEVERITY[args.fail_on]
    maximum = max((SEVERITY[f["severity"]] for f in report["findings"]), default=0)
    return (2 if maximum == 3 else 1) if threshold and maximum >= threshold else 0


if __name__ == "__main__":
    raise SystemExit(main())
