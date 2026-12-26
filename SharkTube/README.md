# SharkTube — v0.0.1

**Watch YouTube videos together in Sharkord.**

SharkTube publishes YouTube video and audio as a synchronized stream in a Sharkord voice channel. Join a voice channel and open the monochrome SharkTube button in the top bar.

## Features

- Play YouTube videos in a Sharkord voice channel with synchronized audio and video.
- Show the current video's title, thumbnail, elapsed time, total duration, and live playback progress.
- Show the duration of upcoming videos when YouTube provides it.
- Shared queue per voice channel, with up to 25 upcoming videos.
- Pause and resume audio and video together.
- Skip the current video without losing later queue items.
- Stop only the current video and advance to the next queued video.
- Automatically play the next queued item when the current video ends.
- Continue to the next item if a queued video cannot be played.

The progress display is informational; seeking by clicking the progress bar is not currently supported. Live streams or videos without a reported duration show an unknown total duration.

## Playback pipeline

1. yt-dlp resolves the video's title, thumbnail, and duration.
2. yt-dlp streams one combined audio/video format to stdout.
3. FFmpeg stage one encodes H.264 video and Opus audio into timestamped MPEG-TS.
4. FFmpeg stage two paces the MPEG-TS in real time, sends both RTP tracks, and reports the media clock.
5. The RTP progress clock is pushed to all clients in the voice channel to keep the progress display synchronized.
6. Sharkord publishes both producers as one external voice stream.

The yt-dlp-to-FFmpeg pipe follows Sharkord Music Bot. The two-stage FFmpeg setup and bounded inter-process buffer follow the approach used by Sharkord IPTV.

## Controls

- **Play** starts a video when nothing is currently playing.
- **Queue** adds another video while a session is active or paused.
- **Pause / Resume** pauses or resumes audio and video together.
- **Skip** ends the current item and starts the next item in the queue.
- **Stop** ends only the current item and starts the next queued item. If the queue is empty, the stream ends.
- When a video reaches the end naturally, SharkTube automatically starts the next queued item.

The queue is held in memory per voice channel. It is cleared when the voice runtime closes or the plugin is unloaded, and does not persist across server restarts.

## Permissions

- **Control SharkTube** allows members to start videos and add them to the shared queue.
- **Control other users' SharkTube sessions** lets a member pause, skip, or stop a session started by someone else. By default, this is owner-only.

## Runtime dependencies

SharkTube manages yt-dlp and FFmpeg binaries in Sharkord's persistent plugin data directory:

```text
plugin-data/sharktube/bin/
├── yt-dlp
└── ffmpeg-iptv
```

The plugin ID is `sharktube`, matching the package name and release archive.

First-time setup requires outbound HTTPS access to GitHub. Automatic runtime binary downloads currently support Linux x86_64 servers only.

## Build and test locally

Install Bun and Git, then run:

```bash
bun run setup
bun run build
```

The builder creates `dist/sharktube/` and an installable `dist/sharktube-0.0.1.tar.gz` release archive (the filename uses the manifest ID and package version). Upload that archive through **Server Settings → Plugins**. The project source ZIP is for development and is not the installable plugin archive.

To test directly on a local Sharkord server, copy `.env.example` to `.env`, set `SHARKORD_PLUGINS_PATH`, and use the SDK's development workflow.

## Publish to the Sharkord marketplace

The public source repository is [behbody/SharkTube](https://github.com/behbody/SharkTube).
The marketplace logo is served from `assets/sharktube-logo.png`; the repository must be public for Sharkord to fetch it.

### 1. Create and push the GitHub repository

Create an **empty public** repository named `SharkTube` under the GitHub account `behbody`. Do not initialize it with another README, license, or `.gitignore`; those files are already included here.

From this project directory, run:

```bash
git init
git add .
git commit -m "Prepare SharkTube v0.0.1"
git branch -M main
git remote add origin https://github.com/behbody/SharkTube.git
git push -u origin main
```

Confirm that this URL opens the image: <https://raw.githubusercontent.com/behbody/SharkTube/main/assets/sharktube-logo.png>.

### 2. Prepare the publishing token

Create a GitHub personal access token with the `repo` scope. Copy `.env.example` to `.env` and put the token in `.env`:

```env
GITHUB_TOKEN=your_token_here
```

Keep `.env` private. It is excluded by `.gitignore`; never commit or share the real token.

### 3. Set up the SDK and build

Install Bun and Git, then run:

```bash
bun run setup
bun run build
```

The setup script clones and links the current Sharkord SDK and plugin builder. The builder checks that the manifest `sdkVersion` matches the linked SDK.

With the manifest ID `sharktube` and package version `0.0.1`, the build output should include:

```text
dist/
├── sharktube/
├── sharktube-0.0.1.tar.gz
└── 0.0.1.json
```

The `.tar.gz` is the installable plugin archive. The source ZIP is not an installable plugin.

### 4. Publish the release and marketplace entry

Before publishing, commit and push any final changes. Then run:

```bash
bun run publish
```

The publishing script targets `behbody/SharkTube`. It builds the plugin, creates a GitHub release tagged `v0.0.1` with the archive and version file, then opens a pull request against `Sharkord/plugins` to add or update the marketplace listing.

### 5. Complete the marketplace listing

Review the generated pull request at [Sharkord/plugins](https://github.com/Sharkord/plugins). Check that `plugin.json` contains the name, description, author, homepage, and logo from `manifest.json`. Add screenshots, tags, and categories to the registry's `plugin.json` if they are not populated automatically; these fields are maintained in the registry rather than the plugin manifest.

After the registry pull request is merged, SharkTube becomes available in Server Settings → Plugins → Marketplace. Servers only see releases whose `sdkVersion` matches their installed SDK.

### Publishing future updates

For each release, update the version in `package.json` (the builder takes the release version from there), run `bun run build`, check the output archive name, commit and push, then run `bun run publish`. Use a new SemVer version every time; an existing Git tag or registry version cannot be published again.

## Test checklist

- [ ] Install on a clean Sharkord server and verify dependency setup.
- [ ] Play short and long YouTube videos.
- [ ] Confirm the progress bar and elapsed time move while playing.
- [ ] Confirm elapsed time stops while paused and continues after resume.
- [ ] Confirm total video duration is shown when metadata contains it.
- [ ] Confirm audio and video remain synchronized.
- [ ] Queue multiple videos; verify Skip, Stop-current, and natural completion preserve queue order.
- [ ] Confirm an unavailable video does not destroy the rest of the queue.
- [ ] Unload the plugin and verify all child processes and voice streams are cleaned up.

## References

- [Sharkord Music Bot — yt-dlp pipe](https://github.com/Sharkord/music-bot/blob/main/src/server/yt-dlp.ts)
- [Sharkord IPTV — FFmpeg pipeline](https://github.com/Sharkord/iptv/blob/main/src/server/ffmpeg.ts)
- [Sharkord voice API](https://sharkord.com/docs/plugins/server/voice)
- [Sharkord plugin marketplace publishing guide](https://sharkord.com/docs/plugins/marketplace)
