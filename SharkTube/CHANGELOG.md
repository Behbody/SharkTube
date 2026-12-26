# Changelog

## 0.0.1

Initial public release.

- Play YouTube videos in Sharkord voice channels with synchronized audio and video.
- Show the current video's title, thumbnail, elapsed time, total duration, and live playback progress.
- Show the duration of upcoming videos when YouTube provides it.
- Maintain a shared per-channel queue with up to 25 upcoming videos.
- Pause and resume audio and video together.
- Skip the current video without losing later queue items.
- Stop only the current video and advance to the next queued item.
- Automatically advance when a video finishes or cannot be played.
- Use yt-dlp and an IPTV-compatible two-stage FFmpeg pipeline for synchronized RTP output.
- Include a monochrome marketplace logo and GitHub publishing configuration.
