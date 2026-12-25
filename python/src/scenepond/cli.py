"""Command-line interface (`scenepond` / `uvx scenepond`) emitting pure JSON on stdout."""

from __future__ import annotations

import argparse
import json
import mimetypes
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from .client import ScenepondAPIError, ScenepondClient


def _coerce_value(raw: str) -> Any:
    lowered = raw.strip()
    if lowered == "true":
        return True
    if lowered == "false":
        return False
    try:
        if "." in lowered:
            return float(lowered)
        return int(lowered)
    except ValueError:
        pass
    if (lowered.startswith("[") and lowered.endswith("]")) or (
        lowered.startswith("{") and lowered.endswith("}")
    ):
        try:
            return json.loads(lowered)
        except ValueError:
            return raw
    return raw


def _parse_params(param_items: List[str], params_json: Optional[str]) -> Dict[str, Any]:
    merged: Dict[str, Any] = {}
    if params_json:
        loaded = json.loads(params_json)
        if not isinstance(loaded, dict):
            raise ScenepondAPIError("--params-json must decode to a JSON object.")
        merged.update(loaded)
    for item in param_items:
        if "=" not in item:
            raise ScenepondAPIError(f"Expected key=value in --param, got: {item!r}")
        key, raw_val = item.split("=", 1)
        clean_key = key.strip()
        if not clean_key:
            raise ScenepondAPIError(f"Empty parameter name in --param: {item!r}")
        merged[clean_key] = _coerce_value(raw_val)
    return merged


def _extension_for_artifact(artifact: Dict[str, Any]) -> str:
    mime = str(artifact.get("mime_type") or "").split(";")[0].strip().lower()
    if mime == "video/mp4":
        return ".mp4"
    if mime == "image/png":
        return ".png"
    if mime in ("image/jpeg", "image/jpg"):
        return ".jpg"
    if mime == "image/webp":
        return ".webp"
    ext = mimetypes.guess_extension(mime) if mime else None
    return ext or ".bin"


def _save_task_artifacts(
    client: ScenepondClient,
    task_id: str,
    out_dir: str,
) -> List[str]:
    artifacts = client.list_artifacts(task_id)
    saved: List[str] = []
    base = Path(out_dir).expanduser().resolve()
    for idx, art in enumerate(artifacts):
        ext = _extension_for_artifact(art)
        suffix = f"-{idx + 1}" if len(artifacts) > 1 else ""
        dest = base / f"{task_id}{suffix}{ext}"
        saved.append(client.download_artifact(art["content_url"], str(dest)))
    return saved


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="scenepond",
        description="Official Scenepond Python CLI (pure JSON on stdout).",
    )
    parser.add_argument("--api-key", default=None, help="Scenepond API key (sk-...)")
    parser.add_argument("--base-url", default=None, help="Scenepond gateway URL")

    sub = parser.add_subparsers(dest="command", required=True)

    p_models = sub.add_parser("models", help="Discover enabled chat, image, and video models")
    p_models.add_argument("query", nargs="?", default=None, help="Optional filter keyword")

    p_schema = sub.add_parser("schema", help="Inspect live JSON parameter schema for a model")
    p_schema.add_argument("model_id", help="Model ID (e.g. scenepond-js/seedance-2.5/image-to-video)")

    p_chat = sub.add_parser("chat", help="Run a synchronous /v1/chat/completions call")
    p_chat.add_argument("--model", default="deepseek-flash", help="Chat model ID")
    p_chat.add_argument("--prompt", required=True, help="User message prompt")
    p_chat.add_argument("--system", default=None, help="Optional system prompt")

    p_upload = sub.add_parser("upload", help="Upload a local image to /v1/media/images")
    p_upload.add_argument("file_path", help="Local image file path")

    p_run = sub.add_parser("run", help="Submit (or --dry-run preview) an async /v1/tasks job")
    p_run.add_argument("--model", required=True, help="Target image or video model ID")
    p_run.add_argument(
        "--param",
        action="append",
        default=[],
        help="Model parameter key=value (repeatable)",
    )
    p_run.add_argument("--params-json", default=None, help="JSON object of model parameters")
    p_run.add_argument(
        "--image",
        default=None,
        help="Optional local image path to upload and inject as image_url",
    )
    p_run.add_argument("--idempotency-key", default=None, help="Custom Idempotency-Key")
    p_run.add_argument("--wait", type=float, default=0.0, help="Seconds to poll for completion")
    p_run.add_argument("--out", default=None, help="Directory to download finished artifacts")
    p_run.add_argument("--dry-run", action="store_true", help="Validate locally with $0 charge")

    p_task = sub.add_parser("task", help="Query, wait on, or download an existing task")
    p_task.add_argument("task_id", help="Existing Scenepond task_id")
    p_task.add_argument("--wait", type=float, default=0.0, help="Seconds to poll for completion")
    p_task.add_argument("--out", default=None, help="Directory to download finished artifacts")

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        client = ScenepondClient(api_key=args.api_key, base_url=args.base_url)

        if args.command == "models":
            models = client.list_models(args.query)
            print(json.dumps({"count": len(models), "models": models}, indent=2, ensure_ascii=False))
            return 0

        if args.command == "schema":
            schema = client.get_model_schema(args.model_id)
            print(
                json.dumps(
                    {"model": args.model_id, "parameters_schema": schema},
                    indent=2,
                    ensure_ascii=False,
                )
            )
            return 0

        if args.command == "chat":
            messages: List[Dict[str, str]] = []
            if args.system:
                messages.append({"role": "system", "content": args.system})
            messages.append({"role": "user", "content": args.prompt})
            result = client.chat(args.model, messages)
            print(json.dumps(result, indent=2, ensure_ascii=False))
            return 0

        if args.command == "upload":
            uploaded = client.upload_image(args.file_path)
            print(json.dumps(uploaded, indent=2, ensure_ascii=False))
            return 0

        if args.command == "run":
            params = _parse_params(args.param, args.params_json)
            if args.image:
                if args.dry_run:
                    params.setdefault("image_url", f"scenepond-input://dry-run/{Path(args.image).name}")
                else:
                    up = client.upload_image(args.image)
                    params.setdefault("image_url", up["reference"])

            submission = client.create_task(
                args.model,
                params,
                idempotency_key=args.idempotency_key,
                dry_run=bool(args.dry_run),
            )
            if args.dry_run:
                print(json.dumps(submission, indent=2, ensure_ascii=False))
                return 0

            task_obj = submission["task"]
            task_id = str(task_obj["task_id"])
            if args.wait and args.wait > 0:
                task_obj = client.wait_task(task_id, timeout=args.wait)
            output: Dict[str, Any] = {
                "task": task_obj,
                "idempotency_key": submission.get("idempotency_key"),
            }
            if str(task_obj.get("status") or "").lower() in ("succeeded", "success"):
                output["artifacts"] = client.list_artifacts(task_id)
                if args.out:
                    output["saved_files"] = _save_task_artifacts(client, task_id, args.out)
            print(json.dumps(output, indent=2, ensure_ascii=False))
            return 0

        if args.command == "task":
            task_obj = (
                client.wait_task(args.task_id, timeout=args.wait)
                if args.wait and args.wait > 0
                else client.get_task(args.task_id)
            )
            output = {"task": task_obj}
            if str(task_obj.get("status") or "").lower() in ("succeeded", "success"):
                output["artifacts"] = client.list_artifacts(args.task_id)
                if args.out:
                    output["saved_files"] = _save_task_artifacts(client, args.task_id, args.out)
            print(json.dumps(output, indent=2, ensure_ascii=False))
            return 0

        return 1
    except ScenepondAPIError as err:
        sys.stderr.write(
            json.dumps(
                {
                    "error": {
                        "message": str(err),
                        "code": err.code,
                        "status_code": err.status_code,
                        "task_id": err.task_id,
                        "charged": err.charged,
                        "retryable": err.retryable,
                        "idempotency_key": err.idempotency_key,
                    }
                },
                ensure_ascii=False,
            )
            + "\n"
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
