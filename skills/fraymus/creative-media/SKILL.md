---
name: creative-media
description: Images, speech and 3D/video with the Creative Media stack (ComfyUI, Speaches, offline Blender bpy + FFmpeg worker) versus the local make_video.py, under the 12 GB single-GPU rule.
---

# Skill: creative media

## What runs where
- **ComfyUI** (host :8188, RTX 5070 12 GB, CUDA): image generation. You reach image generation through the admin tool
  `generate_image`; the sandbox cannot call ComfyUI directly.
- **Speaches** (host :8010, OpenAI-compatible): Whisper speech-to-text and Kokoro text-to-speech. You get speech through `synthesize_audio`.
- **Blender bpy + FFmpeg worker** (`fraymus-media` `media-worker`, `network_mode: none`): real `.glb` / `.obj` / `.mp4` renders from a
  Python bpy script. It is host-side: write the script in /work, and ask Vaughn to run it, e.g.
  `docker compose run --rm media-worker blender -b -P /jobs/scene.py` (see fraymus-media/README.md).
- **Local, in your sandbox:** `python3 /work/tools/make_video.py` (Piper + faster-whisper + ffmpeg on CPU), @video-creation.
  Use it for narrated, captioned MP4s; use the worker only when real 3D geometry or Blender renders are needed.

## 12 GB VRAM rule (one GPU)
ComfyUI, Unsloth training and Ollama models share one 12 GB card. Run one heavy GPU job at a time: no image batch while a
training run or a large model is loaded. If a job fails with out-of-memory, say so; smaller resolution or batch, never retry in a loop.

## Provenance
Every artifact gets a receipt (`receipts.py log`) naming the tool and model used. Say plainly what was generated and by what.
