# SharkTube

YouTube player plugin for Sharkord that lets users watch YouTube videos together in a voice channel.

## Installation

1. Download the latest release from the [Releases](https://github.com/Behbody/SharkTube/releases) page.
    
2. Install the plugin through your Sharkord server.
    

## Usage

Open the YouTube player from the button in the voice channel:

- ** paste a  YouTube link** — plays a YouTube video or adds it to the queue.
    
- **Play** — starts video playback.
    
- **Stop** — stops the current video and moves to the next one in the queue.
    
- **Skip** — skips the current video .
    
- **Queue** — view and manage upLightning

coming videos.
    

## Dependencies

The plugin downloads the required binaries (yt-dlp nightly and ffmpeg) on first run into its plugin data directory. They are stored between plugin updates.

## Development

Run `bun run setup` to set up the development environment.

- `bun run dev` — builds the plugin during development.
    
- `bun run build` — creates a production build.
    
- `bun run publish` — publishes the plugin to the GitHub repository.
