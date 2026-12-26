import { spawn, type ChildProcess } from "node:child_process";
import { Readable, type Writable } from "node:stream";
import type {
  PluginContext,
  PlainTransport,
  Producer,
  Router,
} from "@sharkord/plugin-sdk";
import type { TPlugin, TYoutubePlayerState, TYoutubeQueueItem } from "../types";
import { makeYtDlpBaseArgs, resolveYouTubeVideo, stopChildProcess, validateYouTubePageUrl, type TResolvedVideo } from "./youtube";
import { ensureRuntimeBinaries } from "./binaries";

type TContext = PluginContext<TPlugin>;
type TStreamHandle = ReturnType<TContext["voice"]["createStream"]>;
type TBunProcess = ReturnType<typeof Bun.spawn>;
type TRtpExit = { code: number | null; signal: NodeJS.Signals | null };

type TActiveStream = {
  ctx: TContext;
  channelId: number;
  ownerUserId: number;
  router?: Router;
  routerCloseHandler?: () => void;
  resolver?: TBunProcess;
  ytDlpStream?: TBunProcess;
  ffmpegTranscode?: TBunProcess;
  ffmpegRtp?: ChildProcess;
  ytDlpDiagnostics: string[];
  transcodeDiagnostics: string[];
  rtpDiagnostics: string[];
  videoTransport?: PlainTransport;
  audioTransport?: PlainTransport;
  videoProducer?: Producer;
  audioProducer?: Producer;
  streamHandle?: TStreamHandle;
  title?: string;
  thumbnailUrl?: string;
  durationSeconds: number | null;
  positionSeconds: number;
  startupTimer?: ReturnType<typeof setTimeout>;
  streamReady: boolean;
  stopping: boolean;
  paused: boolean;
  videoBitrate: string;
  preResolvedVideo?: TResolvedVideo;
};

type TQueuedVideo = {
  id: string;
  url: string;
  ownerUserId: number;
  title: string;
  thumbnailUrl: string | null;
  status: "loading" | "ready" | "error";
  video?: TResolvedVideo;
  resolver?: TBunProcess;
};

const FFMPEG_START_TIMEOUT_MS = 120_000;
// stdout mode must use a single combined format. Asking yt-dlp for
// bestvideo+bestaudio can require a postprocessor/mux step that is not a
// dependable stdout stream. Prefer a <=720p progressive format, then the best
// available progressive format at any resolution.
const YT_DLP_VIDEO_FORMAT = "best[height<=720]/best";
const VIDEO_PAYLOAD_TYPE = 102;
const AUDIO_PAYLOAD_TYPE = 111;
const RTP_PACKET_SIZE = 1200;
const MAX_DIAGNOSTIC_LINES = 30;
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const activeStreams = new Map<number, TActiveStream>();
const queuedVideos = new Map<number, TQueuedVideo[]>();
const MAX_QUEUE_LENGTH = 25;
const playerStates = new Map<number, TYoutubePlayerState>();
const IDLE_PLAYER_STATE: TYoutubePlayerState = {
  status: "idle",
  title: null,
  thumbnailUrl: null,
  error: null,
  durationSeconds: null,
  positionSeconds: 0,
  ownerUserId: null,
  queue: [],
};

const isErrorLine = (line: string): boolean =>
  /(?:^ERROR:|\b(?:error|fatal|panic|failed|failure|invalid|unable|unsupported)\b|HTTP Error|could not|broken pipe|ENOENT|EACCES|EPIPE|ECONNRESET|ETIMEDOUT)/i.test(
    line,
  );

const redactUrls = (line: string): string =>
  line.replace(/https?:\/\/\S+/gi, "[URL]");

const appendDiagnostic = (tail: string[], line: string): void => {
  if (!isErrorLine(line)) return;
  tail.push(redactUrls(line).slice(0, 500));
  if (tail.length > MAX_DIAGNOSTIC_LINES) tail.shift();
};

const getPublicQueue = (channelId: number): TYoutubeQueueItem[] =>
  (queuedVideos.get(channelId) ?? []).map((item) => ({
    id: item.id,
    title: item.title,
    thumbnailUrl: item.thumbnailUrl,
    durationSeconds: item.video?.durationSeconds ?? null,
    status: item.status,
  }));

const publishPlayerState = (ctx: TContext, channelId: number): void => {
  const player = {
    ...(playerStates.get(channelId) ?? IDLE_PLAYER_STATE),
    queue: getPublicQueue(channelId),
  };
  try {
    ctx.push.toVoiceChannel(channelId, { channelId, player });
  } catch (error) {
    ctx.logger.debug("[SharkTube] Could not push player state:", error);
  }
};

type TPlayerStateInput = Omit<TYoutubePlayerState, "queue" | "durationSeconds" | "positionSeconds"> &
  Partial<Pick<TYoutubePlayerState, "durationSeconds" | "positionSeconds">> & { queue?: TYoutubeQueueItem[] };

const setPlayerState = (
  ctx: TContext,
  channelId: number,
  player: TPlayerStateInput,
): void => {
  const previous = playerStates.get(channelId) ?? IDLE_PLAYER_STATE;
  playerStates.set(channelId, { ...previous, ...player, queue: getPublicQueue(channelId) });
  publishPlayerState(ctx, channelId);
};

export const getYoutubePlayerState = (channelId: number): TYoutubePlayerState => ({
  ...(playerStates.get(channelId) ?? IDLE_PLAYER_STATE),
  queue: getPublicQueue(channelId),
});

const isCurrentStream = (state: TActiveStream): boolean =>
  activeStreams.get(state.channelId) === state && !state.stopping;

const closeSafely = (close: (() => void) | undefined): void => {
  if (!close) return;
  try {
    close();
  } catch {
    // Cleanup is intentionally idempotent; an item may already be closed.
  }
};

const stopNodeProcess = (child: ChildProcess | undefined): void => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  try {
    child.kill("SIGTERM");
  } catch {
    // It may already have exited.
  }

  setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // It may already have exited.
    }
  }, 1_500);
};

const clearQueuedVideos = (channelId: number): boolean => {
  const queue = queuedVideos.get(channelId);
  if (!queue?.length) {
    queuedVideos.delete(channelId);
    return false;
  }
  for (const item of queue) stopChildProcess(item.resolver);
  queuedVideos.delete(channelId);
  return true;
};

export const stopYoutubeStream = (channelId: number, clearQueue = true): boolean => {
  const state = activeStreams.get(channelId);
  const hadQueue = clearQueue ? clearQueuedVideos(channelId) : false;
  if (!state) {
    if (hadQueue) {
      playerStates.set(channelId, { ...IDLE_PLAYER_STATE, queue: [] });
      const existing = playerStates.get(channelId);
      if (existing) {
        // No active stream remains; the caller will publish through a future action.
        existing.queue = [];
      }
    }
    return hadQueue;
  }

  // Remove it first so process/producer close events cannot clean it twice.
  activeStreams.delete(channelId);
  state.stopping = true;
  if (state.paused) {
    // SIGTERM is pending while a process is SIGSTOPped. Let the children run
    // briefly again so the normal shutdown path can handle them cleanly.
    try { state.ytDlpStream?.kill("SIGCONT"); } catch { /* Process may have exited. */ }
    try { state.ffmpegTranscode?.kill("SIGCONT"); } catch { /* Process may have exited. */ }
    try { state.ffmpegRtp?.kill("SIGCONT"); } catch { /* Process may have exited. */ }
    state.paused = false;
  }
  if (state.startupTimer) {
    clearTimeout(state.startupTimer);
    state.startupTimer = undefined;
  }

  if (state.router && state.routerCloseHandler) {
    try {
      state.router.off("@close", state.routerCloseHandler);
    } catch {
      // The router may already be closed.
    }
  }

  stopChildProcess(state.resolver);
  stopChildProcess(state.ytDlpStream);
  stopChildProcess(state.ffmpegTranscode);
  stopNodeProcess(state.ffmpegRtp);
  closeSafely(state.streamHandle ? () => state.streamHandle?.remove() : undefined);
  closeSafely(state.videoProducer ? () => state.videoProducer?.close() : undefined);
  closeSafely(state.audioProducer ? () => state.audioProducer?.close() : undefined);
  closeSafely(state.videoTransport ? () => state.videoTransport?.close() : undefined);
  closeSafely(state.audioTransport ? () => state.audioTransport?.close() : undefined);
  setPlayerState(state.ctx, channelId, IDLE_PLAYER_STATE);

  return true;
};

const resumeProcess = (process: TBunProcess | undefined): void => {
  if (!process) return;
  try { process.kill("SIGCONT"); } catch { /* Process may have exited. */ }
};

export const toggleYoutubePause = async (channelId: number): Promise<boolean> => {
  const state = activeStreams.get(channelId);
  if (!state || !state.streamReady || state.stopping) {
    throw new Error("There is no active video to pause or resume.");
  }

  const audioProducer = state.audioProducer;
  const videoProducer = state.videoProducer;
  if (!audioProducer || !videoProducer) {
    throw new Error("The audio and video tracks are not ready yet.");
  }

  const shouldPause = !state.paused;
  if (shouldPause) {
    // Producer.pause() is asynchronous. Await both track notifications before
    // suspending the media processes, so audio cannot keep playing during pause.
    try {
      await Promise.all([audioProducer.pause(), videoProducer.pause()]);
      state.ytDlpStream?.kill("SIGSTOP");
      state.ffmpegTranscode?.kill("SIGSTOP");
      state.ffmpegRtp?.kill("SIGSTOP");
      state.paused = true;
    } catch (error) {
      // A partial pause must never leave only one track muted.
      await Promise.allSettled([audioProducer.resume(), videoProducer.resume()]);
      resumeProcess(state.ytDlpStream);
      resumeProcess(state.ffmpegTranscode);
      try { state.ffmpegRtp?.kill("SIGCONT"); } catch { /* Process may have exited. */ }
      throw new Error(`Could not pause both audio and video tracks: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    // Start the media pipeline first, then notify clients that both tracks
    // have resumed. Await mediasoup so the UI cannot report success early.
    try {
      state.ffmpegRtp?.kill("SIGCONT");
      resumeProcess(state.ffmpegTranscode);
      resumeProcess(state.ytDlpStream);
      await Promise.all([audioProducer.resume(), videoProducer.resume()]);
      state.paused = false;
    } catch (error) {
      // Keep the session paused if either producer refuses to resume.
      await Promise.allSettled([audioProducer.pause(), videoProducer.pause()]);
      try { state.ytDlpStream?.kill("SIGSTOP"); } catch { /* Process may have exited. */ }
      try { state.ffmpegTranscode?.kill("SIGSTOP"); } catch { /* Process may have exited. */ }
      try { state.ffmpegRtp?.kill("SIGSTOP"); } catch { /* Process may have exited. */ }
      state.paused = true;
      throw new Error(`Could not resume both audio and video tracks: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  setPlayerState(state.ctx, channelId, {
    status: state.paused ? "paused" : "playing",
    title: state.title ?? null,
    thumbnailUrl: state.thumbnailUrl ?? null,
    error: null,
    ownerUserId: state.ownerUserId,
  });
  return state.paused;
};

export const stopAllYoutubeStreams = (): void => {
  const channelIds = new Set([...activeStreams.keys(), ...queuedVideos.keys()]);
  for (const channelId of channelIds) stopYoutubeStream(channelId);
};

export const getYoutubeStreamOwner = (channelId: number): number | undefined =>
  activeStreams.get(channelId)?.ownerUserId;

const readLines = async (
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
): Promise<void> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r\n|[\n\r]/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) onLine(trimmed);
      }
    }

    buffer += decoder.decode();
    const finalLine = buffer.trim();
    if (finalLine) onLine(finalLine);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Nothing to release.
    }
  }
};

const readNodeLines = (stream: Readable, onLine: (line: string) => void): Promise<void> =>
  readLines(
    Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>,
    onLine,
  );

/**
 * Move a Web ReadableStream into a Node Writable with a bounded 16 MiB queue.
 * This follows Sharkord IPTV's pump: normal Node writable errors/close events
 * are handled here, so an FFmpeg EPIPE cannot become an unhandled Bun sink
 * rejection or take down the plugin process.
 */
const pumpInto = async (
  from: ReadableStream<Uint8Array>,
  to: Writable,
): Promise<void> => {
  const queue: Uint8Array[] = [];
  let queuedBytes = 0;
  let ended = false;
  let failed = false;
  let writerError: unknown;
  let readError: unknown;
  let prematureDestinationClose = false;
  const wake: { writer?: () => void; reader?: () => void } = {};
  const reader = from.getReader();

  const stop = (): void => {
    if (failed) return;
    failed = true;
    wake.reader?.();
    wake.writer?.();
    void reader.cancel().catch(() => undefined);
  };

  const onDestinationError = (): void => {
    if (!to.writableFinished) prematureDestinationClose = true;
    stop();
  };
  const onDestinationClose = (): void => {
    // Reaching source EOF is not enough: Node must confirm that every queued
    // byte has been flushed to the child process before its stdin can close.
    if (!to.writableFinished) prematureDestinationClose = true;
    stop();
  };
  to.on("error", onDestinationError);
  to.on("close", onDestinationClose);

  // Attach a rejection handler immediately. A destination can fail while the
  // source reader is waiting for its next chunk.
  const writer = (async (): Promise<void> => {
    while (!failed) {
      const chunk = queue.shift();
      if (!chunk) {
        if (ended) break;
        await new Promise<void>((resolve) => {
          wake.writer = resolve;
        });
        wake.writer = undefined;
        continue;
      }

      queuedBytes -= chunk.byteLength;
      wake.reader?.();
      const accepted = to.write(chunk);
      if (!accepted) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            to.off("drain", done);
            to.off("error", done);
            to.off("close", done);
            resolve();
          };
          to.on("drain", done);
          to.on("error", done);
          to.on("close", done);
        });
      }
    }

    if (!failed) {
      // Do not return when end() is merely requested. Await the Writable's
      // finish event so buffered stdin bytes are known to have flushed.
      const finished = new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          to.off("finish", onFinish);
          to.off("error", onError);
          to.off("close", onClose);
        };
        const onFinish = (): void => {
          cleanup();
          resolve();
        };
        const onError = (error: Error): void => {
          cleanup();
          reject(error);
        };
        const onClose = (): void => {
          cleanup();
          reject(new Error("FFmpeg RTP closed its stdin before buffered MPEG-TS finished."));
        };
        to.once("finish", onFinish);
        to.once("error", onError);
        to.once("close", onClose);
      });
      to.end();
      await finished;
    }
  })().catch((error: unknown) => {
    writerError = error;
    stop();
  });

  try {
    while (!failed) {
      const { done, value } = await reader.read();
      if (done) break;

      queue.push(value);
      queuedBytes += value.byteLength;
      wake.writer?.();

      if (queuedBytes > MAX_BUFFERED_BYTES && !failed) {
        await new Promise<void>((resolve) => {
          wake.reader = resolve;
        });
        wake.reader = undefined;
      }
    }
  } catch (error) {
    if (!failed) {
      readError = error;
      stop();
    }
  } finally {
    ended = true;
    wake.writer?.();
    if (failed) await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // The stream may already have released its reader after cancellation.
    }
  }

  await writer;
  to.off("error", onDestinationError);
  to.off("close", onDestinationClose);
  if (readError) throw readError;
  if (writerError) throw writerError;
  if (prematureDestinationClose) {
    throw new Error("FFmpeg RTP closed its input before the transcode stream finished.");
  }
};

const makeRtpUrl = (host: string, port: number, rtcpPort: number): string =>
  `rtp://${host}:${port}?pkt_size=${RTP_PACKET_SIZE}&rtcpport=${rtcpPort}`;

const doubledBitrate = (bitrate: string): string => {
  const match = /^(\d{3,5})k$/i.exec(bitrate);
  return match ? `${Number(match[1]) * 2}k` : "3600k";
};

type TMediaOutputOptions = {
  host: string;
  videoPort: number;
  videoRtcpPort: number;
  audioPort: number;
  audioRtcpPort: number;
  videoSsrc: number;
  audioSsrc: number;
  videoBitrate: string;
};

/**
 * Stage one: yt-dlp's single-file stdout stream -> H.264/Opus MPEG-TS.
 * It runs ahead of realtime; Stage two handles pacing and RTP packetization.
 */
const makeTranscodeArgs = (options: Pick<TMediaOutputOptions, "videoBitrate">): string[] => [
  "-hide_banner",
  "-nostats",
  "-loglevel",
  "level+warning",
  "-fflags",
  "+genpts+discardcorrupt",
  "-err_detect",
  "ignore_err",
  "-i",
  "pipe:0",
  "-max_muxing_queue_size",
  "1024",
  "-map",
  "0:v:0",
  "-vf",
  "scale=w='min(1280,iw)':h=-2",
  "-c:v",
  "libx264",
  "-preset",
  "superfast",
  "-tune",
  "zerolatency",
  "-profile:v",
  "baseline",
  "-level",
  "4.0",
  "-pix_fmt",
  "yuv420p",
  "-b:v",
  options.videoBitrate,
  "-maxrate",
  options.videoBitrate,
  "-bufsize",
  doubledBitrate(options.videoBitrate),
  "-r",
  "25",
  "-g",
  "50",
  "-keyint_min",
  "50",
  "-sc_threshold",
  "0",
  "-map",
  "0:a:0",
  "-af",
  "aresample=async=1:first_pts=0",
  "-c:a",
  "libopus",
  "-ar",
  "48000",
  "-ac",
  "2",
  "-b:a",
  "128k",
  "-application",
  "audio",
  "-pes_payload_size",
  "0",
  "-muxdelay",
  "0",
  "-muxpreload",
  "0",
  "-f",
  "mpegts",
  "pipe:1",
];

/** Stage two: pace the timestamp-ordered MPEG-TS and send both RTP tracks. */
const makeRtpArgs = (options: TMediaOutputOptions): string[] => [
  "-hide_banner",
  "-nostats",
  "-loglevel",
  "level+warning",
  // Keep stdout out of the media process's normal output channel, just as
  // IPTV does. A dedicated fd carries progress so it cannot interfere with
  // FFmpeg's stdout handling or fill an unread standard-output pipe.
  "-progress",
  "pipe:3",
  "-re",
  "-readrate_initial_burst",
  "0",
  "-analyzeduration",
  "500000",
  "-f",
  "mpegts",
  "-i",
  "pipe:0",
  "-map",
  "0:v:0",
  "-c:v",
  "copy",
  "-cname",
  "sharktube",
  "-payload_type",
  String(VIDEO_PAYLOAD_TYPE),
  "-ssrc",
  String(options.videoSsrc),
  "-f",
  "rtp",
  makeRtpUrl(options.host, options.videoPort, options.videoRtcpPort),
  "-map",
  "0:a:0",
  "-c:a",
  "copy",
  "-cname",
  "sharktube",
  "-payload_type",
  String(AUDIO_PAYLOAD_TYPE),
  "-ssrc",
  String(options.audioSsrc),
  "-f",
  "rtp",
  makeRtpUrl(options.host, options.audioPort, options.audioRtcpPort),
];

const makeSsrc = (): number => Math.floor(1 + Math.random() * 0xffff_fffe);

const diagnosticText = (tail: string[]): string =>
  tail.slice(-5).join(" | ").slice(0, 650);

const makePipelineFailureMessage = (
  ytDlpExitCode: number,
  transcodeExitCode: number,
  rtpExit: TRtpExit,
  state: TActiveStream,
): string => {
  const rtpDetails = diagnosticText(state.rtpDiagnostics);
  const transcodeDetails = diagnosticText(state.transcodeDiagnostics);
  const ytDlpDetails = diagnosticText(state.ytDlpDiagnostics);

  // Prefer the downstream FFmpeg's error over an upstream SIGPIPE caused by
  // that same failure. This avoids blaming yt-dlp when RTP output died first.
  if (rtpExit.code !== 0) {
    const status = rtpExit.code == null ? `signal ${rtpExit.signal ?? "unknown"}` : `exit code ${rtpExit.code}`;
    const crashHint = rtpExit.signal === "SIGSEGV"
      ? " The RTP FFmpeg binary crashed; this is not a yt-dlp download error. This release uses the same FFmpeg distribution as Sharkord IPTV."
      : "";
    return `FFmpeg RTP output stopped (${status}).${crashHint}${rtpDetails ? ` ${rtpDetails}` : " Check the plugin logs for its diagnostics."}`;
  }

  if (transcodeExitCode !== 0) {
    return `FFmpeg could not decode or prepare the YouTube stream (exit code ${transcodeExitCode}).${transcodeDetails ? ` ${transcodeDetails}` : " Check the plugin logs for its diagnostics."}`;
  }

  if (ytDlpExitCode !== 0) {
    return `yt-dlp could not complete the YouTube stream (exit code ${ytDlpExitCode}).${ytDlpDetails ? ` ${ytDlpDetails}` : " Check the plugin logs for its diagnostics."}`;
  }

  return "The YouTube streaming pipeline stopped unexpectedly. Check the plugin logs for the process exit details.";
};

const runYoutubeStream = async (
  ctx: TContext,
  channelId: number,
  sourceUrl: string,
  ownerUserId: number,
  videoBitrate: string,
  state: TActiveStream,
): Promise<void> => {
  const binaries = await ensureRuntimeBinaries(ctx.dataPath, ctx.logger);
  if (!isCurrentStream(state)) return;

  const video = state.preResolvedVideo ?? await resolveYouTubeVideo(
    sourceUrl,
    (child) => {
      state.resolver = child ?? undefined;
    },
    binaries.ytDlpPath,
    ctx.logger,
  );
  if (!isCurrentStream(state)) return;

  state.title = video.title;
  state.thumbnailUrl = video.thumbnailUrl;
  state.durationSeconds = video.durationSeconds;
  state.positionSeconds = 0;
  setPlayerState(ctx, channelId, {
    status: "preparing",
    title: video.title,
    thumbnailUrl: video.thumbnailUrl ?? null,
    durationSeconds: video.durationSeconds,
    positionSeconds: 0,
    error: null,
    ownerUserId,
  });

  const router = ctx.voice.getRouter(channelId);
  state.router = router;
  state.routerCloseHandler = () => {
    ctx.logger.log("Voice router closed; stopping YouTube stream", channelId);
    stopYoutubeStream(channelId);
  };
  router.once("@close", state.routerCloseHandler);

  const { ip, announcedAddress } = ctx.voice.getListenInfo();
  const videoTransport = await router.createPlainTransport({
    listenInfo: {
      ip,
      protocol: "udp",
      announcedAddress,
      recvBufferSize: 4 * 1024 * 1024,
    },
    rtcpMux: false,
    comedia: true,
    enableSrtp: false,
  });
  if (!isCurrentStream(state)) {
    closeSafely(() => videoTransport.close());
    return;
  }
  state.videoTransport = videoTransport;

  const audioTransport = await router.createPlainTransport({
    listenInfo: { ip, protocol: "udp", announcedAddress },
    rtcpMux: false,
    comedia: true,
    enableSrtp: false,
  });
  if (!isCurrentStream(state)) {
    closeSafely(() => audioTransport.close());
    return;
  }
  state.audioTransport = audioTransport;

  const videoRtcpPort = videoTransport.rtcpTuple?.localPort;
  const audioRtcpPort = audioTransport.rtcpTuple?.localPort;
  if (!videoRtcpPort || !audioRtcpPort) {
    throw new Error("Sharkord did not provide the RTP/RTCP ports needed for video.");
  }

  const videoSsrc = makeSsrc();
  const audioSsrc = makeSsrc();

  const videoProducer = await videoTransport.produce({
    kind: "video",
    rtpParameters: {
      codecs: [
        {
          mimeType: "video/H264",
          payloadType: VIDEO_PAYLOAD_TYPE,
          clockRate: 90_000,
          parameters: {
            "packetization-mode": 1,
            "profile-level-id": "42e028",
            "level-asymmetry-allowed": 1,
            "x-google-start-bitrate": 1000,
          },
          rtcpFeedback: [],
        },
      ],
      encodings: [{ ssrc: videoSsrc }],
    },
  });
  if (!isCurrentStream(state)) {
    closeSafely(() => videoProducer.close());
    return;
  }
  state.videoProducer = videoProducer;
  videoProducer.observer.once("close", () => {
    // Closing a producer is part of normal stream cleanup. stopYoutubeStream()
    // removes the active state before closing producers, so this guard prevents
    // the observer from re-entering the default stop path and clearing the queue.
    // Only an unexpected close of the still-active producer should stop the session.
    if (activeStreams.get(channelId) === state && !state.stopping) {
      ctx.logger.error("[SharkTube] Video producer closed unexpectedly.");
      stopYoutubeStream(channelId, false);
    }
  });

  const audioProducer = await audioTransport.produce({
    kind: "audio",
    rtpParameters: {
      codecs: [
        {
          mimeType: "audio/opus",
          payloadType: AUDIO_PAYLOAD_TYPE,
          clockRate: 48_000,
          channels: 2,
          parameters: {},
          rtcpFeedback: [],
        },
      ],
      encodings: [{ ssrc: audioSsrc }],
    },
  });
  if (!isCurrentStream(state)) {
    closeSafely(() => audioProducer.close());
    return;
  }
  state.audioProducer = audioProducer;
  audioProducer.observer.once("close", () => {
    // See the video producer handler above. Ignore close events caused by our
    // own cleanup; they must never clear items that remain in the queue.
    if (activeStreams.get(channelId) === state && !state.stopping) {
      ctx.logger.error("[SharkTube] Audio producer closed unexpectedly.");
      stopYoutubeStream(channelId, false);
    }
  });

  state.streamHandle = ctx.voice.createStream({
    key: "sharktube",
    channelId,
    title: video.title,
    bannerUrl: video.thumbnailUrl,
    ownerUserId,
    producers: { video: videoProducer, audio: audioProducer },
  });

  if (!isCurrentStream(state)) return;

  // Match Music Bot's working topology: yt-dlp stdout is attached directly to
  // FFmpeg stdin. There is no JavaScript/Bun FileSink pump in this first pipe.
  let ytDlpStream: TBunProcess;
  try {
    ytDlpStream = Bun.spawn({
      cmd: [
        binaries.ytDlpPath,
        ...makeYtDlpBaseArgs(),
        "--format",
        YT_DLP_VIDEO_FORMAT,
        "--output",
        "-",
        sourceUrl,
      ],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    throw new Error(
      `Could not start yt-dlp's YouTube media stream. (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  state.ytDlpStream = ytDlpStream;
  ctx.logger.log("[SharkTube] Starting yt-dlp stdout stream with format:", YT_DLP_VIDEO_FORMAT);

  if (!ytDlpStream.stdout) {
    stopChildProcess(ytDlpStream);
    throw new Error("yt-dlp did not create its media stdout stream.");
  }

  if (ytDlpStream.stderr) {
    void readLines(ytDlpStream.stderr, (line) => {
      appendDiagnostic(state.ytDlpDiagnostics, line);
      const safeLine = redactUrls(line);
      if (/^ERROR:/i.test(line)) {
        ctx.logger.error("[SharkTube] [yt-dlp]", safeLine);
      } else if (/^WARNING:/i.test(line)) {
        ctx.logger.log("[SharkTube] [yt-dlp]", safeLine);
      } else {
        // Download percentages and ETA are routine progress, not failures.
        ctx.logger.debug("[SharkTube] [yt-dlp]", safeLine);
      }
    }).catch((error: unknown) =>
      ctx.logger.error("[SharkTube] Could not read yt-dlp stderr:", error),
    );
  }

  let ffmpegTranscode: TBunProcess;
  try {
    ffmpegTranscode = Bun.spawn({
      cmd: [
        binaries.ffmpegPath,
        ...makeTranscodeArgs({ videoBitrate }),
      ],
      // Bun streams yt-dlp's bytes directly into FFmpeg, as Music Bot does.
      stdin: ytDlpStream.stdout,
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    stopChildProcess(ytDlpStream);
    throw new Error(
      `Could not start FFmpeg's YouTube transcode process. (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  state.ffmpegTranscode = ffmpegTranscode;

  if (!ffmpegTranscode.stdout) {
    stopChildProcess(ytDlpStream);
    stopChildProcess(ffmpegTranscode);
    throw new Error("FFmpeg did not create its MPEG-TS output stream.");
  }

  let ffmpegRtp: ChildProcess;
  try {
    ffmpegRtp = spawn(
      binaries.ffmpegPath,
      [
        ...makeRtpArgs({
          host: ip,
          videoPort: videoTransport.tuple.localPort,
          videoRtcpPort,
          audioPort: audioTransport.tuple.localPort,
          audioRtcpPort,
          videoSsrc,
          audioSsrc,
          videoBitrate,
        }),
      ],
      { stdio: ["pipe", "ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    stopChildProcess(ytDlpStream);
    stopChildProcess(ffmpegTranscode);
    throw new Error(
      `Could not start FFmpeg's RTP output process. (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  state.ffmpegRtp = ffmpegRtp;

  const rtpStdin = ffmpegRtp.stdin;
  const rtpProgress = ffmpegRtp.stdio[3] as Readable | null;
  const rtpStderr = ffmpegRtp.stderr;
  if (!rtpStdin || !rtpProgress || !rtpStderr) {
    stopChildProcess(ytDlpStream);
    stopChildProcess(ffmpegTranscode);
    stopNodeProcess(ffmpegRtp);
    throw new Error("FFmpeg RTP process did not create all required stdio pipes.");
  }

  ffmpegRtp.on("error", (error) => {
    appendDiagnostic(state.rtpDiagnostics, error.message);
    ctx.logger.error("[SharkTube] Could not run FFmpeg RTP process:", error);
  });

  // Use IPTV's bounded queue with a Node Writable. It can buffer up to 16 MiB
  // while RTP catches up, and handles EPIPE/close events if the sink exits.
  // This avoids the old Bun FileSink pump and its unhandled flush rejection.
  void pumpInto(ffmpegTranscode.stdout, rtpStdin).catch((error: unknown) => {
    if (!isCurrentStream(state)) return;
    const message = error instanceof Error ? error.message : String(error);
    ctx.logger.error("[SharkTube] Could not forward MPEG-TS to RTP FFmpeg:", message);
    stopChildProcess(ytDlpStream);
    stopChildProcess(ffmpegTranscode);
    stopNodeProcess(ffmpegRtp);
  });

  if (ffmpegTranscode.stderr) {
    void readLines(ffmpegTranscode.stderr, (line) => {
      appendDiagnostic(state.transcodeDiagnostics, line);
      if (isErrorLine(line)) {
        ctx.logger.error("[SharkTube] [FFmpeg transcode]", redactUrls(line));
      } else {
        ctx.logger.debug("[SharkTube] [FFmpeg transcode]", redactUrls(line));
      }
    }).catch((error: unknown) =>
      ctx.logger.error("[SharkTube] Could not read FFmpeg transcode stderr:", error),
    );
  }

  void readNodeLines(rtpStderr, (line) => {
    appendDiagnostic(state.rtpDiagnostics, line);
    if (isErrorLine(line)) {
      ctx.logger.error("[SharkTube] [FFmpeg RTP]", redactUrls(line));
    } else {
      ctx.logger.debug("[SharkTube] [FFmpeg RTP]", redactUrls(line));
    }
  }).catch((error: unknown) =>
    ctx.logger.error("[SharkTube] Could not read FFmpeg RTP stderr:", error),
  );

  const rtpExitPromise = new Promise<TRtpExit>((resolve) => {
    ffmpegRtp.once("close", (code, signal) => {
      resolve({ code, signal });
    });
  });

  const progressBlock: Record<string, string> = {};
  const parseProgressSeconds = (values: Record<string, string>): number | null => {
    // FFmpeg reports out_time_us in microseconds. out_time_ms is retained as
    // a legacy key name but also carries microseconds in current FFmpeg builds.
    const microseconds = values.out_time_us ?? values.out_time_ms;
    if (microseconds && /^\d+$/.test(microseconds)) {
      const seconds = Number(microseconds) / 1_000_000;
      if (Number.isFinite(seconds)) return Math.max(0, seconds);
    }

    const timestamp = values.out_time;
    const match = timestamp?.match(/^(\d+):(\d{2}):(\d{2})(?:\.(\d+))?$/);
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const fraction = match[4] ? Number(`0.${match[4]}`) : 0;
    const total = hours * 3600 + minutes * 60 + seconds + fraction;
    return Number.isFinite(total) ? Math.max(0, total) : null;
  };

  void readNodeLines(rtpProgress, (line) => {
    const separator = line.indexOf("=");
    if (separator <= 0) return;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    progressBlock[key] = value;

    if (key === "frame" && Number(value) > 0 && !state.streamReady && isCurrentStream(state)) {
      state.streamReady = true;
      if (state.startupTimer) {
        clearTimeout(state.startupTimer);
        state.startupTimer = undefined;
      }
      setPlayerState(ctx, channelId, {
        status: state.paused ? "paused" : "playing",
        title: video.title,
        thumbnailUrl: video.thumbnailUrl ?? null,
        durationSeconds: video.durationSeconds,
        positionSeconds: state.positionSeconds,
        error: null,
        ownerUserId,
      });
      ctx.logger.log("[SharkTube] YouTube stream is sending video frames:", video.title);
    }

    if (key === "progress") {
      if (isCurrentStream(state)) {
        const reportedSeconds = parseProgressSeconds(progressBlock);
        if (reportedSeconds !== null) {
          state.positionSeconds = state.durationSeconds == null
            ? reportedSeconds
            : Math.min(reportedSeconds, state.durationSeconds);
          if (state.streamReady) {
            setPlayerState(ctx, channelId, {
              status: state.paused ? "paused" : "playing",
              title: video.title,
              thumbnailUrl: video.thumbnailUrl ?? null,
              durationSeconds: video.durationSeconds,
              positionSeconds: state.positionSeconds,
              error: null,
              ownerUserId,
            });
          }
        }
      }
      for (const progressKey of Object.keys(progressBlock)) delete progressBlock[progressKey];
    }
  }).catch((error: unknown) =>
    ctx.logger.error("[SharkTube] Could not read FFmpeg RTP progress:", error),
  );

  state.startupTimer = setTimeout(() => {
    if (!isCurrentStream(state) || state.streamReady) return;

    const message =
      "FFmpeg did not send its first video frame within 120 seconds. Check the separate yt-dlp, transcode, and RTP FFmpeg diagnostics in the plugin logs.";
    ctx.logger.error("[SharkTube]", message);
    const next = takeNextQueuedVideo(channelId);
    stopYoutubeStream(channelId, false);
    if (next) {
      ctx.logger.log("[SharkTube] Startup timed out; trying the next queued item:", next.title);
      void startYoutubeStream(ctx, channelId, next.url, next.ownerUserId, state.videoBitrate, next.video);
      return;
    }
    setPlayerState(ctx, channelId, {
      status: "error",
      title: state.title ?? null,
      thumbnailUrl: state.thumbnailUrl ?? null,
      error: message,
      ownerUserId,
    });
  }, FFMPEG_START_TIMEOUT_MS);

  // Wait for all three processes so a normal end-of-file is not confused with
  // a partial YouTube download or a downstream FFmpeg failure.
  void Promise.all([
    ytDlpStream.exited,
    ffmpegTranscode.exited,
    rtpExitPromise,
  ]).then(([ytDlpExitCode, transcodeExitCode, rtpExit]) => {
    if (activeStreams.get(channelId) !== state) return;

    ctx.logger.log(
      "[SharkTube] Pipeline process exits:",
      { ytDlp: ytDlpExitCode, transcode: transcodeExitCode, rtp: rtpExit },
    );

    if (ytDlpExitCode === 0 && transcodeExitCode === 0 && rtpExit.code === 0) {
      ctx.logger.log("[SharkTube] YouTube video finished:", video.title);
      const next = takeNextQueuedVideo(channelId);
      stopYoutubeStream(channelId, false);
      if (next) {
        ctx.logger.log("[SharkTube] Starting next queued video:", next.title);
        void startYoutubeStream(ctx, channelId, next.url, next.ownerUserId, state.videoBitrate, next.video);
      }
      return;
    }

    const errorMessage = makePipelineFailureMessage(
      ytDlpExitCode,
      transcodeExitCode,
      rtpExit,
      state,
    );
    ctx.logger.error("[SharkTube]", errorMessage);
    const next = takeNextQueuedVideo(channelId);
    stopYoutubeStream(channelId, false);
    if (next) {
      ctx.logger.log("[SharkTube] Skipping the failed video and starting the next queued item:", next.title);
      void startYoutubeStream(ctx, channelId, next.url, next.ownerUserId, state.videoBitrate, next.video);
      return;
    }
    setPlayerState(ctx, channelId, {
      status: "error",
      title: video.title,
      thumbnailUrl: video.thumbnailUrl ?? null,
      error: errorMessage.slice(0, 700),
      ownerUserId,
    });
  });

  ctx.logger.log("[SharkTube] YouTube stream started:", video.title, "in voice channel", channelId);
};

const findQueuedVideo = (channelId: number, id: string): TQueuedVideo | undefined =>
  queuedVideos.get(channelId)?.find((item) => item.id === id);

const takeNextQueuedVideo = (channelId: number): TQueuedVideo | undefined => {
  const queue = queuedVideos.get(channelId);
  if (!queue?.length) {
    queuedVideos.delete(channelId);
    return undefined;
  }

  let item: TQueuedVideo | undefined;
  while (queue.length) {
    const candidate = queue.shift();
    if (!candidate || candidate.status === "error") continue;
    item = candidate;
    break;
  }

  if (!queue.length) queuedVideos.delete(channelId);
  if (item?.resolver) stopChildProcess(item.resolver);
  return item;
};

export const enqueueYoutubeVideo = (
  ctx: TContext,
  channelId: number,
  sourceUrl: string,
  ownerUserId: number,
): string => {
  const url = validateYouTubePageUrl(sourceUrl);
  if (!activeStreams.has(channelId)) {
    throw new Error("Start a YouTube video before adding another video to the queue.");
  }
  const queue = queuedVideos.get(channelId) ?? [];
  if (queue.length >= MAX_QUEUE_LENGTH) {
    throw new Error(`The queue is full. SharkTube supports up to ${MAX_QUEUE_LENGTH} upcoming videos.`);
  }

  const item: TQueuedVideo = {
    id: crypto.randomUUID(),
    url,
    ownerUserId,
    title: "Loading video details…",
    thumbnailUrl: null,
    status: "loading",
  };
  queue.push(item);
  queuedVideos.set(channelId, queue);
  publishPlayerState(ctx, channelId);

  // Resolve titles in the background so enqueueing stays responsive.
  void (async () => {
    const binaries = await ensureRuntimeBinaries(ctx.dataPath, ctx.logger);
    if (findQueuedVideo(channelId, item.id) !== item) return;
    const video = await resolveYouTubeVideo(
      item.url,
      (child) => { item.resolver = child ?? undefined; },
      binaries.ytDlpPath,
      ctx.logger,
    );
    if (findQueuedVideo(channelId, item.id) !== item) return;
    item.video = video;
    item.title = video.title;
    item.thumbnailUrl = video.thumbnailUrl ?? null;
    item.status = "ready";
    item.resolver = undefined;
    publishPlayerState(ctx, channelId);
  })().catch((error: unknown) => {
    if (findQueuedVideo(channelId, item.id) !== item) return;
    item.status = "error";
    item.title = "Could not load video details";
    item.resolver = undefined;
    const message = error instanceof Error ? error.message : String(error);
    ctx.logger.error(`[SharkTube] Could not prepare queued video: ${message}`);
    publishPlayerState(ctx, channelId);
  });

  return "Added video to the queue.";
};

/**
 * Stop only the current video and advance to the next queued item. If the queue
 * is empty, the current stream is simply removed. Unlike stopYoutubeStream(),
 * this deliberately never clears the rest of the queue.
 */
export const stopCurrentYoutubeVideo = (
  ctx: TContext,
  channelId: number,
  videoBitrate: string,
): string => {
  if (!activeStreams.has(channelId)) {
    throw new Error("There is no current video to stop.");
  }

  const next = takeNextQueuedVideo(channelId);
  stopYoutubeStream(channelId, false);

  if (!next) {
    return "Stopped the current video. The queue is empty.";
  }

  ctx.logger.log("[SharkTube] Stopped the current video; starting the next queued item:", next.title);
  startYoutubeStream(
    ctx,
    channelId,
    next.url,
    next.ownerUserId,
    videoBitrate,
    next.status === "ready" ? next.video : undefined,
  );
  return `Stopped the current video. Playing next: ${next.title}.`;
};

export const skipYoutubeVideo = (
  ctx: TContext,
  channelId: number,
  videoBitrate: string,
): string => {
  if (!activeStreams.has(channelId)) {
    throw new Error("There is no current video to skip.");
  }
  const next = takeNextQueuedVideo(channelId);
  if (!next) {
    publishPlayerState(ctx, channelId);
    throw new Error("There are no playable videos left in the queue. The current video is still playing.");
  }

  stopYoutubeStream(channelId, false);
  const message = startYoutubeStream(
    ctx,
    channelId,
    next.url,
    next.ownerUserId,
    videoBitrate,
    next.status === "ready" ? next.video : undefined,
  );
  return `Skipped to: ${next.title}. ${message}`;
};

/**
 * Start a stream without waiting inside a Sharkord action. Dependency downloads
 * and YouTube extraction continue in the background, and state is pushed to
 * the top-bar player.
 */
export const startYoutubeStream = (
  ctx: TContext,
  channelId: number,
  sourceUrl: string,
  ownerUserId: number,
  videoBitrate: string,
  preResolvedVideo?: TResolvedVideo,
): string => {
  if (activeStreams.has(channelId)) {
    throw new Error(
      "A YouTube video is already playing or starting in this voice channel. Use Stop in SharkTube first.",
    );
  }

  const state: TActiveStream = {
    ctx,
    channelId,
    ownerUserId,
    ytDlpDiagnostics: [],
    transcodeDiagnostics: [],
    rtpDiagnostics: [],
    streamReady: false,
    stopping: false,
    paused: false,
    videoBitrate,
    durationSeconds: preResolvedVideo?.durationSeconds ?? null,
    positionSeconds: 0,
    preResolvedVideo,
  };
  activeStreams.set(channelId, state);
  setPlayerState(ctx, channelId, {
    status: "preparing",
    title: null,
    thumbnailUrl: null,
    durationSeconds: preResolvedVideo?.durationSeconds ?? null,
    positionSeconds: 0,
    error: null,
    ownerUserId,
  });

  void runYoutubeStream(ctx, channelId, sourceUrl, ownerUserId, videoBitrate, state)
    .catch((error: unknown) => {
      if (activeStreams.get(channelId) !== state) return;
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger.error("[SharkTube] Could not start YouTube stream:", message);
      const next = takeNextQueuedVideo(channelId);
      stopYoutubeStream(channelId, false);
      if (next) {
        ctx.logger.log("[SharkTube] Skipping the unavailable video and trying the next queued item:", next.title);
        void startYoutubeStream(ctx, channelId, next.url, next.ownerUserId, videoBitrate, next.video);
        return;
      }
      setPlayerState(ctx, channelId, {
        status: "error",
        title: state.title ?? null,
        thumbnailUrl: state.thumbnailUrl ?? null,
        error: message.slice(0, 700),
        ownerUserId,
      });
    });

  return "Preparing YouTube video. Open the SharkTube button in the top bar to see progress.";
};
