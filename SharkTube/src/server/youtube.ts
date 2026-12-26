type TYtDlpProcess = ReturnType<typeof Bun.spawn>;

type TYtDlpInfo = {
  title?: unknown;
  thumbnail?: unknown;
  duration?: unknown;
};

type TResolvedVideo = {
  title: string;
  thumbnailUrl?: string;
  durationSeconds: number | null;
};

const YT_DLP_METADATA_TIMEOUT_MS = 120_000;

// Keep these options aligned with Sharkord Music Bot's working invocation.
// In particular, use the runtime name "bun", not an absolute bun:<path> value.
export const makeYtDlpBaseArgs = (): string[] => [
  "--js-runtimes",
  "bun",
  "--no-warnings",
  "--no-playlist",
  "--socket-timeout",
  "15",
];

const ALLOWED_YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

export const validateYouTubePageUrl = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("You must provide a YouTube video URL.");
  }

  const text = value.trim();
  if (text.length > 2048) throw new Error("The YouTube URL is too long.");

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("That is not a valid URL. Paste a full YouTube link.");
  }

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    !ALLOWED_YOUTUBE_HOSTS.has(url.hostname.toLowerCase())
  ) {
    throw new Error("Only normal HTTPS links from YouTube are supported.");
  }

  return url.toString();
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const stopChildProcess = (child: TYtDlpProcess | null | undefined): void => {
  if (!child) return;

  try {
    child.kill("SIGTERM");
  } catch {
    // It may already have exited.
  }

  // Do not leave a stuck downloader behind after Stop or plugin unload.
  setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // It may already have exited.
    }
  }, 1_500);
};

const parseVideoInfo = (stdout: string, originalUrl: string): TResolvedVideo => {
  const jsonLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("{"));

  if (!jsonLine) {
    throw new Error("yt-dlp returned no video information. Check the plugin logs.");
  }

  let info: TYtDlpInfo;
  try {
    info = JSON.parse(jsonLine) as TYtDlpInfo;
  } catch {
    throw new Error("yt-dlp returned unreadable video information.");
  }

  const title =
    typeof info.title === "string" && info.title.trim()
      ? info.title.trim().replace(/[\r\n]/g, " ").slice(0, 160)
      : originalUrl;
  const thumbnailUrl =
    typeof info.thumbnail === "string" && /^https?:\/\//i.test(info.thumbnail)
      ? info.thumbnail
      : undefined;
  const rawDuration = typeof info.duration === "number"
    ? info.duration
    : typeof info.duration === "string" && info.duration.trim()
      ? Number(info.duration)
      : Number.NaN;
  const durationSeconds = Number.isFinite(rawDuration) && rawDuration >= 0
    ? Math.round(rawDuration)
    : null;

  return { title, thumbnailUrl, durationSeconds };
};

const readStderrLines = async (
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

export const resolveYouTubeVideo = async (
  sourceUrl: string,
  onProcess: (process: TYtDlpProcess | null) => void,
  ytDlpPath: string,
  logger: {
    log: (...messages: unknown[]) => void;
    debug: (...messages: unknown[]) => void;
    error: (...messages: unknown[]) => void;
  },
): Promise<TResolvedVideo> => {
  sourceUrl = validateYouTubePageUrl(sourceUrl);

  let childProcess: TYtDlpProcess;
  try {
    childProcess = Bun.spawn({
      cmd: [
        ytDlpPath,
        ...makeYtDlpBaseArgs(),
        "--dump-single-json",
        "--skip-download",
        sourceUrl,
      ],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    throw new Error(
      `Could not start the plugin-managed yt-dlp binary at ${ytDlpPath}. (${errorMessage(error)})`,
    );
  }

  onProcess(childProcess);
  logger.log(
    `[SharkTube] Fetching YouTube metadata via yt-dlp (up to ${YT_DLP_METADATA_TIMEOUT_MS / 1000}s).`,
  );

  const stderrTail: string[] = [];
  const stderrTask = childProcess.stderr
    ? readStderrLines(childProcess.stderr, (line) => {
        stderrTail.push(line);
        if (stderrTail.length > 20) stderrTail.shift();
        logger.debug(`[SharkTube] [yt-dlp metadata] ${line}`);
      })
    : Promise.resolve();

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const commandResult = Promise.all([
      new Response(childProcess.stdout).text(),
      stderrTask,
      childProcess.exited,
    ]).then(([stdout, , exitCode]) => ({ stdout, exitCode }));

    const timeoutResult = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        stopChildProcess(childProcess);
        const details = stderrTail.slice(-5).join(" | ").slice(0, 500);
        reject(
          new Error(
            details
              ? `yt-dlp metadata timed out after 120 seconds. Last output: ${details}`
              : "yt-dlp metadata timed out after 120 seconds. Check whether the VPS can reach YouTube.",
          ),
        );
      }, YT_DLP_METADATA_TIMEOUT_MS);
    });

    const { stdout, exitCode } = await Promise.race([
      commandResult,
      timeoutResult,
    ]);

    if (exitCode !== 0) {
      const details = stderrTail.slice(-8).join(" | ").slice(0, 600);
      logger.error("[SharkTube] yt-dlp metadata failed:", details || `exit code ${exitCode}`);
      throw new Error(
        details
          ? `yt-dlp could not read this video: ${details}`
          : `yt-dlp exited with code ${exitCode}. Check the plugin logs.`,
      );
    }

    const video = parseVideoInfo(stdout, sourceUrl);
    logger.log("[SharkTube] YouTube metadata ready:", video.title);
    return video;
  } finally {
    if (timeout) clearTimeout(timeout);
    onProcess(null);
  }
};

export type { TResolvedVideo };
