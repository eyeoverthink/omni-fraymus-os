---
name: cinema-director
description: Direct an original moving shot or a narrated 1–6 shot MP4 with local assets, camera moves and verified export.
---

# Cinema director

Use only the current job's offered tools. A skill is guidance, not permission. In Plan mode stop after step 1.

1. Turn the brief into a shot list: target viewer, aspect ratio, duration, subject, action, framing, camera move,
   sound and intended cut. Default to three 3-second shots, landscape. Set a visual continuity anchor (palette,
   lighting, subject details and lens) and repeat it in every prompt. Respect supplied asset rights and consent.
2. For **subject motion** use `generate_video` if offered. Write a single prompt: subject and action, setting,
   one camera move, light and end pose. A seed is optional. The operator's graph determines size and length.
   This returns a finished shot; do not pass MP4s to `render_video`. If unavailable, offer a still animatic and
   label it accurately. Never describe a pan across a still as generated character movement.
3. For **narrated edits** call `synthesize_audio` once with the exact short script. Use the returned `audio_url`
   and round `seconds` up for scheduling. Fit the voiceover within 30 seconds; shorten it with user consent
   rather than cutting it off. Skip this step for silent cuts.
4. Reuse supplied generated still URLs or call `generate_image` per shot. Try 1344×768, 768×1344 or 1024×1024.
   Keep subjects inside the center crop. Record prompts and returned seeds for retakes. Use `analyze_image` if
   available before claiming details about a generated frame. Keep the exact `image_url` of each approved take.
5. `render_video` takes `format` (landscape, portrait or square), optional `audio` (the WAV URL), and `shots`.
   Each shot has `image` (the exact local image URL), `seconds` (integer 1–10), `motion` (still, push_in,
   pull_out, pan_left or pan_right). Use 1–6 shots, total ≤30 seconds. Open wide, move in on the detail,
   hold the final frame. For revisions change only the requested shot, reusing the other image URLs.
6. Deliver only successful results. Report generated vs animated, dimensions, actual duration, seed if applicable,
   and SHA-256 from the result. The thread displays the artifact. A queued workflow is not an export.
   Do not retry denied calls, publish externally, invent links, or claim visual review from metadata alone.

For burned captions or title cards, use the separate `video-creation` workflow only if shell access is permitted.
