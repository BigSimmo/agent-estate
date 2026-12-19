"""Daily B7 registry admission gate. Reports counts without exposing inventory."""
from collections import Counter
import sys

from build import load_registry, metadata_gaps


def main():
    registry = load_registry(include_retired=True)
    gaps = metadata_gaps(registry)
    if not registry or not any(registry.values()):
        print("B7 registry metadata FAIL: no items")
        return 1
    counts = Counter(field for fields in gaps.values() for field in fields)
    print(
        f"B7 registry metadata {'FAIL' if gaps else 'PASS'}: "
        f"{sum(map(len, registry.values()))} items, {len(gaps)} incomplete"
    )
    for field, count in sorted(counts.items()):
        print(f"{field}: {count} missing or unverified")
    if "--details" in sys.argv[1:]:
        for item, fields in gaps.items():
            print(f"{item}: {', '.join(fields)}")
    return int(bool(gaps))


if __name__ == "__main__":
    sys.exit(main())

