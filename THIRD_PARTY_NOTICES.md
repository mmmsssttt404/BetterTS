# Third-Party Notices

BetterTS is licensed under the GNU GPL-3.0 License for its own code. Runtime deployments integrate or interface with the following external components, each governed by its own license:

- **@honeybbq/teamspeak-client** (`HoneyBBQ/teamspeak-js`) — MIT License. Supports TeamSpeak 3 / 5 / 6 voice protocol handshakes, Opus voice, WebQuery, and TS6 screen-share signalling.
- **@discordjs/opus** — MIT / BSD-3-Clause (`libopus`).
- **music-metadata** / **axios** — MIT License.
- **NeteaseCloudMusicApi** — MIT License (optional upstream API library).
- **FFmpeg** (`ffmpeg` / `ffmpeg-static`) — LGPL / GPL depending on build flags (invoked as a separate external process).
- **LX Music compatibility modules** — see [musicbot/LICENSE-LX-Music.txt](musicbot/LICENSE-LX-Music.txt) and [musicbot/LX-ONLINE-NOTICE.md](musicbot/LX-ONLINE-NOTICE.md).
- **TeamSpeak Server** (`teamspeak` / `teamspeaksystems/teamspeak6-server`) — proprietary TeamSpeak Systems GmbH license (not redistributed in this repository; users must accept TeamSpeak EULA when running official images).
- **Optional external tools** (not bundled): `yt-dlp` (Unlicense), `edge-tts` (LGPL-3.0 / Microsoft online endpoint), `GPT-SoVITS` (MIT), `Navidrome` (GPL-3.0), `Screego` (GPL-3.0).

No copyrighted audio clips, TTS voice weights, cookies, or third-party server binaries are bundled in this repository.
