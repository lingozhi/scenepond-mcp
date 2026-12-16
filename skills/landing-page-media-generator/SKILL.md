---
name: landing-page-media-generator
description: Generate production 2K/4K hero images, feature bento visuals, Open Graph banners, and 5-10s background motion videos directly into public/ for Next.js, React, Astro, and SaaS landing pages via the official `scenepond` CLI. Use when building or redesigning a website, landing page, or web app that needs real visual assets instead of placeholder boxes or generic SVGs.
---

# Landing Page & Web App Media Generator (`scenepond`)

Eliminate empty grey placeholder boxes and generic stock illustrations when building web apps. Use the official `scenepond` CLI to generate palette-matched **2K/4K hero visuals, bento-grid product renders, 16:9 OG social banners, and ambient motion video loops** directly into a repository's `public/` directory.

## 1. Check CLI authentication

```bash
npx -y scenepond auth status
```

- If `"authenticated": false`, ask the developer to approve 1-click browser sign-in via `npx -y scenepond auth login` (or set `SCENEPOND_API_KEY="sk-..."` in headless CI).

## 2. Match the project's visual palette before prompting

1. Read the project's `globals.css`, design tokens, or Tailwind theme first so you know its exact background surface (e.g. `#0b0e0c` obsidian dark vs warm stone `#faf8f5`) and primary accent color.
2. Specify **surface materials, lighting direction, negative space for headline overlay, and exact aspect ratio** in every prompt so typography sits cleanly over or beside the visual.

## 3. Recommended models & workflow

Verify live model schemas anytime for free (`npx -y scenepond models --category image --recommended`):

- **Hero & Bento 2K/4K visuals**: `google/nano-banana-3/text-to-image` (1K/2K/4K) or `openai/gpt-image-2.6/text-to-image`.
- **UI / hardware mockup scene edit**: `google/nano-banana-3/edit` (`--image ./public/screenshot.png`).
- **5-second ambient hero motion video**: `scenepond-js/seedance-2.5/image-to-video` (`--first-frame ./public/media/hero.png --no-audio` for silent autoplay loops, or omit `--no-audio` for voiced product launch trailers).

### Step-by-step execution (`--dry-run` -> generate into `public/media`)

```bash
# 1) Preview normalized request without spending credits
npx -y scenepond image \
  --model google/nano-banana-3/text-to-image \
  --prompt "Minimalist dark-slate architectural studio render, translucent emerald glass prism refracting soft mint caustic light on matte obsidian stone, generous clean negative space on the left third for hero typography, commercial 3D key visual" \
  --resolution 2K \
  --aspect-ratio 16:9 \
  --dry-run

# 2) Render 2K hero image directly into ./public/media
npx -y scenepond image \
  --model google/nano-banana-3/text-to-image \
  --prompt "Minimalist dark-slate architectural studio render, translucent emerald glass prism refracting soft mint caustic light on matte obsidian stone, generous clean negative space on the left third for hero typography, commercial 3D key visual" \
  --resolution 2K \
  --aspect-ratio 16:9 \
  --out ./public/media

# 3) Optional: animate the hero frame into a smooth 5s ambient background loop
npx -y scenepond video \
  --model scenepond-js/seedance-2.5/image-to-video \
  --first-frame ./public/media/<saved_hero_file>.png \
  --prompt "Subtle slow-motion caustic light refraction drifting across the matte obsidian surface, locked-off tripod camera, seamless ambient feel" \
  --duration 5 \
  --aspect-ratio 16:9 \
  --no-audio \
  --out ./public/media
```

## 4. Safety & web performance rules

- **NEVER re-submit `in_progress` tasks**: If stdout returns `"status": "in_progress"` with a `"task_id"`, poll free of charge using `npx -y scenepond task <task_id> --wait 90 --out ./public/media`. Re-running `image` or `video` bills a duplicate task.
- **Wire proper `<video>` attributes**: For landing-page background loops, always pair the generated MP4 with `poster="/media/<hero_image>"`, `muted`, `loop`, `playsInline`, and `preload="metadata"`.
