// Bot nickname progress & profile description scheduling + avatar cover updater.
export function scheduleBotDescription(player, immediate = false) {
    if (player.descTimer) {
        clearTimeout(player.descTimer);
        player.descTimer = null;
    }
    const run = () => {
        player.descTimer = null;
        const lanShortUrl = process.env.MUSIC_UI_SHORT_URL || "http://127.0.0.1:3311";
        void player.ts.setDescription(lanShortUrl);
    };
    if (immediate) run();
    else {
        player.descTimer = setTimeout(run, 800);
        player.descTimer.unref?.();
    }
}

export async function updateBotCover(player, track) {
    try {
        const image = await player.sources.cover(track);
        if (image && player.current?.id === track.id) {
            await player.ts.setAvatar(image);
        }
    } catch (err) {
        console.error(`封面更新失败: ${err.message}`);
    }
}

export function updateBotTrackNickname(player, track, elapsedMs, paused, force = false) {
    const displayTrack = track?.isLive
        ? { ...track, name: track.liveTitle ? `📻${track.liveTitle}` : `📻${track.name}`, durationMs: 0 }
        : track;
    void player.nowPlayingNotifier.update(displayTrack, {
        elapsedMs: track?.isLive ? 0 : elapsedMs,
        speed: 1,
        paused,
    }, force).catch((error) => {
        console.error(`播放进度昵称更新失败: ${error.message}`);
    });
}
