---
name: ecommerce-sku-studio
description: Transform local white-background or phone-shot product photos into geometry-preserving 2K/4K commercial lifestyle scenes and 5-second storefront motion videos via the official `scenepond` CLI. Use when retouching e-commerce SKU photos, swapping product backgrounds while keeping logos and labels intact, or generating TikTok Shop, Amazon, Shopify, or Xiaohongshu product videos.
---

# E-Commerce SKU Photo & Storefront Video Studio (`scenepond`)

Turn a single local product cutout or phone snapshot (`./sku.png`) into a complete multi-ratio commercial asset pack (**2K/4K studio hero photos** + **5-second orbital product videos with native foley**) without setting up external S3/OSS buckets.

## 1. Authenticate CLI

```bash
npx -y scenepond auth status
# If unauthenticated:
npx -y scenepond auth login
```

## 2. Geometry-preserving scene swap (`--image ./sku.png`)

Local files passed to `--image` or `--first-frame` are uploaded automatically to account-isolated `/v1/media/images` storage with free SHA-256 deduplication.

- **Recommended SKU scene-edit model**: `google/nano-banana-3/edit` (supports `1K`, `2K`, `4K` and preserves label typography, bottle geometry, and metallic/glass materials).
- **Prompting rule**: Explicitly instruct the model to keep product geometry, label text, and brand logo 100% unchanged while describing **exact countertop material + two-direction commercial studio lighting**.

```bash
# 1) Optional: generate 3 distinct commercial scene directions for the SKU
npx -y scenepond director \
  --preset ecommerce_sku \
  --shots 3 \
  --aspect-ratio 1:1 \
  --prompt "Frosted amber glass botanical serum dropper bottle, 30ml luxury skincare"

# 2) Preview with --dry-run (zero cost), then render 2K commercial lifestyle photo
npx -y scenepond image \
  --model google/nano-banana-3/edit \
  --image ./sku.png \
  --resolution 2K \
  --aspect-ratio 1:1 \
  --prompt "Place the exact serum dropper bottle from @image1 on wet travertine stone beside a fresh eucalyptus sprig, keep bottle geometry and printed label typography 100% intact, warm morning sunbeam with soft caustic glass reflections, commercial macro photography" \
  --out ./sku-assets/images
```

## 3. Animate the 2K hero photo into a 5s storefront video

Feed the approved 2K lifestyle image directly into `scenepond-js/seedance-2.5/image-to-video` as `--first-frame` for TikTok Shop, Reels, Amazon, or Shopify product galleries:

```bash
npx -y scenepond video \
  --model scenepond-js/seedance-2.5/image-to-video \
  --first-frame ./sku-assets/images/<approved_2k_photo>.png \
  --duration 5 \
  --aspect-ratio 9:16 \
  --prompt "Smooth 180-degree commercial macro orbital push-in around the serum bottle as dappled morning sunlight shifts across the frosted glass and water droplets, gentle water ripple and soft botanical breeze foley" \
  --out ./sku-assets/videos
```

## 4. Safety rule: never double-submit `in_progress` tasks

If a render returns `"status": "in_progress"` with a `"task_id"`, poll with the free read-only `task` command instead of re-running `image` or `video`:

```bash
npx -y scenepond task <task_id> --wait 90 --out ./sku-assets/videos
```
