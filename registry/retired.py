"""Print the retired register: every record under registry/retired-agents/."""
import argparse
import json

import build


def load_retired(root=None):
    folder = (root or build.REGISTRY) / "retired-agents"
    records = []
    for path in sorted(folder.glob("*.json")):
        item = build.read_json(path)
        if not isinstance(item, dict):
            raise ValueError(f"{path}: expected an object")
        records.append({"id": path.stem, **item})
    return records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    try:
        print(json.dumps({"retired": load_retired()}, indent=2))
    except (OSError, ValueError) as exc:
        parser.exit(1, f"retired: {exc}\n")


if __name__ == "__main__":
    main()
