#!/usr/bin/env python3
"""Load a seed file ({"projects": [...], "items": [...]}) through the API.

    tools/seed.py seed.json            # uses tools/todo.sh, so the same env/auth
Projects that already exist are skipped; items are always added, so run it once.
"""
import json, subprocess, sys, pathlib

TODO = str(pathlib.Path(__file__).with_name("todo.sh"))

def call(method, path, body=None):
    args = [TODO, method, path] + ([json.dumps(body)] if body is not None else [])
    out = subprocess.run(args, capture_output=True, text=True, check=True).stdout
    return json.loads(out)

seed = json.load(open(sys.argv[1]))
existing = {p["slug"] for p in call("GET", "/projects?archived=1")}
for p in seed.get("projects", []):
    if p["slug"] in existing:
        print("project exists:", p["slug"]); continue
    r = call("POST", "/projects", p)
    print("project:", r.get("slug") or r)
items = seed.get("items", [])
if items:
    r = call("POST", "/items", items)
    if isinstance(r, dict) and r.get("error"):
        sys.exit(f"items failed: {r}")
    print(f"items: {len(r)} added")
