"""The command line: `python -m ingest <command>`.

    run --config FILE [--batch-size N]     run the pipeline once and print the counters as JSON
    check-config --config FILE             load the settings and print them as JSON
    probe URL                              fetch a URL until it answers (uses the retry settings)
"""

import argparse
import json
import os
import sys

from .config import load
from .errors import IngestError
from .pipeline import build
from .schedule import wait_until_ready


def make_parser():
    parser = argparse.ArgumentParser(prog="ingest", description="Read records, validate them, write them out.")
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run", help="run the pipeline once")
    run.add_argument("--config", required=True, help="settings file (INI)")
    run.add_argument("--batch-size", type=int, help="records per write; overrides the batch_size setting")
    run.add_argument("--quarantine", metavar="PATH", help="keep rejected records in PATH (on_error = quarantine)")
    check = commands.add_parser("check-config", help="load and print the settings")
    check.add_argument("--config", required=True)
    probe = commands.add_parser("probe", help="fetch a URL until it answers")
    probe.add_argument("url")
    probe.add_argument("--attempts", type=int, default=3)
    return parser


def _read(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def main(argv=None, env=None, fetch=None, out=None):
    out = sys.stdout if out is None else out
    env = os.environ if env is None else env
    args = make_parser().parse_args(argv)
    try:
        if args.command == "probe":
            if fetch is None:
                raise IngestError("probe needs a fetch function")
            wait_until_ready(lambda: fetch(args.url, 5.0), attempts=args.attempts)
            print("ready", file=out)
            return 0
        if args.command == "run" and args.quarantine:
            env = {**env, "INGEST_PIPELINE_ON_ERROR": "quarantine", "INGEST_PIPELINE_QUARANTINE_PATH": args.quarantine}
        config = load(_read(args.config), env)
        if args.command == "check-config":
            print(json.dumps(config.as_dict(), indent=2, sort_keys=True), file=out)
            return 0
        pipeline = build(config, fetch=fetch, env=env)
        if args.batch_size is not None:
            pipeline.batch_limit = args.batch_size
        counters = pipeline.run()
        print(json.dumps(counters, sort_keys=True), file=out)
        kept = counters.get("quarantined", 0)
        if kept:
            print(f"ingest: {kept} record{'' if kept == 1 else 's'} quarantined in {config.get('pipeline', 'quarantine_path')}", file=sys.stderr)
        return 0
    except IngestError as error:
        print(f"ingest: {error}", file=sys.stderr)
        return 1
