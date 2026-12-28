#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Edgeweir contributors
"""Run acceptance and authenticate external results through GitHub commit statuses."""

import argparse
import base64
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid

CONTEXT = "edgeweir/instabox-acceptance-v1"
CIRCLE_CONTEXT = "edgeweir/circleci-acceptance-v1"
MAX_AGE = dt.timedelta(days=7)
HEX40 = re.compile(r"^[0-9a-f]{40}$")
DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")


def command(*args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def api(path, data=None, paginate=False):
    args = ["gh", "api", path]
    if paginate:
        args += ["--paginate", "--slurp"]
    if data is not None:
        args += ["--method", "POST", "--input", "-"]
    raw = command(*args, input=json.dumps(data) if data is not None else None)
    return json.loads(raw) if raw else {}


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def now():
    return dt.datetime.now(dt.timezone.utc)


def instant(value):
    if not isinstance(value, str):
        raise ValueError("Invalid acceptance timestamp.")
    parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("Acceptance timestamps require a timezone.")
    return parsed


def policy():
    path = Path(".github/acceptance.json")
    value = json.loads(path.read_text())
    if os.environ.get("GITHUB_REPOSITORY", value["repository"]) != value["repository"]:
        raise ValueError("The acceptance policy names another GitHub repository.")
    value["hash"] = sha256(path.read_bytes() + Path(__file__).read_bytes())
    return value


def write_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, indent=2) + "\n")
    temporary.replace(path)


def summaries(log):
    clean = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", log)
    records = []
    for line in clean.splitlines():
        if re.search(r"(?:\bTests\s+\d+|\b\d+ (?:passed|failed|skipped)\b|^[#ℹ] (?:tests|pass|fail|skipped) \d+|^Ran \d+ tests?)", line):
            records.append(line.strip()[-250:])
    return records


def source():
    if command("git", "status", "--porcelain", "--untracked-files=all"):
        raise ValueError("Acceptance requires a clean committed checkout.")
    return {"sha": command("git", "rev-parse", "HEAD"),
            "tree": command("git", "rev-parse", "HEAD^{tree}")}


def runtime_versions(config):
    versions = {"docker": command("docker", "version", "--format", "{{.Server.Version}}"),
                "compose": command("docker", "compose", "version", "--short"),
                "buildx": command("docker", "buildx", "version")}
    if config.get("node_version"):
        versions["node"] = command("node", "--version").removeprefix("v")
    if config.get("go_version_file"):
        versions["go"] = command("go", "env", "GOVERSION", cwd=Path(config["go_version_file"]).parent)
    return versions


def validate_runtime(tools, config):
    if not isinstance(tools, dict):
        raise ValueError("Invalid acceptance runtime versions.")
    if config.get("node_version") and tools.get("node") != config["node_version"]:
        raise ValueError("Acceptance used a different Node.js version.")
    if config.get("go_version_file"):
        version = re.search(r"^go ([0-9.]+)$", Path(config["go_version_file"]).read_text(), re.M)[1]
        if tools.get("go") != f"go{version}":
            raise ValueError("Acceptance used a different Go toolchain.")


def stage_commands(config, origin):
    if origin != "circleci" or "circle_shards" not in config:
        return config["stages"]
    steps = dict(config["stages"])
    del steps["containers"]
    steps["images"] = "bash scripts/ci-accept.sh images"
    for i in range(1, config["circle_shards"] + 1):
        steps[f"e2e-{i}"] = f"bash scripts/ci-accept.sh shard {i}"
    return steps


def validate(receipt, config, revision, tree, at=None):
    at = at or now()
    if not isinstance(receipt, dict) or receipt.get("format") != 1 or receipt.get("repository") != config["repository"]:
        raise ValueError("Wrong acceptance repository or format.")
    if receipt.get("source") != {"sha": revision, "tree": tree}:
        raise ValueError("Acceptance belongs to another source checkout.")
    if receipt.get("policy") != config["hash"] or receipt.get("origin") not in ("instabox", "circleci"):
        raise ValueError("Acceptance policy or execution origin differs.")
    if receipt["origin"] == "circleci" and not re.fullmatch(r"[1-9][0-9]*", str(receipt.get("job_id", ""))):
        raise ValueError("Missing CircleCI job number.")
    if receipt.get("complete") is not True:
        raise ValueError("Acceptance did not finish successfully.")
    validate_runtime(receipt.get("tools", {}), config)
    started, finished = instant(receipt["started"]), instant(receipt["finished"])
    if (not started <= finished <= at + dt.timedelta(minutes=5)
            or finished - started > dt.timedelta(days=1) or at - finished > MAX_AGE):
        raise ValueError("Acceptance is expired or has invalid timestamps.")
    expected = stage_commands(config, receipt["origin"])
    stages = receipt.get("stages", [])
    if not isinstance(stages, list) or any(not isinstance(s, dict) for s in stages):
        raise ValueError("Invalid acceptance stages.")
    if [s.get("name") for s in stages] != list(expected):
        raise ValueError("Acceptance does not cover every required stage.")
    for stage in stages:
        if (stage.get("exit_code") != 0 or stage.get("command_sha256") != sha256(expected[stage["name"]].encode())
                or not isinstance(stage.get("log_sha256"), str)
                or not re.fullmatch(r"[0-9a-f]{64}", stage["log_sha256"])):
            raise ValueError("Acceptance contains a failed or different command.")
    if config.get("node_revision"):
        expected_node = Path(config["node_revision"]).read_text().strip()
        if receipt.get("node_revision") != expected_node:
            raise ValueError("Acceptance used another node revision.")
    candidate = receipt.get("candidate")
    if candidate is not None and (not isinstance(candidate, dict)
                                  or candidate.get("image") != config.get("image")
                                  or candidate.get("revision") != revision
                                  or candidate.get("platforms") != ["linux/amd64", "linux/arm64"]
                                  or not isinstance(candidate.get("digest"), str)
                                  or not DIGEST.fullmatch(candidate["digest"])):
        raise ValueError("Acceptance names an unexpected candidate image.")
    return receipt


def lookup(config, revision):
    repo = config["repository"]
    statuses = [s for page in api(f"repos/{repo}/commits/{revision}/statuses?per_page=100", paginate=True) for s in page]
    status = next((s for s in statuses if s.get("context") in (CONTEXT, CIRCLE_CONTEXT)), None)
    if not status or status.get("state") != "success" or status.get("creator", {}).get("login") != repo.split("/")[0]:
        return None
    match = re.fullmatch(rf"https://api\.github\.com/repos/{re.escape(repo)}/git/blobs/([0-9a-f]{{40}})", status.get("target_url", ""))
    if not match:
        raise ValueError("Acceptance has no immutable evidence blob.")
    blob = api(f"repos/{repo}/git/blobs/{match[1]}")
    raw = base64.b64decode(blob["content"], validate=False)
    if hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest() != match[1]:
        raise ValueError("Acceptance evidence blob digest differs.")
    commit = api(f"repos/{repo}/git/commits/{revision}")
    receipt = validate(json.loads(raw), config, revision, commit["tree"]["sha"])
    if status["context"] != (CIRCLE_CONTEXT if receipt["origin"] == "circleci" else CONTEXT):
        raise ValueError("Acceptance issuer and receipt differ.")
    if config.get("image") and not receipt.get("candidate"):
        raise ValueError("Complete image acceptance must identify the tested candidate.")
    issued, finished = instant(status["created_at"]), instant(receipt["finished"])
    if issued < finished - dt.timedelta(minutes=5) or issued - finished > MAX_AGE:
        raise ValueError("Acceptance publication time differs from its validity period.")
    recent = api(f"repos/{repo}/actions/workflows/ci.yml/runs?head_sha={revision}&per_page=100")["workflow_runs"]
    if any(r.get("conclusion") == "failure" and instant(r["updated_at"]) > instant(receipt["finished"]) for r in recent):
        raise ValueError("A newer CI failure invalidated this acceptance.")
    return receipt


def ci_run(config, revision):
    repo = config["repository"]
    runs = api(f"repos/{repo}/actions/workflows/ci.yml/runs?head_sha={revision}&per_page=100")["workflow_runs"]
    for run in runs:
        if run["head_branch"] != config["branch"] or run["event"] not in ["push", "workflow_dispatch"]:
            continue
        if run.get("conclusion") != "success":
            return None
        if now() - instant(run["updated_at"]) > MAX_AGE:
            continue
        jobs = [j for page in api(f"repos/{repo}/actions/runs/{run['id']}/jobs?filter=all&per_page=100", paginate=True) for j in page["jobs"]]
        gates = [j for j in jobs if j["name"] == "full-acceptance"]
        if gates and max(gates, key=lambda j: j["run_attempt"])["conclusion"] == "success":
            return run["id"]
    return None


def candidate_run(config, revision, accepted_run=None):
    repo = config["repository"]
    for workflow in ["ci.yml", "image.yml"]:
        runs = api(f"repos/{repo}/actions/workflows/{workflow}/runs?head_sha={revision}&status=success&per_page=30")["workflow_runs"]
        for run in runs:
            if run["head_branch"] != config["branch"] or now() - instant(run["updated_at"]) > MAX_AGE:
                continue
            if workflow == "ci.yml" and run["id"] != accepted_run:
                continue
            artifacts = api(f"repos/{repo}/actions/runs/{run['id']}/artifacts?per_page=100")["artifacts"]
            if any(a["name"] == "candidate-image" and not a["expired"] for a in artifacts):
                return run["id"]
    return None


def publish(receipt_path, config, resume=False):
    if resume and not config.get("resume_image"):
        raise ValueError("This repository does not automatically resume image publication.")
    checkout = source()
    receipt = validate(json.loads(receipt_path.read_text()), config, checkout["sha"], checkout["tree"])
    for stage in receipt["stages"]:
        log = receipt_path.parent / f"{stage['name']}.log"
        if sha256(log.read_bytes()) != stage["log_sha256"]:
            raise ValueError("The original acceptance log is absent or changed.")
    repo = config["repository"]
    if api("user")["login"] != repo.split("/")[0]:
        raise ValueError("Only the repository owner's CI identity may attest acceptance.")
    if api(f"repos/{repo}")["private"] != config.get("private", False):
        raise ValueError("The repository visibility differs from the acceptance policy.")
    if api(f"repos/{repo}/commits/{config['branch']}")["sha"] != checkout["sha"]:
        raise ValueError("Publish acceptance only for the remote default-branch tip.")
    if config.get("image"):
        candidate_dir = receipt_path.parent / "candidate"
        command(sys.executable, "scripts/ci-image.py", "push-candidate", "--directory", str(candidate_dir))
        receipt["candidate"] = json.loads((candidate_dir / "candidate.json").read_text())
        validate(receipt, config, checkout["sha"], checkout["tree"])
    raw = json.dumps(receipt, sort_keys=True, separators=(",", ":"))
    blob = api(f"repos/{repo}/git/blobs", {"content": raw, "encoding": "utf-8"})
    api(f"repos/{repo}/statuses/{checkout['sha']}", {
        "state": "success", "context": CIRCLE_CONTEXT if receipt["origin"] == "circleci" else CONTEXT,
        "description": f"Complete {receipt['origin']} acceptance; source, policy and logs recorded",
        "target_url": f"https://api.github.com/repos/{repo}/git/blobs/{blob['sha']}",
    })
    write_json(receipt_path, receipt)
    if resume:
        api(f"repos/{repo}/actions/workflows/image.yml/dispatches", {"ref": config["branch"]})


def assemble(config, directory):
    checkout = source()
    base = directory / "part-0"
    combined = json.loads((base / "receipt.json").read_text())
    pipeline = os.environ["ACCEPTANCE_PIPELINE_ID"]
    candidate = json.loads((base / "candidate/candidate.json").read_text())
    jobs, stages = [], []
    for i in range(config["circle_shards"] + 1):
        part = directory / f"part-{i}"
        r = json.loads((part / "receipt.json").read_text())
        if (r["source"] != checkout or r["policy"] != config["hash"] or r["origin"] != "circleci"
                or r["pipeline_id"] != pipeline or r["job_id"] in jobs or r["part"] != i
                or r["node_revision"] != combined["node_revision"] or r["candidate"] != candidate
                or r["complete"] is not False or r["repository"] != config["repository"]):
            raise ValueError(f"Unexpected CircleCI checkpoint {i}")
        validate_runtime(r["tools"], config)
        jobs.append(r["job_id"])
        for stage in r["stages"]:
            if stage["name"] not in stage_commands(config, "circleci"):
                raise ValueError("Unknown acceptance stage")
            log = stage["name"] + ".log"
            (directory / log).write_bytes((part / log).read_bytes())
            stages.append(stage)
    combined.pop("part")
    combined.update(stages=stages, complete=True, job_id=os.environ["CIRCLE_BUILD_NUM"],
                    jobs=jobs, finished=now().isoformat())
    validate(combined, config, checkout["sha"], checkout["tree"])
    (base / "candidate").rename(directory / "candidate")
    write_json(directory / "receipt.json", combined)


def run(config, directory, part=None):
    checkout = source()
    origin, job_id = "instabox", os.environ.get("INSTABOX_JOB_ID")
    if os.environ.get("CIRCLECI") == "true":
        if (os.environ.get("CIRCLE_BRANCH") != config["branch"]
                or os.environ.get("CIRCLE_SHA1") != checkout["sha"]
                or os.environ.get("CIRCLE_PROJECT_USERNAME", "") + "/" + os.environ.get("CIRCLE_PROJECT_REPONAME", "") != config["repository"]):
            raise ValueError("Expected CircleCI for this repository's branch tip.")
        origin, job_id = "circleci", os.environ["CIRCLE_BUILD_NUM"]
    elif not Path("/data/locks/heavy.lock").exists():
        raise ValueError("Run acceptance on CircleCI or on InstaBox under the heavy lock.")
    if sys.platform != "linux":
        raise ValueError("Acceptance requires Linux.")
    receipt = {"format": 1, "repository": config["repository"], "source": checkout,
               "policy": config["hash"], "origin": origin, "started": now().isoformat(),
               "run_id": uuid.uuid4().hex, "job_id": job_id,
               "tools": runtime_versions(config),
               "complete": False, "stages": []}
    validate_runtime(receipt["tools"], config)
    if config.get("node_revision"):
        receipt["node_revision"] = Path(config["node_revision"]).read_text().strip()
        node = os.environ.get("EDGEWEIR_NODE_CONTEXT", "../edgeweir-node")
        if command("git", "-C", node, "rev-parse", "HEAD") != receipt["node_revision"] or command("git", "-C", node, "status", "--porcelain"):
            raise ValueError("The node checkout must be clean and match the pinned revision.")
    commands = stage_commands(config, origin)
    if part is not None:
        if origin != "circleci" or not 0 <= part <= config["circle_shards"]:
            raise ValueError("Invalid CircleCI partition")
        shards = command("bash", "scripts/e2e.sh", "--shards").splitlines()
        if [int(s.split()[0]) for s in shards] != list(range(1, config["circle_shards"] + 1)):
            raise ValueError("CircleCI partitions must cover all e2e shards")
        receipt.update(part=part, pipeline_id=os.environ["ACCEPTANCE_PIPELINE_ID"])
        directory = directory / f"part-{part}"
        commands = {k: v for k, v in commands.items()
                    if (k == f"e2e-{part}" if part else not k.startswith("e2e-"))}
    elif origin == "circleci" and config.get("circle_shards"):
        raise ValueError("Use CircleCI partitions")
    directory.mkdir(parents=True, exist_ok=False)
    env = {k: v for k, v in os.environ.items() if k not in ["GH_TOKEN", "GITHUB_TOKEN", "IPINFO_TOKEN"]}
    for key in ["CI_E2E_SECTIONS", "CI_E2E_SHARD", "E2E_SUITE", "E2E_DB_SUFFIX", "CLOUD_BROWSER_RUN_ID", "PROTO_TAG"]:
        env.pop(key, None)
    if part is not None:
        env["E2E_TAG"] = "e2e"
    env["CI_ACCEPTANCE_DIR"] = str(directory.resolve())
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env.setdefault("COMPOSE_PROJECT_NAME", f"ci-accept-{checkout['sha'][:8]}-{int(time.time())}")
    try:
        for name, script in commands.items():
            started = time.monotonic()
            path = directory / f"{name}.log"
            if name == "containers" and config.get("resume_image"):
                try:
                    built_run = candidate_run(config, checkout["sha"])
                    if built_run:
                        command("gh", "run", "download", str(built_run), "--repo", config["repository"],
                                "--name", "candidate-image", "--dir", str(directory / "candidate"))
                        receipt["candidate_origin"] = {"repository": config["repository"], "run_id": built_run}
                except (ValueError, subprocess.CalledProcessError) as error:
                    print(f"No existing Cloud candidate; build it locally: {error}", file=sys.stderr)
            with path.open("w") as log:
                result = subprocess.run(["bash", "-euo", "pipefail", "-c", script], env=env, stdout=log, stderr=subprocess.STDOUT)
            receipt["stages"].append({"name": name, "exit_code": result.returncode,
                                      "seconds": round(time.monotonic() - started, 3),
                                      "command_sha256": sha256(script.encode()), "log_sha256": sha256(path.read_bytes()),
                                      "summaries": summaries(path.read_text(errors="replace"))})
            print(f"{name}: exit {result.returncode} ({receipt['stages'][-1]['seconds']}s)", flush=True)
            receipt["finished"] = now().isoformat()
            write_json(directory / "receipt.json", receipt)
            if result.returncode:
                raise ValueError(f"Acceptance failed: {path}")
    finally:
        subprocess.run(["bash", "-euo", "pipefail", "-c", config["cleanup"]], env=env, check=True)
    if source() != checkout:
        raise ValueError("The checkout changed during acceptance.")
    if part is not None:
        receipt["candidate"] = json.loads((directory.parent / "part-0/candidate/candidate.json").read_text())
        write_json(directory / "receipt.json", receipt)
        return
    receipt["complete"] = True
    receipt["finished"] = now().isoformat()
    validate(receipt, config, checkout["sha"], checkout["tree"])
    write_json(directory / "receipt.json", receipt)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["run", "publish", "lookup", "resolve", "circle"])
    parser.add_argument("--part", type=int)
    parser.add_argument("--directory", type=Path, default=Path(".local/acceptance"))
    parser.add_argument("--sha", default=os.environ.get("GITHUB_SHA"))
    parser.add_argument("--require", action="store_true")
    parser.add_argument("--resume-image", action="store_true")
    args = parser.parse_args()
    config = policy()
    if args.action == "run":
        run(config, args.directory, args.part)
        return
    if args.action == "publish":
        if os.environ.get("CIRCLECI") == "true" and config.get("circle_shards"):
            assemble(config, args.directory)
        publish(args.directory / "receipt.json", config, args.resume_image)
        return
    revision = args.sha or command("git", "rev-parse", "HEAD")
    if not HEX40.fullmatch(revision):
        raise ValueError("Expected a full source commit SHA.")
    if args.action == "circle":
        receipt = lookup(config, revision)
        if not receipt or receipt["origin"] != "circleci":
            raise ValueError("Complete CircleCI acceptance required for this revision.")
        print(json.dumps(receipt))
        return
    result = {"verified": False, "candidate_run_id": "", "candidate_digest": ""}
    try:
        try:
            receipt = lookup(config, revision)
        except (KeyError, ValueError, subprocess.CalledProcessError) as error:
            print(f"No reusable acceptance result: {error}", file=sys.stderr)
            receipt = None
        accepted_run = ci_run(config, revision) if args.action == "resolve" and not receipt else None
        result["verified"] = bool(receipt or accepted_run)
        if result["verified"] and args.action == "resolve" and config.get("image"):
            result["candidate_digest"] = (receipt or {}).get("candidate", {}).get("digest", "")
            if not result["candidate_digest"]:
                result["candidate_run_id"] = str(candidate_run(config, revision, accepted_run) or "")
            if not result["candidate_digest"] and not result["candidate_run_id"]:
                result["verified"] = False
                print("Accepted source has no retained tested candidate; publication remains blocked.", file=sys.stderr)
            if result["verified"]:
                evidence = Path(".local/ci-candidate/verification.json")
                evidence.parent.mkdir(parents=True, exist_ok=True)
                evidence.write_text(json.dumps({"repository": config["repository"], "revision": revision,
                                                "ci_run_id": accepted_run, "instabox": receipt}, indent=2) + "\n")
    except (KeyError, ValueError, subprocess.CalledProcessError) as error:
        result = {"verified": False, "candidate_run_id": "", "candidate_digest": ""}
        print(f"No reusable acceptance: {error}", file=sys.stderr)
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            for key, value in result.items():
                output.write(f"{key}={str(value).lower() if isinstance(value, bool) else value}\n")
    print(json.dumps(result))
    if args.require and not result["verified"]:
        raise ValueError("Complete acceptance for this exact commit is required.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
