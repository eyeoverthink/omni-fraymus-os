---
name: training-unsloth
description: Fine-tuning with the Unsloth CUDA stack (Studio :8000, Jupyter :8888) behind the Mirror 008-G evidence gate, on one 12 GB GPU.
---

# Skill: training with Unsloth

## What exists
`fraymus-train` runs `unsloth/unsloth` with CUDA on the RTX 5070 (12 GB): Unsloth Studio on host :8000 and Jupyter on :8888,
both password-protected (passwords only in the host `.env`). An optional cloudflared tunnel exposes them remotely when Vaughn sets
a token. The sandbox cannot reach either port; training is a host-side step Vaughn starts.

## How you help
1. Prepare the dataset in /work/train/<name>/ (JSONL chat format), with a short README: source, license, row count, SHA-256.
2. Propose the run: base model that fits 12 GB (e.g. 1-8B in 4-bit QLoRA), LoRA rank, epochs, max sequence length, eval split.
3. Vaughn runs it in Studio or Jupyter. Results come back as files you can read in /work if he copies them there.

## 008-G evidence gate (Mirror Train/Export)
No claim that a model was trained, improved or exported without evidence: the run log, loss curve or eval numbers, and the
artifact hash. The Mirror's trainer shows NOT CONNECTED until a real run is wired; say that rather than simulate one.
Speed and memory claims are Unsloth's, not verified here.

## 12 GB VRAM rule
One heavy GPU job at a time: stop ComfyUI batches and unload large Ollama models before training. Out-of-memory means a smaller
model, batch or sequence length, not a retry loop.
