# Scenepond CLI, Agent Skills & Progressive MCP (`scenepond`)

[![scenepond-mcp MCP server](https://glama.ai/mcp/servers/lingozhi/scenepond-mcp/badges/score.svg)](https://glama.ai/mcp/servers/lingozhi/scenepond-mcp)

Official **Agent-First CLI**, **Agent Skills (`SKILL.md`)**, and **Progressive-Disclosure MCP Server** for **[Scenepond](https://open.scenepond.ai?utm_source=github&utm_medium=readme&utm_campaign=scenepond_mcp)** — **98 live multimodal endpoints**: AI video (`Seedance 2.6 Flash · JS` `$0.0265/s`, `Seedance 2.6 · JS` `$0.0824/s`, **`Seedance 2.0 Mini · JS` `$0.0132/s` drafts**, `Kling 4.5 Preview · KS` `$0.0353/s` 3–45s & 3×3 9-grid, `HappyWan · JH` `$0.0176/s` 45s lip-sync, `Muse Video 2 · NS` `$0.0096/s`), 4K image (`Nano Banana 3`, `Seedream 5.5`, `GPT Image 2.6`), and OpenAI/Anthropic-compatible LLMs (`DeepSeek Flash` `$0.099/1M` off-peak, `GPT-6 Luna` `$0.10/1M`) — **`$1` non-expiring balance**, **automatic `$0` settlement (`error.charged: false`) on failed tasks**, and **[1-Click Pre-Filled Studio Trial](https://open.scenepond.ai/en/studio?mode=videos&model=scenepond-js%2Fseedance-2.6-flash%2Ftext-to-video&remix=1&clip=seedance-dialogue&utm_source=github&utm_medium=readme&utm_campaign=scenepond_mcp)** · **[Get API Key (`$1` Start)](https://open.scenepond.ai/en/keys?utm_source=github&utm_medium=readme&utm_campaign=scenepond_mcp)**.

---

## 1. Quick Start: Agent Skills + CLI (Recommended, Zero Context Bloat)

### Install Official Agent Skills (Claude Code, Cursor, Codex, Antigravity, Windsurf, OpenCode)

```bash
npx skills add https://open.scenepond.ai
# or directly from GitHub:
npx skills add lingozhi/scenepond-mcp
```

### Install as Claude Code Plugin Marketplace Bundle (Skills + MCP in 1 Command)

```text
/plugin marketplace add lingozhi/scenepond-mcp
/plugin install scenepond@scenepond-marketplace
```

### Install as Google Gemini CLI Extension

```bash
gemini extensions install https://github.com/lingozhi/scenepond-mcp
```

Includes **4 specialized Agent Skills** auto-discovered by `skills.sh`:
- **`scenepond`** — Full multimodal CLI workflow (`models` → `schema` → `--dry-run` → `video` / `image` / `director` / `task`).
- **`landing-page-media-generator`** — Generates palette-matched 2K/4K hero visuals, bento cards, OG banners, and 5s ambient background videos directly into `public/` for web apps.
- **`ai-short-drama-director`** — Converts novel chapters/scripts into 9:16 multi-shot storyboards, 2K character sheets, Seedance 2.6 / 2.0 Mini drafts, Kling 4.5 3×3 9-grid action sequences, and HappyWan 45s lip-sync dialogue long takes.
- **`ecommerce-sku-studio`** — Transforms local white-background product photos (`--image ./sku.png`) into geometry-preserving 2K/4K lifestyle scenes and 5s storefront motion videos.

### Install CLI & 1-Click Encrypted Browser Sign-In

```bash
npm install -g scenepond
scenepond auth login
```

`scenepond auth login` generates an ephemeral RSA-2048 OAEP keypair + PKCE `S256` verifier locally, opens `https://open.scenepond.ai/cli/auth`, and decrypts your dedicated revocable API key end-to-end into `~/.config/scenepond/credentials.json` (`0600`). Over SSH/containers, pass `--no-browser` or set `SCENEPOND_API_KEY="sk-..."`.

### Progressive CLI Workflow (`models` → `schema` → `--dry-run` → `run`)

Results are pure JSON on `stdout`; progress logs go to `stderr` (pipe directly to `jq`).

```bash
# 1. Discover live models & inspect exact JSON Schema (free, no credentials required)
scenepond models "seedance" --recommended
scenepond schema scenepond-js/seedance-2.6-flash/image-to-video

# 2. Preview normalized request payload with zero charge (--dry-run)
scenepond video --prompt "Neon rainy alley slow dolly-in" --first-frame ./shot1.png --dry-run

# 3. Generate 2K/4K e-commerce lifestyle image (auto-uploads local image for free)
scenepond image --prompt "Place perfume bottle on sunlit marble vanity, keep label 100% intact" \
  --image ./sku.png --resolution 2K --aspect-ratio 9:16 --out ./outputs

# 4. Render voiced 9:16 video & auto-save MP4 locally
scenepond video --prompt "Camera slowly orbits bottle as warm sunlight shifts" \
  --first-frame ./outputs/hero.png --duration 5 --aspect-ratio 9:16 --out ./outputs

# 5. Free task polling / receipt recovery (never re-submit in_progress tasks!)
scenepond task <task_id> --wait 90 --out ./outputs
```

---

## 2. Progressive-Disclosure MCP Server (`v0.2.0`)

Exposes **5 compact, orthogonal tools** (`scenepond_search`, `scenepond_schema`, `scenepond_execute`, `scenepond_task`, `scenepond_account`) with typed **`outputSchema` + `structuredContent`** and `dry_run: true` preview — cutting upfront tool token footprint by ~70%.

### Claude Code (1-Line Remote Streamable HTTP)

```bash
claude mcp add --transport http scenepond https://mcp.scenepond.ai/mcp \
  --header "Authorization: Bearer YOUR_SCENEPOND_API_KEY"
```

### Universal Agent Installer (`npx add-mcp`)

```bash
npx add-mcp https://mcp.scenepond.ai/mcp
```

### OpenAI Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.scenepond]
url = "https://mcp.scenepond.ai/mcp"
bearer_token_env_var = "SCENEPOND_API_KEY"
```

### Local `stdio` MCP (reuses `scenepond auth login` credentials automatically + local file upload/auto-save)

```bash
claude mcp add scenepond -- npx -y scenepond mcp
```

Or in `claude_desktop_config.json` / `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "scenepond": {
      "command": "npx",
      "args": ["-y", "scenepond", "mcp"]
    }
  }
}
```

*(Pass `--legacy-tools` or connect to `https://mcp.scenepond.ai/mcp?toolset=legacy` if an existing workflow relies on the v0.1 10-tool names.)*

### Try Online on Glama

Browse the MCP server tools, check its quality score, or test the server online using the [MCP Inspector](https://glama.ai/mcp/inspector) on the [Glama MCP server listing](https://glama.ai/mcp/servers/lingozhi/scenepond-mcp).

---

## 3. Official Zero-Dependency Python SDK & CLI (`python/`)

For Python applications, data pipelines, and `uvx` agent toolchains, use the zero-dependency Python 3.9+ package in [`python/`](./python/README.md):

```bash
pip install scenepond
# or run without installing:
uvx scenepond models seedance
```

```python
from scenepond import ScenepondClient

client = ScenepondClient()  # Reads SCENEPOND_API_KEY or ~/.config/scenepond/credentials.json
preview = client.create_task(
    "scenepond-js/seedance-2.6-flash/text-to-video",
    {"prompt": "Rain-soaked neon street dolly-in with ambient thunder", "duration": 5},
    dry_run=True,
)
```

- **OpenAPI 3.1 Specification**: `https://open.scenepond.ai/openapi.json`
- **Live Video API Pricing Benchmark Dataset**: `https://open.scenepond.ai/en/benchmarks/ai-video-api-pricing`
- **LLM Documentation Index (`llms.txt`)**: `https://open.scenepond.ai/en/llms.txt`

---

## License

MIT
