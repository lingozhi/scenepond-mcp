"""Unit tests for the zero-dependency `scenepond` Python SDK and CLI."""

from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from typing import Dict, List, Mapping, Optional, Tuple
from unittest.mock import patch

from scenepond import (
    DEFAULT_BASE_URL,
    ScenepondAPIError,
    ScenepondClient,
    normalize_base_url,
    resolve_api_key,
)
from scenepond.cli import main as cli_main


class FakeTransport:
    def __init__(self) -> None:
        self.calls: List[Tuple[str, str, Dict[str, str], Optional[bytes]]] = []
        self.handlers = []

    def push(self, status: int, body: object, headers: Optional[Dict[str, str]] = None) -> None:
        if isinstance(body, (bytes, bytearray)):
            raw = bytes(body)
        else:
            raw = json.dumps(body).encode("utf-8")
        self.handlers.append((status, headers or {"content-type": "application/json"}, raw))

    def push_error(self, exc: Exception) -> None:
        self.handlers.append(exc)

    def __call__(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        body: Optional[bytes],
        timeout: float,
    ) -> Tuple[int, Mapping[str, str], bytes]:
        self.calls.append((method, url, dict(headers), body))
        if not self.handlers:
            raise AssertionError(f"Unexpected call: {method} {url}")
        item = self.handlers.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class ScenepondSdkTests(unittest.TestCase):
    def test_normalize_base_url_strips_v1_and_slashes(self) -> None:
        self.assertEqual(normalize_base_url(), DEFAULT_BASE_URL)
        self.assertEqual(
            normalize_base_url("https://open.scenepond.ai/v1/"),
            "https://open.scenepond.ai",
        )
        self.assertEqual(
            normalize_base_url("https://api.scenepond.ai/v1"),
            "https://api.scenepond.ai",
        )
        with self.assertRaises(ScenepondAPIError):
            normalize_base_url("ftp://open.scenepond.ai")

    def test_resolve_api_key_reads_credentials_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "credentials.json"
            cfg.write_text(json.dumps({"apiKey": "sk-test-local-123456"}), encoding="utf-8")
            with patch.dict(
                os.environ,
                {"SCENEPOND_API_KEY": "", "SCENEPOND_CONFIG_PATH": str(cfg)},
                clear=False,
            ):
                self.assertEqual(resolve_api_key(required=True), "sk-test-local-123456")

    def test_dry_run_makes_zero_network_calls(self) -> None:
        transport = FakeTransport()
        client = ScenepondClient(api_key="sk-live", transport=transport)
        preview = client.create_task(
            "scenepond-js/seedance-2.5/text-to-video",
            {"prompt": "Rainy neon street", "duration": 5},
            dry_run=True,
        )
        self.assertTrue(preview["dry_run"])
        self.assertFalse(preview["charged"])
        self.assertEqual(len(transport.calls), 0)

    def test_upload_create_wait_and_download_workflow(self) -> None:
        transport = FakeTransport()
        transport.push(
            200,
            {
                "success": True,
                "data": {
                    "reference": "scenepond-input://img_abc123",
                    "expires_at": 1999999999,
                },
            },
        )
        transport.push(202, {"task_id": "tsk_001", "status": "queued"})
        transport.push(200, {"task_id": "tsk_001", "status": "processing"})
        transport.push(200, {"task_id": "tsk_001", "status": "succeeded"})
        transport.push(
            200,
            {
                "artifacts": [
                    {
                        "key": "video",
                        "mime_type": "video/mp4",
                        "content_url": "/v1/tasks/tsk_001/content?access=sig1",
                    }
                ]
            },
        )
        transport.push(200, b"FAKE_MP4_BYTES", {"content-type": "video/mp4"})

        client = ScenepondClient(api_key="sk-unit-test", transport=transport)
        with tempfile.TemporaryDirectory() as tmp:
            img_path = Path(tmp) / "sku.png"
            img_path.write_bytes(b"\x89PNG\r\n\x1a\n")
            uploaded = client.upload_image(str(img_path))
            self.assertEqual(uploaded["reference"], "scenepond-input://img_abc123")

            sub = client.create_task(
                "scenepond-js/seedance-2.5/image-to-video",
                {"prompt": "Orbit bottle", "image_url": uploaded["reference"]},
            )
            self.assertEqual(sub["task"]["task_id"], "tsk_001")
            post_headers = transport.calls[1][2]
            self.assertIn("Idempotency-Key", post_headers)

            done = client.wait_task("tsk_001", timeout=30, poll_interval=0.5, sleep_fn=lambda _: None)
            self.assertEqual(done["status"], "succeeded")

            artifacts = client.list_artifacts("tsk_001")
            self.assertEqual(
                artifacts[0]["content_url"],
                "https://open.scenepond.ai/v1/tasks/tsk_001/content?access=sig1",
            )
            dest = Path(tmp) / "out" / "video.mp4"
            saved = client.download_artifact(artifacts[0]["content_url"], str(dest))
            self.assertEqual(Path(saved).read_bytes(), b"FAKE_MP4_BYTES")

    def test_timeout_recovers_from_idempotency_receipt(self) -> None:
        transport = FakeTransport()
        transport.push_error(TimeoutError("socket timed out"))
        transport.push(200, {"task_id": "tsk_recovered", "status": "processing"})

        client = ScenepondClient(api_key="sk-unit-test", transport=transport)
        sub = client.create_task(
            "bytedance/seedance-2.5/text-to-video",
            {"prompt": "Ocean waves"},
            idempotency_key="idem_key_12345",
        )
        self.assertTrue(sub["recovered_from_receipt"])
        self.assertEqual(sub["task"]["task_id"], "tsk_recovered")

    def test_failed_task_reports_zero_dollar_charge_flag(self) -> None:
        transport = FakeTransport()
        transport.push(
            200,
            {
                "task_id": "tsk_fail",
                "status": "failed",
                "error": {
                    "code": "safety_rejected",
                    "message": "Prompt blocked by content policy",
                    "charged": False,
                    "retryable": False,
                },
            },
        )
        client = ScenepondClient(api_key="sk-unit-test", transport=transport)
        with self.assertRaises(ScenepondAPIError) as ctx:
            client.wait_task("tsk_fail", timeout=5)
        self.assertIs(ctx.exception.charged, False)
        self.assertIn("$0 charged", str(ctx.exception))

    def test_cli_dry_run_emits_pure_json(self) -> None:
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = cli_main(
                [
                    "--api-key",
                    "sk-cli",
                    "run",
                    "--model",
                    "scenepond-js/seedance-2.5/text-to-video",
                    "--param",
                    "prompt=Sunset timelapse",
                    "--param",
                    "duration=5",
                    "--dry-run",
                ]
            )
        self.assertEqual(rc, 0)
        parsed = json.loads(buf.getvalue())
        self.assertTrue(parsed["dry_run"])
        self.assertEqual(parsed["request"]["parameters"]["duration"], 5)


if __name__ == "__main__":
    unittest.main()
