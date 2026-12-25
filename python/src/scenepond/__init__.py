"""Official zero-dependency Python SDK and CLI for Scenepond."""

from .client import (
    DEFAULT_BASE_URL,
    IDEMPOTENCY_KEY_PATTERN,
    ScenepondAPIError,
    ScenepondClient,
    normalize_base_url,
    resolve_api_key,
)

__version__ = "0.2.0"

__all__ = [
    "DEFAULT_BASE_URL",
    "IDEMPOTENCY_KEY_PATTERN",
    "ScenepondAPIError",
    "ScenepondClient",
    "__version__",
    "normalize_base_url",
    "resolve_api_key",
]
