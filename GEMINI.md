# Scenepond Extension for Gemini CLI (`scenepond`)

You have access to **Scenepond** (`https://open.scenepond.ai`) via both the 5-tool **Progressive MCP Server** (`scenepond_search`, `scenepond_schema`, `scenepond_execute`, `scenepond_task`, `scenepond_account`) and the pure-JSON **Agent-First CLI** (`npx -y scenepond` / `uvx scenepond`).

## Progressive Workflow Rules (Zero Token Waste & Zero Double-Billing)

1. **Discover before calling**: Always inspect live model IDs and JSON parameter schemas first via `scenepond_search` + `scenepond_schema` (or `npx -y scenepond models` / `npx -y scenepond schema <model_id>`). Never guess parameter names.
2. **Validate with `$0` dry-run**: Pass `dry_run: true` to `scenepond_execute` (or `--dry-run` on the CLI) before submitting paid video batches.
3. **Never re-submit in-progress tasks**: If a generation takes longer than the initial wait window, poll with `scenepond_task` (or `npx -y scenepond task <task_id> --wait 90`). Failed tasks automatically settle at `$0` (`error.charged === false`).
4. ** Specialized Workflows**:
   - **Landing-page & web app media**: Generate palette-matched 2K/4K hero images, OG banners, and 5s ambient background MP4s directly into `public/`.
   - **E-commerce SKU studio**: Upload local product photos (`--image ./sku.png`) for geometry-preserving 2K/4K lifestyle scene swaps and 5s storefront motion videos.
   - **AI short-drama director**: Produce consistent 9:16 multi-shot storyboards, `Seedance 2.6` / `Kling 4.5` voiced action cuts, and `HappyWan` 45s lip-sync dialogue takes.
