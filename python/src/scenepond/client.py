"""Zero-dependency HTTP client for the Scenepond Multimodal AI Gateway."""

from __future__ import annotations

import json
import mimetypes
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Tuple

DEFAULT_BASE_URL = "https://open.scenepond.ai"
USER_AGENT = "scenepond-python/0.2.0"
IDEMPOTENCY_KEY_PATTERN = re.compile(r"^[A-Za-z0-9_-]{8,128}$")

_PLACEHOLDER_KEYS = {
    "",
    "sk-REPLACE_WITH_YOUR_SCENEPOND_API_KEY",
    "YOUR_SCENEPOND_API_KEY",
}

TransportFn = Callable[
    [str, str, Mapping[str, str], Optional[bytes], float],
    Tuple[int, Mapping[str, str], bytes],
]


class ScenepondAPIError(Exception):
    """Structured exception raised on Scenepond API or validation failures."""

    def __init__(
        self,
        message: str,
        *,
        status_code: Optional[int] = None,
        code: Optional[str] = None,
        task_id: Optional[str] = None,
        retryable: Optional[bool] = None,
        charged: Optional[bool] = None,
        idempotency_key: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.task_id = task_id
        self.retryable = retryable
        self.charged = charged
        self.idempotency_key = idempotency_key


def normalize_base_url(raw_base_url: Optional[str] = None) -> str:
    """Normalize a Scenepond origin URL (stripping trailing slashes or `/v1`)."""
    cleaned = (raw_base_url or DEFAULT_BASE_URL).strip().rstrip("/")
    if not cleaned:
        cleaned = DEFAULT_BASE_URL
    if cleaned.endswith("/v1"):
        cleaned = cleaned[:-3].rstrip("/")
    parsed = urllib.parse.urlparse(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ScenepondAPIError(
            f"Invalid Scenepond base_url: {raw_base_url!r}",
            code="invalid_base_url",
        )
    return cleaned


def _candidate_credential_paths() -> List[Path]:
    paths: List[Path] = []
    env_path = os.environ.get("SCENEPOND_CONFIG_PATH", "").strip()
    if env_path:
        paths.append(Path(env_path).expanduser())
    xdg_config = os.environ.get("XDG_CONFIG_HOME", "").strip()
    if xdg_config:
        paths.append(Path(xdg_config).expanduser() / "scenepond" / "credentials.json")
    home = Path.home()
    paths.extend(
        [
            home / ".config" / "scenepond" / "credentials.json",
            Path.cwd() / "scenepond_config.json",
            home / ".scenepond" / "credentials.json",
            home / ".scenepond" / "config.json",
        ]
    )
    return paths


def _load_local_config() -> Dict[str, Any]:
    for path in _candidate_credential_paths():
        if not path.is_file():
            continue
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                return parsed
        except (OSError, ValueError):
            continue
    return {}


def resolve_api_key(
    api_key: Optional[str] = None,
    *,
    required: bool = False,
) -> str:
    """Resolve `SCENEPOND_API_KEY` from argument, environment, or CLI credentials."""
    candidates: Iterable[Optional[str]] = (
        api_key,
        os.environ.get("SCENEPOND_API_KEY"),
        _load_local_config().get("apiKey"),
        _load_local_config().get("api_key"),
    )
    for raw in candidates:
        if isinstance(raw, str):
            trimmed = raw.strip()
            if trimmed and trimmed not in _PLACEHOLDER_KEYS:
                return trimmed
    if required:
        raise ScenepondAPIError(
            "Missing Scenepond API key. Pass api_key='sk-...', export SCENEPOND_API_KEY, "
            "or sign in with `npx -y scenepond auth login`.",
            code="missing_api_key",
        )
    return ""


def _default_transport(
    method: str,
    url: str,
    headers: Mapping[str, str],
    body: Optional[bytes],
    timeout: float,
) -> Tuple[int, Mapping[str, str], bytes]:
    req = urllib.request.Request(url, data=body, method=method)
    for key, value in headers.items():
        req.add_header(key, value)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = int(getattr(resp, "status", 200))
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            return status, resp_headers, resp.read()
    except urllib.error.HTTPError as err:
        resp_headers = {k.lower(): v for k, v in (err.headers.items() if err.headers else [])}
        payload = err.read() if err.fp is not None else b""
        return int(err.code), resp_headers, payload


def _decode_json_bytes(raw: bytes) -> Dict[str, Any]:
    if not raw:
        return {}
    try:
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
    except ValueError:
        return {"raw": raw.decode("utf-8", errors="replace")}
    if isinstance(parsed, dict):
        return parsed
    return {"data": parsed}


def _extract_task(payload: Mapping[str, Any]) -> Dict[str, Any]:
    if isinstance(payload.get("task_id"), str) and payload["task_id"]:
        return dict(payload)
    nested_task = payload.get("task")
    if isinstance(nested_task, Mapping) and isinstance(nested_task.get("task_id"), str):
        return dict(nested_task)
    nested_data = payload.get("data")
    if isinstance(nested_data, Mapping):
        if isinstance(nested_data.get("task_id"), str) and nested_data["task_id"]:
            return dict(nested_data)
        inner_task = nested_data.get("task")
        if isinstance(inner_task, Mapping) and isinstance(inner_task.get("task_id"), str):
            return dict(inner_task)
    return dict(payload)


def _encode_multipart_file(
    field_name: str,
    filename: str,
    content_type: str,
    file_bytes: bytes,
) -> Tuple[str, bytes]:
    boundary = f"----ScenepondBoundary{uuid.uuid4().hex}"
    safe_name = filename.replace('"', "_")
    head = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="{field_name}"; filename="{safe_name}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n"
    ).encode("utf-8")
    tail = f"\r\n--{boundary}--\r\n".encode("utf-8")
    return f"multipart/form-data; boundary={boundary}", head + file_bytes + tail


class ScenepondClient:
    """Zero-dependency client for Scenepond `/v1` chat, media upload, and async tasks."""

    def __init__(
        self,
        api_key: Optional[str] = None,
        *,
        base_url: Optional[str] = None,
        timeout: float = 45.0,
        transport: Optional[TransportFn] = None,
    ) -> None:
        env_base = os.environ.get("SCENEPOND_BASE_URL") or _load_local_config().get("baseUrl")
        self.base_url = normalize_base_url(
            base_url or (env_base if isinstance(env_base, str) else None)
        )
        self.api_key = resolve_api_key(api_key, required=False)
        self.timeout = float(timeout)
        self._transport: TransportFn = transport or _default_transport

    def _headers(
        self,
        *,
        require_auth: bool = True,
        extra: Optional[Mapping[str, str]] = None,
    ) -> Dict[str, str]:
        headers: Dict[str, str] = {
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
        }
        token = self.api_key or resolve_api_key(required=require_auth)
        if require_auth and not token:
            resolve_api_key(required=True)
        if token:
            headers["Authorization"] = f"Bearer {token}"
        if extra:
            headers.update(extra)
        return headers

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        require_auth: bool = True,
        headers: Optional[Mapping[str, str]] = None,
        json_body: Optional[Mapping[str, Any]] = None,
        raw_body: Optional[bytes] = None,
        timeout: Optional[float] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        url = path if path.startswith(("http://", "https://")) else f"{self.base_url}{path}"
        merged_headers = self._headers(require_auth=require_auth, extra=headers)
        body_bytes = raw_body
        if json_body is not None:
            merged_headers.setdefault("Content-Type", "application/json")
            body_bytes = json.dumps(json_body).encode("utf-8")
        status, _, resp_bytes = self._transport(
            method,
            url,
            merged_headers,
            body_bytes,
            timeout if timeout is not None else self.timeout,
        )
        return status, _decode_json_bytes(resp_bytes)

    def get_pricing_catalog(self) -> List[Dict[str, Any]]:
        """Fetch the public `/api/pricing` catalog (no API key required)."""
        status, payload = self._request_json("GET", "/api/pricing", require_auth=False)
        if status != 200:
            raise ScenepondAPIError(
                f"GET /api/pricing failed with HTTP {status}",
                status_code=status,
                code="pricing_fetch_failed",
            )
        data = payload.get("data")
        if isinstance(data, list):
            return [item for item in data if isinstance(item, dict)]
        return []

    def list_models(self, query: Optional[str] = None) -> List[Dict[str, Any]]:
        """List live models via `/v1/models` (when authenticated) or public `/api/pricing`."""
        models: List[Dict[str, Any]] = []
        if self.api_key:
            status, payload = self._request_json("GET", "/v1/models", require_auth=True)
            if status == 200 and isinstance(payload.get("data"), list):
                models = [item for item in payload["data"] if isinstance(item, dict)]
        if not models:
            for item in self.get_pricing_catalog():
                name = str(item.get("model_name") or "").strip()
                if name:
                    models.append(
                        {
                            "id": name,
                            "object": "model",
                            "description": item.get("description") or "",
                            "quota_type": item.get("quota_type"),
                            "model_price": item.get("model_price"),
                            "supported_endpoint_types": item.get("supported_endpoint_types") or [],
                        }
                    )
        if query and query.strip():
            needle = query.strip().lower()
            models = [
                m
                for m in models
                if needle in str(m.get("id") or m.get("model_name") or "").lower()
                or needle in str(m.get("description") or "").lower()
            ]
        return models

    def get_model_schema(self, model_id: str) -> Optional[Dict[str, Any]]:
        """Return the live JSON `parameters_schema` for `model_id`, if published."""
        clean = model_id.strip()
        if not clean:
            raise ScenepondAPIError("model_id cannot be empty.", code="missing_model")
        for entry in self.get_pricing_catalog():
            if str(entry.get("model_name") or "").strip() == clean:
                schema = entry.get("parameters_schema")
                if isinstance(schema, dict):
                    return schema
                return None
        return None

    def chat(
        self,
        model: str,
        messages: List[Mapping[str, Any]],
        **kwargs: Any,
    ) -> Dict[str, Any]:
        """Run an OpenAI-compatible `POST /v1/chat/completions` call."""
        if kwargs.get("stream"):
            raise ScenepondAPIError(
                "For SSE streaming (`stream=True`), use the `openai` Python SDK with "
                f"base_url='{self.base_url}/v1'.",
                code="stream_not_supported_in_sync_helper",
            )
        body: Dict[str, Any] = {
            "model": model.strip(),
            "messages": [dict(m) for m in messages],
            **kwargs,
        }
        status, payload = self._request_json(
            "POST",
            "/v1/chat/completions",
            require_auth=True,
            json_body=body,
            timeout=max(self.timeout, 90.0),
        )
        if status != 200:
            err = payload.get("error") if isinstance(payload.get("error"), Mapping) else {}
            msg = str(err.get("message") or payload.get("message") or f"HTTP {status}")
            code = str(err.get("code") or payload.get("code") or "chat_failed")
            raise ScenepondAPIError(msg, status_code=status, code=code)
        return payload

    def upload_image(
        self,
        file_path: Optional[str] = None,
        *,
        data: Optional[bytes] = None,
        filename: str = "reference.png",
        mime_type: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Upload a local reference image to `POST /v1/media/images` (`scenepond-input://...`)."""
        if file_path:
            resolved = Path(file_path).expanduser().resolve()
            if not resolved.is_file():
                raise ScenepondAPIError(
                    f"Reference image not found: {resolved}",
                    code="file_not_found",
                )
            raw_bytes = resolved.read_bytes()
            filename = resolved.name or filename
        elif data is not None:
            raw_bytes = data
        else:
            raise ScenepondAPIError(
                "upload_image requires either file_path or data bytes.",
                code="missing_image_source",
            )

        if not raw_bytes:
            raise ScenepondAPIError("Reference image is empty.", code="empty_image")

        guessed_mime = mime_type or mimetypes.guess_type(filename)[0] or "image/png"
        content_type, multipart_body = _encode_multipart_file(
            "file", filename, guessed_mime, raw_bytes
        )
        status, payload = self._request_json(
            "POST",
            "/v1/media/images",
            require_auth=True,
            headers={"Content-Type": content_type},
            raw_body=multipart_body,
            timeout=max(self.timeout, 90.0),
        )
        if status not in (200, 201) or not payload.get("success"):
            err = payload.get("error") if isinstance(payload.get("error"), Mapping) else {}
            code = str(payload.get("code") or err.get("code") or "upload_failed")
            msg = str(payload.get("message") or err.get("message") or f"HTTP {status}")
            raise ScenepondAPIError(
                f"Image upload failed (HTTP {status}, code={code}): {msg}",
                status_code=status,
                code=code,
            )
        data_obj = payload.get("data") if isinstance(payload.get("data"), Mapping) else {}
        reference = str(data_obj.get("reference") or "").strip()
        if not reference.startswith("scenepond-input://"):
            raise ScenepondAPIError(
                f"Unexpected /v1/media/images payload without scenepond-input:// URI: {payload}",
                code="unexpected_upload_response",
            )
        return {
            "reference": reference,
            "expires_at": data_obj.get("expires_at"),
            "byte_length": len(raw_bytes),
        }

    def get_receipt(self, idempotency_key: str) -> Optional[Dict[str, Any]]:
        """Recover a submitted task by `Idempotency-Key` via `/v1/tasks/receipts/{key}`."""
        clean_key = idempotency_key.strip()
        if not IDEMPOTENCY_KEY_PATTERN.match(clean_key):
            return None
        quoted = urllib.parse.quote(clean_key, safe="")
        status, payload = self._request_json(
            "GET",
            f"/v1/tasks/receipts/{quoted}",
            require_auth=True,
            timeout=15.0,
        )
        if status == 200:
            task = _extract_task(payload)
            if isinstance(task.get("task_id"), str) and task["task_id"]:
                return task
        return None

    def create_task(
        self,
        model: str,
        parameters: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
        callback_url: Optional[str] = None,
        max_reservation: Optional[int] = None,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """Submit an async 4K image or voiced video task to `POST /v1/tasks`."""
        clean_model = model.strip()
        if not clean_model:
            raise ScenepondAPIError("model cannot be empty.", code="missing_model")
        if not isinstance(parameters, Mapping):
            raise ScenepondAPIError(
                "parameters must be a dictionary.",
                code="invalid_parameters",
            )

        recovery_key = (
            idempotency_key.strip()
            if idempotency_key and idempotency_key.strip()
            else f"sp_py_{uuid.uuid4().hex}"
        )
        if not IDEMPOTENCY_KEY_PATTERN.match(recovery_key):
            raise ScenepondAPIError(
                "idempotency_key must match ^[A-Za-z0-9_-]{8,128}$.",
                code="invalid_idempotency_key",
            )

        body: Dict[str, Any] = {
            "model": clean_model,
            "parameters": dict(parameters),
        }
        if callback_url and callback_url.strip():
            body["callback_url"] = callback_url.strip()

        if dry_run:
            return {
                "dry_run": True,
                "charged": False,
                "endpoint": f"{self.base_url}/v1/tasks",
                "idempotency_key": recovery_key,
                "request": body,
            }

        extra_headers: Dict[str, str] = {"Idempotency-Key": recovery_key}
        if max_reservation is not None and max_reservation > 0:
            extra_headers["X-Scenepond-Max-Reservation"] = str(int(max_reservation))

        try:
            status, payload = self._request_json(
                "POST",
                "/v1/tasks",
                require_auth=True,
                headers=extra_headers,
                json_body=body,
            )
        except (OSError, urllib.error.URLError) as exc:
            try:
                recovered = self.get_receipt(recovery_key)
            except Exception:
                recovered = None
            if recovered:
                return {
                    "task": recovered,
                    "idempotency_key": recovery_key,
                    "recovered_from_receipt": True,
                }
            raise ScenepondAPIError(
                f"POST /v1/tasks timed out or disconnected ({exc}). Stopped automatic "
                f"retry to prevent duplicate billing; check receipt {recovery_key!r} first.",
                code="submission_timeout_unconfirmed",
                retryable=False,
                idempotency_key=recovery_key,
            ) from exc

        if status not in (200, 201, 202):
            err = payload.get("error") if isinstance(payload.get("error"), Mapping) else {}
            code = str(err.get("code") or payload.get("code") or "task_submit_failed")
            msg = str(err.get("message") or payload.get("message") or f"HTTP {status}")
            retryable = err.get("retryable") if isinstance(err.get("retryable"), bool) else None
            raise ScenepondAPIError(
                f"Task submission failed (HTTP {status}, code={code}): {msg}",
                status_code=status,
                code=code,
                retryable=retryable,
                idempotency_key=recovery_key,
            )

        task = _extract_task(payload)
        task_id = str(task.get("task_id") or "").strip()
        if not task_id:
            raise ScenepondAPIError(
                f"POST /v1/tasks response missing task_id: {payload}",
                code="missing_task_id",
                idempotency_key=recovery_key,
            )
        return {
            "task": task,
            "idempotency_key": recovery_key,
            "recovered_from_receipt": False,
        }

    def get_task(self, task_id: str) -> Dict[str, Any]:
        """Query live task status via `GET /v1/tasks/{task_id}` (always free)."""
        clean_id = task_id.strip()
        if not clean_id:
            raise ScenepondAPIError("task_id cannot be empty.", code="missing_task_id")
        quoted = urllib.parse.quote(clean_id, safe="")
        status, payload = self._request_json("GET", f"/v1/tasks/{quoted}", require_auth=True)
        if status != 200:
            err = payload.get("error") if isinstance(payload.get("error"), Mapping) else {}
            code = str(err.get("code") or payload.get("code") or "task_query_failed")
            msg = str(err.get("message") or payload.get("message") or f"HTTP {status}")
            raise ScenepondAPIError(
                f"GET /v1/tasks/{clean_id} failed (HTTP {status}, code={code}): {msg}",
                status_code=status,
                code=code,
                task_id=clean_id,
            )
        return _extract_task(payload)

    def wait_task(
        self,
        task_id: str,
        *,
        timeout: float = 180.0,
        poll_interval: float = 3.5,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> Dict[str, Any]:
        """Poll `GET /v1/tasks/{task_id}` until `succeeded` or raise on `failed`."""
        deadline = time.monotonic() + max(0.0, float(timeout))
        interval = max(0.5, float(poll_interval))
        while True:
            task = self.get_task(task_id)
            status = str(task.get("status") or "").lower()
            if status in ("succeeded", "success"):
                return task
            if status in ("failed", "failure"):
                err = task.get("error") if isinstance(task.get("error"), Mapping) else {}
                code = str(err.get("code") or "generation_failed")
                msg = str(err.get("message") or task.get("fail_reason") or "Generation failed")
                charged = err.get("charged") if isinstance(err.get("charged"), bool) else None
                retryable = (
                    err.get("retryable") if isinstance(err.get("retryable"), bool) else None
                )
                charge_note = " [$0 charged]" if charged is False else ""
                raise ScenepondAPIError(
                    f"Task {task_id} failed ({code}){charge_note}: {msg}",
                    code=code,
                    task_id=task_id,
                    charged=charged,
                    retryable=retryable,
                )
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return task
            sleep_fn(min(interval, remaining))

    def list_artifacts(self, task_id: str) -> List[Dict[str, Any]]:
        """List signed downloadable media artifacts for a succeeded task."""
        clean_id = task_id.strip()
        if not clean_id:
            raise ScenepondAPIError("task_id cannot be empty.", code="missing_task_id")
        quoted = urllib.parse.quote(clean_id, safe="")
        status, payload = self._request_json(
            "GET", f"/v1/tasks/{quoted}/artifacts", require_auth=True
        )
        if status != 200:
            err = payload.get("error") if isinstance(payload.get("error"), Mapping) else {}
            code = str(err.get("code") or payload.get("code") or "list_artifacts_failed")
            msg = str(err.get("message") or payload.get("message") or f"HTTP {status}")
            raise ScenepondAPIError(
                f"GET /v1/tasks/{clean_id}/artifacts failed (HTTP {status}, code={code}): {msg}",
                status_code=status,
                code=code,
                task_id=clean_id,
            )

        raw_list = payload.get("artifacts")
        if not isinstance(raw_list, list) and isinstance(payload.get("data"), Mapping):
            raw_list = payload["data"].get("artifacts")

        artifacts: List[Dict[str, Any]] = []
        if isinstance(raw_list, list):
            for item in raw_list:
                if isinstance(item, Mapping) and isinstance(item.get("content_url"), str):
                    url = item["content_url"].strip()
                    if url.startswith("/"):
                        url = f"{self.base_url}{url}"
                    normalized = dict(item)
                    normalized["content_url"] = url
                    artifacts.append(normalized)

        legacy = payload.get("legacy_content_url")
        if not artifacts and isinstance(legacy, str) and legacy.strip():
            url = legacy.strip()
            if url.startswith("/"):
                url = f"{self.base_url}{url}"
            artifacts.append(
                {
                    "key": "video",
                    "type": "video",
                    "mime_type": "video/mp4",
                    "content_url": url,
                }
            )
        return artifacts

    def download_artifact(self, content_url: str, dest_path: str) -> str:
        """Download a task artifact atomically to `dest_path`."""
        raw_url = content_url.strip()
        if raw_url.startswith("/"):
            raw_url = f"{self.base_url}{raw_url}"
        parsed = urllib.parse.urlparse(raw_url)
        base_parsed = urllib.parse.urlparse(self.base_url)
        query_params = urllib.parse.parse_qs(parsed.query)
        is_same_origin = (parsed.scheme, parsed.netloc) == (
            base_parsed.scheme,
            base_parsed.netloc,
        )
        has_signed_access = "access" in query_params

        headers: Dict[str, str] = {"User-Agent": USER_AGENT}
        if is_same_origin and not has_signed_access and self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        status, _, body = self._transport(
            "GET", raw_url, headers, None, max(self.timeout, 300.0)
        )
        if status != 200 or not body:
            raise ScenepondAPIError(
                f"Artifact download failed (HTTP {status})",
                status_code=status,
                code="artifact_download_failed",
            )

        target = Path(dest_path).expanduser().resolve()
        target.parent.mkdir(parents=True, exist_ok=True)
        temp = target.with_name(f"{target.name}.{uuid.uuid4().hex[:8]}.part")
        try:
            temp.write_bytes(body)
            temp.replace(target)
        finally:
            if temp.exists():
                temp.unlink(missing_ok=True)
        return str(target)
