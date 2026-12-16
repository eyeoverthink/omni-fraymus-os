---
name: video-creation
description: Make narrated, captioned MP4 videos offline with Piper TTS, faster-whisper, Pillow and ffmpeg.
---

# Skill: make videos (offline)

## Quick path: one tool call (no shell)
render_video draws the pictures itself: render_video({prompt, text, title, seconds: 10, format: "portrait"}), or
shots [{prompt, text?, seconds}] for up to 4 different pictures. title shows on the whole video, text is a caption.
Do not call generate_image first, never make up image URLs, leave audio out. See tool-chaining for why.
Use the shell route below when you need a narrated, captioned clip.

Everything runs locally on CPU: Piper TTS (`$PIPER_VOICE`, en_US lessac), faster-whisper tiny.en (`$WHISPER_MODEL`),
Pillow, ffmpeg/ffprobe (with libass for subtitles).

## One command
    python3 /work/tools/make_video.py --text "Your narration." --title "Title card" \
        --out /work/videos/my-clip.mp4 --size 1080x1920      # 9:16; use 1280x720 for 16:9
Outputs .mp4 (burned-in captions), .wav (voice), .srt (captions), .png (card) and a receipt. Add `--image bg.png`
for your own background, `--no-burn` to keep captions only in the .srt.

## Pieces
- Voice only: `python3 -c "..."` with `from piper import PiperVoice` (see make_video.py `tts`), or
  `echo "text" | python3 -m piper -m $PIPER_VOICE -f out.wav`.
- Captions for any audio/video: `make_video.py`'s `stt()` or faster-whisper directly; write SRT.
- Edit: `ffmpeg -i in.mp4 -ss 5 -t 10 -c copy cut.mp4`; vertical crop
  `-vf "crop=ih*9/16:ih,scale=1080:1920"`; mix music `-filter_complex amix=inputs=2:duration=first`.
- Check: `ffprobe -v error -show_entries stream=codec_type,codec_name,width,height -of json out.mp4`.

Keep clips short (each run has a time limit); render long videos in segments and concat with
`ffmpeg -f concat -safe 0 -i list.txt -c copy full.mp4`. Receipt every video you deliver.
