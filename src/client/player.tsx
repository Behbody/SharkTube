import {
  iconButtonVariants,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@sharkord/ui";
import {
  createCallAction,
  useCanUseAction,
  usePermission,
  usePush,
  useStoreSelector,
} from "@sharkord/plugin-sdk/client";
import type { CSSProperties, FormEvent } from "react";
import { memo, useEffect, useState } from "react";
import type { TPlugin, TYoutubeActionResult, TYoutubePlayerState } from "../types";

const callAction = createCallAction<TPlugin>();

const EMPTY_PLAYER: TYoutubePlayerState = {
  status: "idle",
  title: null,
  thumbnailUrl: null,
  durationSeconds: null,
  positionSeconds: 0,
  error: null,
  ownerUserId: null,
  queue: [],
};

const panelStyle: CSSProperties = {
  width: 360,
  maxWidth: "calc(100vw - 28px)",
  padding: 16,
  color: "var(--foreground)",
  background: "var(--popover)",
  border: "1px solid var(--border)",
  borderRadius: "calc(var(--radius) + 2px)",
  boxShadow: "0 16px 48px rgba(0,0,0,.34)",
};

const inputStyle: CSSProperties = {
  width: "100%",
  minWidth: 0,
  boxSizing: "border-box",
  padding: "11px 12px",
  border: "1px solid var(--input)",
  borderRadius: "var(--radius)",
  background: "var(--background)",
  color: "var(--foreground)",
  outline: "none",
  fontSize: 13,
};

const buttonBase: CSSProperties = {
  minHeight: 34,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 7,
  border: "1px solid var(--border)",
  borderRadius: "var(--radius)",
  padding: "8px 11px",
  fontSize: 12,
  fontWeight: 650,
  cursor: "pointer",
  whiteSpace: "nowrap",
};

const mutedButton: CSSProperties = {
  ...buttonBase,
  background: "var(--secondary)",
  color: "var(--secondary-foreground)",
};

const disabledStyle: CSSProperties = { opacity: 0.42, cursor: "not-allowed" };

const YoutubeIcon = ({ size = 20, cutoutColor = "var(--background)" }: { size?: number; cutoutColor?: string }) => (
  <svg width={size} height={size * 0.72} viewBox="0 0 24 17.2" aria-hidden="true">
    <path
      fill="currentColor"
      d="M23.5 2.7A3 3 0 0 0 21.4.6C19.5.1 12 .1 12 .1S4.5.1 2.6.6A3 3 0 0 0 .5 2.7 31 31 0 0 0 0 8.6a31 31 0 0 0 .5 5.9 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1 31 31 0 0 0 .5-5.9 31 31 0 0 0-.5-5.9Z"
    />
    <path fill={cutoutColor} d="m9.6 12.1 6.2-3.5-6.2-3.5v7Z" />
  </svg>
);

const SmallIcon = ({ kind, size = 14 }: { kind: "play" | "pause" | "skip" | "stop" | "plus"; size?: number }) => {
  const common = { width: size, height: size, viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  if (kind === "play") return <svg {...common}><path d="m6.5 4.5 9 5.5-9 5.5z" fill="currentColor" stroke="none" /></svg>;
  if (kind === "pause") return <svg {...common}><path d="M7 4.5v11M13 4.5v11" /></svg>;
  if (kind === "skip") return <svg {...common}><path d="m4.5 4.5 8 5.5-8 5.5z" fill="currentColor" stroke="none" /><path d="M15.5 4.5v11" /></svg>;
  if (kind === "stop") return <svg {...common}><rect x="5" y="5" width="10" height="10" rx="1.5" fill="currentColor" stroke="none" /></svg>;
  return <svg {...common}><path d="M10 4v12M4 10h12" /></svg>;
};

const statusLabel = (player: TYoutubePlayerState): string => {
  switch (player.status) {
    case "preparing": return "Preparing";
    case "playing": return "Playing";
    case "paused": return "Paused";
    case "error": return "Needs attention";
    default: return "Ready";
  }
};

const getErrorMessage = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : "Something went wrong.";

const formatPlaybackTime = (value: number | null | undefined): string => {
  if (value == null || !Number.isFinite(value)) return "--:--";
  const total = Math.max(0, Math.floor(value));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
};

const Player = memo(() => {
  const voiceChannelId = useStoreSelector((state) => state.currentVoiceChannelId);
  const ownUserId = useStoreSelector((state) => state.ownUserId);
  const canStart = useCanUseAction<TPlugin>("startYoutube");
  const canQueue = useCanUseAction<TPlugin>("enqueueYoutube");
  const canPause = useCanUseAction<TPlugin>("toggleYoutubePause");
  const canSkip = useCanUseAction<TPlugin>("skipYoutube");
  const canStop = useCanUseAction<TPlugin>("stopYoutube");
  const canStopOthers = usePermission("stop_others");

  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [player, setPlayer] = useState<TYoutubePlayerState>(EMPTY_PLAYER);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const [notice, setNotice] = useState("");

  usePush<TPlugin>(({ channelId, player: nextPlayer }) => {
    if (channelId !== voiceChannelId) return;
    setPlayer(nextPlayer);
    if (nextPlayer.status !== "error") setLocalError("");
  });

  useEffect(() => {
    setPlayer(EMPTY_PLAYER);
    setLocalError("");
    setNotice("");
    if (voiceChannelId == null) return;

    let cancelled = false;
    callAction("getYoutubeState")
      .then((state) => {
        if (!cancelled) setPlayer(state);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLocalError(getErrorMessage(error));
      });

    return () => { cancelled = true; };
  }, [voiceChannelId]);

  const isActive = player.status === "preparing" || player.status === "playing" || player.status === "paused";
  const canControlCurrent =
    canStop &&
    (player.ownerUserId == null || player.ownerUserId === ownUserId || canStopOthers);
  const error = localError || player.error;
  const queue = player.queue ?? [];
  const isPaused = player.status === "paused";
  const durationSeconds = player.durationSeconds;
  const elapsedSeconds = Math.min(
    durationSeconds ?? Number.POSITIVE_INFINITY,
    Math.max(0, player.positionSeconds),
  );
  const progressPercent = durationSeconds != null && durationSeconds > 0
    ? Math.min(100, (elapsedSeconds / durationSeconds) * 100)
    : 0;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanUrl = url.trim();
    if (!cleanUrl || busy) return;

    setBusy(true);
    setLocalError("");
    setNotice("");
    try {
      const result: TYoutubeActionResult = isActive
        ? await callAction("enqueueYoutube", { url: cleanUrl })
        : await callAction("startYoutube", { url: cleanUrl });
      setPlayer(result.player);
      setUrl("");
      setNotice(result.message);
    } catch (error) {
      setLocalError(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const runControl = async (action: "toggleYoutubePause" | "skipYoutube" | "stopYoutube") => {
    if (busy || !canControlCurrent) return;
    setBusy(true);
    setLocalError("");
    setNotice("");
    try {
      const result: TYoutubeActionResult = await callAction(action);
      setPlayer(result.player);
      setNotice(result.message);
    } catch (error) {
      setLocalError(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  if (voiceChannelId == null) return null;

  const buttonOpacity = (disabled: boolean): CSSProperties => disabled ? disabledStyle : {};
  const canSubmit = isActive ? canQueue : canStart;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={iconButtonVariants({ variant: "ghost", size: "sm" })}
          aria-label="SharkTube"
          title="SharkTube"
        >
          <YoutubeIcon />
          {isActive ? (
            <span style={{ width: 7, height: 7, marginLeft: 3, borderRadius: 99, background: isPaused ? "var(--muted-foreground)" : player.status === "playing" ? "#22c55e" : "#eab308" }} />
          ) : player.status === "error" ? (
            <span style={{ width: 7, height: 7, marginLeft: 3, borderRadius: 99, background: "var(--destructive)" }} />
          ) : null}
        </button>
      </PopoverTrigger>

      <PopoverContent align="end" style={panelStyle}>
        <div style={{ display: "flex", alignItems: "center", gap: 11, marginBottom: 15 }}>
          <div style={{ width: 38, height: 38, display: "grid", placeItems: "center", background: "var(--secondary)", border: "1px solid var(--border)", borderRadius: 10, color: "var(--foreground)", flex: "none" }}>
            <YoutubeIcon size={22} cutoutColor="var(--secondary)" />
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
              <strong style={{ fontSize: 15, letterSpacing: "-.2px" }}>SharkTube</strong>
            </div>
            <div style={{ marginTop: 3, color: "var(--muted-foreground)", fontSize: 11 }}>Watch YouTube videos together.</div>
          </div>
          <span style={{ fontSize: 10, color: "var(--muted-foreground)", whiteSpace: "nowrap" }}>{statusLabel(player)}</span>
        </div>

        <form onSubmit={handleSubmit} style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 7 }}>
          <input
            style={inputStyle}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="Paste a YouTube link…"
            aria-label="YouTube video URL"
            type="text"
            autoComplete="off"
            disabled={!canSubmit || busy}
          />
          <button
            type="submit"
            disabled={!canSubmit || busy || !url.trim()}
            style={{ ...buttonBase, background: "var(--primary)", color: "var(--primary-foreground)", borderColor: "transparent", ...buttonOpacity(!canSubmit || busy || !url.trim()) }}
          >
            <SmallIcon kind={isActive ? "plus" : "play"} />
            {busy ? "…" : isActive ? "Queue" : "Play"}
          </button>
        </form>

        {player.status === "preparing" ? (
          <div style={{ marginTop: 9, fontSize: 11, color: "var(--muted-foreground)" }}>
            Getting the video ready…
          </div>
        ) : null}

        {(player.title || player.thumbnailUrl) ? (
          <div style={{ marginTop: 15, padding: 10, background: "var(--secondary)", border: "1px solid var(--border)", borderRadius: 9 }}>
            <div style={{ display: "flex", gap: 11, alignItems: "center" }}>
              {player.thumbnailUrl ? (
                <img src={player.thumbnailUrl} alt="" style={{ width: 94, height: 59, objectFit: "cover", borderRadius: 6, flex: "none", background: "var(--background)" }} />
              ) : (
                <div style={{ width: 94, height: 59, display: "grid", placeItems: "center", borderRadius: 6, background: "var(--background)", color: "var(--muted-foreground)", flex: "none" }}><YoutubeIcon size={23} /></div>
              )}
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 9, color: "var(--muted-foreground)", fontWeight: 750, letterSpacing: ".6px" }}>
                  {player.status === "playing" ? "NOW PLAYING" : player.status === "paused" ? "PAUSED" : player.status === "preparing" ? "UP NEXT" : "LAST VIDEO"}
                </div>
                <div style={{ marginTop: 4, fontSize: 12, fontWeight: 650, lineHeight: 1.35, overflowWrap: "anywhere" }}>{player.title}</div>
                {durationSeconds != null ? (
                  <div style={{ marginTop: 5, fontSize: 10, color: "var(--muted-foreground)", fontVariantNumeric: "tabular-nums" }}>Duration · {formatPlaybackTime(durationSeconds)}</div>
                ) : null}
              </div>
            </div>

            <div style={{ marginTop: 11 }}>
              <div
                role="progressbar"
                aria-label="Video playback progress"
                aria-valuemin={0}
                aria-valuemax={durationSeconds ?? 0}
                aria-valuenow={durationSeconds == null ? 0 : elapsedSeconds}
                style={{ height: 4, overflow: "hidden", borderRadius: 99, background: "var(--border)" }}
              >
                <div style={{ width: `${progressPercent}%`, height: "100%", borderRadius: 99, background: "var(--primary)", transition: "width .35s linear" }} />
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6, color: "var(--muted-foreground)", fontSize: 10, fontVariantNumeric: "tabular-nums" }}>
                <span>{formatPlaybackTime(elapsedSeconds)}</span>
                <span>{formatPlaybackTime(durationSeconds)}</span>
              </div>
            </div>
          </div>
        ) : null}

        {error ? (
          <div role="alert" style={{ marginTop: 11, padding: 10, borderRadius: 8, background: "var(--secondary)", color: "var(--destructive)", fontSize: 11, lineHeight: 1.45, overflowWrap: "anywhere" }}>{error}</div>
        ) : null}
        {notice && !error ? <div style={{ marginTop: 8, color: "var(--muted-foreground)", fontSize: 10 }}>{notice}</div> : null}

        {isActive ? (
          <div style={{ display: "grid", gridTemplateColumns: "1.1fr 1fr 1fr", gap: 7, marginTop: 13 }}>
            <button type="button" onClick={() => void runControl("toggleYoutubePause")} disabled={!canPause || !canControlCurrent || busy || player.status === "preparing"} style={{ ...buttonBase, background: "var(--primary)", color: "var(--primary-foreground)", borderColor: "transparent", ...buttonOpacity(!canPause || !canControlCurrent || busy || player.status === "preparing") }}>
              <SmallIcon kind={isPaused ? "play" : "pause"} />{isPaused ? "Resume" : "Pause"}
            </button>
            <button type="button" onClick={() => void runControl("skipYoutube")} disabled={!canSkip || !canControlCurrent || busy || queue.length === 0} style={{ ...mutedButton, ...buttonOpacity(!canSkip || !canControlCurrent || busy || queue.length === 0) }}>
              <SmallIcon kind="skip" />Skip
            </button>
            <button type="button" onClick={() => void runControl("stopYoutube")} disabled={!canStop || !canControlCurrent || busy} style={{ ...mutedButton, color: "var(--destructive)", ...buttonOpacity(!canStop || !canControlCurrent || busy) }}>
              <SmallIcon kind="stop" />Stop
            </button>
          </div>
        ) : null}

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 17, marginBottom: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
            <strong style={{ fontSize: 11 }}>Up next</strong>
            <span style={{ minWidth: 18, height: 18, display: "grid", placeItems: "center", padding: "0 5px", borderRadius: 6, background: "var(--secondary)", color: "var(--muted-foreground)", fontSize: 10, fontWeight: 700 }}>{queue.length}</span>
          </div>
          <span style={{ fontSize: 9, color: "var(--muted-foreground)" }}>MAX 25 VIDEOS</span>
        </div>

        {queue.length > 0 ? (
          <div style={{ display: "grid", gap: 5, maxHeight: 178, overflowY: "auto", paddingRight: 2 }}>
            {queue.map((item, index) => (
              <div key={item.id} style={{ display: "flex", alignItems: "center", gap: 9, padding: 7, borderRadius: 7, background: "var(--secondary)", border: "1px solid var(--border)" }}>
                <span style={{ width: 15, textAlign: "center", color: "var(--muted-foreground)", fontSize: 10, fontVariantNumeric: "tabular-nums" }}>{index + 1}</span>
                {item.thumbnailUrl ? <img src={item.thumbnailUrl} alt="" style={{ width: 48, height: 31, objectFit: "cover", borderRadius: 4, flex: "none" }} /> : <div style={{ width: 48, height: 31, display: "grid", placeItems: "center", borderRadius: 4, background: "var(--background)", flex: "none", color: "var(--muted-foreground)" }}><YoutubeIcon size={15} /></div>}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 10, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.title}</div>
                  <div style={{ marginTop: 2, fontSize: 9, color: item.status === "error" ? "var(--destructive)" : "var(--muted-foreground)" }}>
                    {item.status === "loading" ? "Loading details…" : item.status === "error" ? "Could not load" : `Queued${item.durationSeconds != null ? ` · ${formatPlaybackTime(item.durationSeconds)}` : ""}`}
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div style={{ padding: "15px 10px", textAlign: "center", border: "1px dashed var(--border)", borderRadius: 8, color: "var(--muted-foreground)", fontSize: 11 }}>
            {isActive ? "Your queue is empty. Add a video above." : "Your queue is empty."}
          </div>
        )}

        <div style={{ marginTop: 13, paddingTop: 10, borderTop: "1px solid var(--border)", color: "var(--muted-foreground)", fontSize: 10, lineHeight: 1.4 }}>
          Watch YouTube videos together in your voice channel.
        </div>
      </PopoverContent>
    </Popover>
  );
});

export { Player };
