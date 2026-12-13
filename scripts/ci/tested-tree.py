#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Did a green pull_request run already test the tree this push run is about to test?

The first step of a push run in Forgejo Actions. After a fast-forward merge, or a squash of a branch that was up to
date, the pushed commit has exactly the tree the pull request run tested; running every check again only repeats it.

It asks the forge, with the job token, for the pull request merged as this commit, compares the git tree of its head
commit with the tree of this commit (through the API, so no checkout is needed), and reads the head commit's status
for the required check. Only when the trees match and that status is success does it write tested=true to
GITHUB_OUTPUT, so the later steps can be skipped and the jobs still end green. Anything else (another event, no merged
pull request, another tree, a check that is not green, an API or network error) writes tested=false: the run then
runs fully. It always exits 0.

Env: FORGE_URL, JOB_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_EVENT_NAME, GITHUB_OUTPUT (set by the runner), and
REQUIRED_CHECK, the status context of the pull request run that must be green (for example "ci / ci (pull_request)").

Stdlib only, so every CI image with python3 runs it. Several repositories carry this file at
scripts/ci/tested-tree.py; keep the copies identical.
"""
import json
import os
import sys
import urllib.request


def api(path):
    url = os.environ["FORGE_URL"].rstrip("/") + "/api/v1/repos/" + os.environ["GITHUB_REPOSITORY"] + path
    req = urllib.request.Request(url, headers={"Authorization": "token " + os.environ["JOB_TOKEN"],
                                               "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.load(resp)


def tree(sha):
    """The top-level entries of the commit's tree. They fix its git tree id, which the forge API does not return
    (its tree sha field repeats the commit sha), so equal entries mean an equal tree."""
    t = api(f"/git/trees/{sha}?per_page=10000")
    entries = t.get("tree") or []
    if t.get("truncated") or t.get("total_count", len(entries)) != len(entries) or not entries:
        raise ValueError(f"the forge listed the tree of {sha[:10]} incompletely")
    return sorted((e["mode"], e["path"], e["sha"]) for e in entries)


def tested_by():
    """The reason the tree is already tested, or raise / return None when it is not proven."""
    event, sha = os.environ.get("GITHUB_EVENT_NAME"), os.environ.get("GITHUB_SHA")
    check = os.environ.get("REQUIRED_CHECK")
    if event != "push":
        print(f"tested-tree: {event} run, runs fully")
        return None
    if not (sha and check and os.environ.get("JOB_TOKEN") and os.environ.get("FORGE_URL")):
        print("tested-tree: GITHUB_SHA, REQUIRED_CHECK, JOB_TOKEN or FORGE_URL missing, runs fully")
        return None
    pr = api(f"/commits/{sha}/pull")  # the merged pull request whose merge commit is sha (404: none)
    head = pr["head"]["sha"]
    if not pr.get("merged") or pr.get("merge_commit_sha") != sha:
        print(f"tested-tree: PR #{pr['number']} is not merged as {sha[:10]}, runs fully")
        return None
    if tree(sha) != tree(head):
        print(f"tested-tree: the tree of {sha[:10]} differs from the tree of PR #{pr['number']} head {head[:10]} "
              "(the base branch moved on before the merge), runs fully")
        return None
    statuses = [s for s in api(f"/commits/{head}/status").get("statuses") or [] if s.get("context") == check]
    latest = max(statuses, key=lambda s: s.get("id") or 0) if statuses else {}
    if latest.get("status") != "success":
        print(f"tested-tree: {check} on PR #{pr['number']} head {head[:10]} is {latest.get('status', 'missing')}, "
              "runs fully")
        return None
    run = latest.get("target_url") or ""
    if run.startswith("/"):
        run = os.environ.get("GITHUB_SERVER_URL", "").rstrip("/") + run
    return (f"{sha[:10]} has the tree that PR #{pr['number']} (head {head[:10]}) tested: "
            f"{check} success, {run}")


def main():
    try:
        reason = tested_by()
    except Exception as exc:  # fail safe: any doubt means run fully
        print(f"tested-tree: could not prove the tree was tested ({type(exc).__name__}: {exc}), runs fully")
        reason = None
    if reason:
        print("tested-tree: SKIP, " + reason + ". The checks below are skipped and the job ends green.")
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as fh:
            fh.write(f"tested={'true' if reason else 'false'}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
