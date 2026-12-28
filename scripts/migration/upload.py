from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import pathlib
import subprocess
import sys
import tempfile
import time

DEFAULT_ROOT = pathlib.Path("outputs/migrate")
DEFAULT_WORKERS = 5
DEFAULT_RETRIES = 4
DEFAULT_TIMEOUT_SECONDS = 150
DEFAULT_WRANGLER_CMD = ["node", "node_modules/wrangler/bin/wrangler.js"]


def verify_file_sha256(file_path: pathlib.Path, expected_sha256: str, key: str) -> None:
    """Verify downloaded file SHA-256 with an explicit ValueError (never bypassed by python -O)."""
    actual_sha256 = hashlib.sha256(file_path.read_bytes()).hexdigest()
    if actual_sha256 != expected_sha256:
        raise ValueError(
            f"SHA-256 mismatch for {key}: expected {expected_sha256}, got {actual_sha256}"
        )


def run_r2_object(
    action: str,
    key: str,
    file_path: str | pathlib.Path,
    *,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    wrangler_cmd: list[str] | None = None,
) -> None:
    cmd = list(wrangler_cmd or DEFAULT_WRANGLER_CMD) + [
        "r2",
        "object",
        action,
        key,
        "--file",
        str(file_path),
        "--remote",
    ]
    if action == "put":
        cmd.extend(["--content-type", "application/pdf"])
    subprocess.run(
        cmd,
        check=True,
        stdout=subprocess.DEVNULL,
        timeout=timeout,
    )


def verify_remote_object(
    key: str,
    expected_sha256: str,
    *,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    wrangler_cmd: list[str] | None = None,
) -> bool:
    """Fetch remote R2 object and verify its SHA-256 matches expected_sha256."""
    with tempfile.TemporaryDirectory() as tmp:
        downloaded = pathlib.Path(tmp) / "pdf"
        try:
            run_r2_object(
                "get",
                key,
                downloaded,
                timeout=timeout,
                wrangler_cmd=wrangler_cmd,
            )
            verify_file_sha256(downloaded, expected_sha256, key)
            return True
        except Exception as exc:
            print(
                f"[upload] remote verification failed for {key}; will re-upload: "
                f"{type(exc).__name__}: {exc}",
                file=sys.stderr,
                flush=True,
            )
            return False


def upload_document(
    doc: dict,
    *,
    root: pathlib.Path = DEFAULT_ROOT,
    force: bool = False,
    verify_remote: bool = False,
    max_attempts: int = DEFAULT_RETRIES,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    wrangler_cmd: list[str] | None = None,
    sleep_fn=time.sleep,
) -> str:
    key = "course-pdfs/" + doc["r2_key"]
    marker = root / doc["sha256"]
    has_valid_marker = marker.exists() and marker.read_text(encoding="utf-8") == key

    if not force and has_valid_marker:
        if not verify_remote:
            return "skipped"
        if verify_remote_object(
            key,
            doc["sha256"],
            timeout=timeout,
            wrangler_cmd=wrangler_cmd,
        ):
            print(f"{key} (verified)", flush=True)
            return "verified"

    with tempfile.TemporaryDirectory() as tmp:
        downloaded = pathlib.Path(tmp) / "pdf"
        for attempt in range(1, max_attempts + 1):
            try:
                run_r2_object(
                    "put",
                    key,
                    doc["source"],
                    timeout=timeout,
                    wrangler_cmd=wrangler_cmd,
                )
                run_r2_object(
                    "get",
                    key,
                    downloaded,
                    timeout=timeout,
                    wrangler_cmd=wrangler_cmd,
                )
                verify_file_sha256(downloaded, doc["sha256"], key)
                marker.write_text(key, encoding="utf-8")
                print(key, flush=True)
                return "uploaded"
            except Exception as exc:
                print(
                    f"[upload] attempt {attempt}/{max_attempts} failed for {key}: "
                    f"{type(exc).__name__}: {exc}",
                    file=sys.stderr,
                    flush=True,
                )
                if attempt == max_attempts:
                    raise
                sleep_fn(2 ** (attempt - 1))

    raise RuntimeError(f"Exhausted upload retries for {key}")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Upload migration course PDFs to R2 with SHA-256 round-trip verification."
    )
    parser.add_argument(
        "--root",
        type=pathlib.Path,
        default=DEFAULT_ROOT,
        help="Migration staging directory containing docs.json and SHA-256 markers (default: outputs/migrate).",
    )
    parser.add_argument(
        "--verify-remote",
        action="store_true",
        help="When a local marker matches, download from R2 and verify its SHA-256 before skipping upload.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Ignore local markers and re-upload every document.",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=DEFAULT_WORKERS,
        help=f"Number of parallel upload workers (default: {DEFAULT_WORKERS}).",
    )
    parser.add_argument(
        "--retries",
        type=int,
        default=DEFAULT_RETRIES,
        help=f"Maximum upload attempts per document (default: {DEFAULT_RETRIES}).",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help=f"Per-command Wrangler timeout in seconds (default: {DEFAULT_TIMEOUT_SECONDS}).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.workers < 1:
        raise ValueError("--workers must be at least 1")
    if args.retries < 1:
        raise ValueError("--retries must be at least 1")
    if args.timeout <= 0:
        raise ValueError("--timeout must be greater than 0")

    docs = json.loads((args.root / "docs.json").read_text(encoding="utf-8"))
    if not docs:
        return 0

    def run_one(doc: dict) -> str:
        return upload_document(
            doc,
            root=args.root,
            force=args.force,
            verify_remote=args.verify_remote,
            max_attempts=args.retries,
            timeout=args.timeout,
        )

    run_one(docs[0])
    if len(docs) > 1:
        with concurrent.futures.ThreadPoolExecutor(args.workers) as pool:
            list(pool.map(run_one, docs[1:]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

