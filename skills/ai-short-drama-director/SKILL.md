---
name: ai-short-drama-director
description: Turn novel chapters or short-drama scripts into 9:16 multi-shot storyboards, consistent 2K character turnaround sheets, Seedance 2.6 & Kling 4.5 voiced fast-cut action scenes, and HappyWan 45-second lip-sync dialogue long takes via the official `scenepond` CLI. Use when producing AI short dramas, anime/manga episodes (AI 漫剧), vertical reels, or multi-shot voiced videos.
---

# AI Short-Drama & Anime Episode Director (`scenepond`)

End-to-end agent workflow for producing vertical `9:16` or widescreen `16:9` AI short dramas and anime (`AI 漫剧`) with **character identity lock** and **native spoken lip-sync + foley audio** — no separate TTS or lip-sync post-processing required.

## 1. Authenticate CLI

```bash
npx -y scenepond auth status
# If unauthenticated:
npx -y scenepond auth login
```

## 2. Four-stage production pipeline

### Stage A — Script breakdown into structured multi-shot JSON

Use `director --preset comic_storyboard` to split raw story beats into camera-ready shot prompts, character appearance anchors, and spoken lines:

```bash
npx -y scenepond director \
  --preset comic_storyboard \
  --shots 6 \
  --aspect-ratio 9:16 \
  --prompt "Rainy cyberpunk rooftop confrontation: silver-haired operative Lin Wan discovers her partner forged the memory chip."
```

### Stage B — Lock character identity with a 2K reference sheet

Generate one canonical 2K character anchor per lead character before rendering shots so wardrobe, hair, and facial features never drift across cuts:

```bash
npx -y scenepond image \
  --model bytedance/seedream/v5.5/text-to-image \
  --prompt "Character design reference portrait of Lin Wan, young East Asian female cyber-operative, short wet silver hair, glowing cyan monocle over left eye, dark crimson tactical trench coat, neutral studio rim light, crisp 2K detail" \
  --resolution 2K \
  --aspect-ratio 9:16 \
  --out ./episode-01/refs
```

### Stage C — Route each shot to the optimal voiced video model

- **5–15s high-motion action, combat sakuga, & 9-grid multi-shot cuts**: use `scenepond-js/seedance-2.6/reference-to-video` (`--image ./episode-01/refs/lin-wan.png`), `scenepond-js/seedance-2.6/image-to-video`, or `scenepond-ks/kling-v4.5-preview/image-to-video` (pass a 3×3 storyboard sheet as `--first-frame` for 15–28s multi-angle battles).
- **15–45s uninterrupted multi-sentence spoken dialogue long takes**: use `alibaba/happywan-jh/image-to-video` with `--long-take` (or `--duration 15`).
- **Spoken lip-sync prompt rule**: Put the exact spoken line inside quotation marks, specify vocal tone, and separate foreground voice from ambient foley.

```bash
# Fast action + spoken line cut on Seedance 2.5 (validate with --dry-run first)
npx -y scenepond video \
  --model scenepond-js/seedance-2.5/reference-to-video \
  --image ./episode-01/refs/lin-wan.png \
  --prompt "9:16 shallow-DOF rooftop close-up in night rain. @image1 steps forward, rain dripping from her silver hair, and speaks in cold hushed Mandarin: \"这块记忆芯片，是你亲手伪造的吧？\" Crisp close-mic voice with rooftop rain ambience and distant thunder." \
  --duration 6 \
  --aspect-ratio 9:16 \
  --out ./episode-01/shots

# Extended continuous dialogue monologue on HappyWan 45s long-take route
npx -y scenepond video \
  --model alibaba/happywan-jh/image-to-video \
  --first-frame ./episode-01/refs/lin-wan.png \
  --long-take \
  --aspect-ratio 9:16 \
  --prompt "Continuous slow push-in on rooftop rain confrontation as she delivers her full monologue with subtle trembling micro-expressions and synchronized close-mic speech..." \
  --out ./episode-01/shots
```

### Stage D — Safe polling & draft-first cost control

1. **Draft-first budgeting**: Validate complex fight choreography at `480p` or `720p` first, then re-render approved hero shots at `1080p`.
2. **NEVER double-submit `in_progress` video tasks**: Video generation takes 1–4 minutes. Always poll an `in_progress` `task_id` via the free read-only `task` command:

```bash
npx -y scenepond task <task_id> --wait 120 --out ./episode-01/shots
```
