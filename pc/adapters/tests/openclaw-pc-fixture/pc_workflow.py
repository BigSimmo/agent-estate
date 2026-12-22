"""Small branch-name utility used by the synthetic workflow fixture."""
import re


def branch_slug(title: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (title or "").lower()).strip("-")
    return slug or "task"
