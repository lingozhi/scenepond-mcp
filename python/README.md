# Scenepond Python SDK & CLI (`scenepond`)

Official **zero-dependency Python 3.9+ SDK and CLI** for **[Scenepond](https://open.scenepond.ai)** — unified pay-per-call AI video (`Seedance 2.6`, `Kling 4.5`, `HappyWan 45s` lip-sync, `Veo 4.1`), 4K image (`Nano Banana 3`, `Seedream 5.5`, `GPT Image 2.6`), and OpenAI/Anthropic-compatible LLM gateway under one API key and one prepaid balance.

- **Gateway Base URL**: `https://open.scenepond.ai/v1` (Cloudflare global edge mirror: `https://api.scenepond.ai/v1`)
- **Documentation**: [https://open.scenepond.ai/en/docs](https://open.scenepond.ai/en/docs)
- **OpenAPI 3.1 Spec**: [https://open.scenepond.ai/openapi.json](https://open.scenepond.ai/openapi.json)
- **Live Per-Second Video API Pricing Benchmark**: [https://open.scenepond.ai/en/benchmarks/ai-video-api-pricing](https://open.scenepond.ai/en/benchmarks/ai-video-api-pricing)
- **LLM Documentation Index (`llms.txt`)**: [https://open.scenepond.ai/en/llms.txt](https://open.scenepond.ai/en/llms.txt)

---

## Install

```bash
pip install scenepond
# or run without installing via uv:
uvx scenepond models seedance
```

Uses only the Python standard library — zero transitive runtime dependencies.

---

## Quick Start: Python SDK

### 1. Generate Voiced AI Video or 4K Images (`POST /v1/tasks`)

Failed tasks settle at **`$0` (`error.charged == False`)**, and every submission automatically carries an `Idempotency-Key` so network timeouts recover cleanly via `/v1/tasks/receipts/{key}` without double billing.

```python
from scenepond import ScenepondClient

client = ScenepondClient()  # Reads SCENEPOND_API_KEY or ~/.config/scenepond/credentials.json

# Optional: upload a local first-frame or SKU photo for free -> scenepond-input://...
uploaded = client.upload_image("./product.png")

# Preview normalized payload with zero charge (dry_run=True)
preview = client.create_task(
    "scenepond-js/seedance-2.5/image-to-video",
    {
        "prompt": "Warm morning sunlight slowly orbits the glass perfume bottle",
        "image_url": uploaded["reference"],
        "duration": 5,
        "aspect_ratio": "9:16",
    },
    dry_run=True,
)

# Submit, wait for completion, and download MP4 locally
submission = client.create_task(
    "scenepond-js/seedance-2.5/image-to-video",
    {
        "prompt": "Warm morning sunlight slowly orbits the glass perfume bottle",
        "image_url": uploaded["reference"],
        "duration": 5,
        "aspect_ratio": "9:16",
    },
)
task = client.wait_task(submission["task"]["task_id"], timeout=180)
artifacts = client.list_artifacts(task["task_id"])
saved_path = client.download_artifact(artifacts[0]["content_url"], "./outputs/hero.mp4")
print("Saved video:", saved_path)
```

### 2. Chat & Reasoning LLMs (Zero-Dependency or Official `openai` SDK)

```python
from scenepond import ScenepondClient

client = ScenepondClient()
reply = client.chat(
    model="deepseek-flash",
    messages=[{"role": "user", "content": "Write a 3-shot 9:16 product video storyboard."}],
)
print(reply["choices"][0]["message"]["content"])
```

Or use the official `openai` package directly:

```python
import os
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["SCENEPOND_API_KEY"],
    base_url="https://open.scenepond.ai/v1",
)
```

---

## Quick Start: CLI (`scenepond` / `uvx scenepond`)

All CLI commands emit pure JSON on `stdout` so agents and shell pipelines can pipe straight into `jq`.

```bash
# 1. Discover live models & inspect JSON Schema (works without an API key)
scenepond models seedance
scenepond schema scenepond-js/seedance-2.5/image-to-video

# 2. Validate payload with zero charge (--dry-run)
scenepond run \
  --model scenepond-js/seedance-2.5/text-to-video \
  --param prompt="Cyberpunk rain alley dolly-in with ambient thunder" \
  --param duration=5 \
  --dry-run

# 3. Run image-to-video with automatic local image upload & artifact download
export SCENEPOND_API_KEY="sk-..."
scenepond run \
  --model scenepond-js/seedance-2.5/image-to-video \
  --image ./shot1.png \
  --param prompt="Slow cinematic push-in with subtle wind" \
  --wait 180 \
  --out ./outputs

# 4. Poll or download an existing task (free, never re-submits)
scenepond task <task_id> --wait 90 --out ./outputs
```

---

## License

MIT
