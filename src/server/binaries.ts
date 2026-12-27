import { chmod, copyFile, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

type TLogger = {
  log: (...messages: unknown[]) => void;
  error: (...messages: unknown[]) => void;
};

type TRuntimeBinaries = {
  ytDlpPath: string;
  ffmpegPath: string;
};

type TCommandResult = {
  exitCode: number;
  output: string;
};

const YTDLP_URL =
  "https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/yt-dlp_linux";
// Match the FFmpeg distribution used by Sharkord's IPTV plugin. Its release
// asset is built from BtbN FFmpeg-Builds and is kept separate from older builds'
// cached eugeneware FFmpeg 6.1.1 binary.
const FFMPEG_URL =
  "https://github.com/diogomartino/plugin-binaries/releases/latest/download/ffmpeg-linux-x64.tar.gz";

const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const BINARY_CHECK_TIMEOUT_MS = 15_000;
const MIN_BINARY_SIZE = 1024 * 1024;

let setupPromise: Promise<TRuntimeBinaries> | undefined;

const runCommand = async (cmd: string[]): Promise<TCommandResult> => {
  const child = Bun.spawn({
    cmd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const commandResult = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([stdout, stderr, exitCode]) => ({
    exitCode,
    output: `${stdout}\n${stderr}`.trim(),
  }));

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      commandResult,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // The verification process may already have exited.
          }
          reject(new Error(`Binary verification timed out after ${BINARY_CHECK_TIMEOUT_MS / 1000} seconds.`));
        }, BINARY_CHECK_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
};

const isUsableYtDlp = async (path: string): Promise<boolean> => {
  try {
    const result = await runCommand([path, "--version"]);
    return result.exitCode === 0 && result.output.length > 0;
  } catch {
    return false;
  }
};

const isUsableFfmpeg = async (path: string): Promise<boolean> => {
  try {
    const result = await runCommand([path, "-hide_banner", "-encoders"]);
    return (
      result.exitCode === 0 &&
      result.output.includes("libx264") &&
      result.output.includes("libopus")
    );
  } catch {
    return false;
  }
};

const errorDetails = (error: unknown, depth = 0): string => {
  if (depth > 3) return "additional nested error omitted";
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    const causeText = cause === undefined ? "" : ` (cause: ${errorDetails(cause, depth + 1)})`;
    return `${error.name}: ${error.message}${causeText}`;
  }
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
};

const downloadToFile = async (
  url: string,
  destination: string,
  description: string,
  logger: TLogger,
): Promise<void> => {
  const temporaryPath = `${destination}.download-${Date.now()}`;
  const startedAt = Date.now();
  let response: Response;

  logger.log(`[SharkTube] Starting ${description} download from GitHub.`);
  try {
    response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      headers: { "User-Agent": "SharkTube-plugin" },
    });
  } catch (error) {
    throw new Error(
      `Could not connect to download ${description} from ${url}: ${errorDetails(error)}`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `Could not download ${description}: GitHub returned HTTP ${response.status} ${response.statusText}. URL: ${url}`,
    );
  }
  if (!response.body) {
    throw new Error(`GitHub returned an empty response body for ${description}.`);
  }

  const declaredSize = Number(response.headers.get("content-length") ?? 0);
  logger.log(
    `[SharkTube] GitHub response for ${description}: HTTP ${response.status}; ` +
      `content-length=${declaredSize > 0 ? `${declaredSize} bytes` : "unknown"}; ` +
      `content-type=${response.headers.get("content-type") ?? "unknown"}.`,
  );

  const reader = response.body.getReader();
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let downloadedBytes = 0;
  let lastLoggedPercent = -10;
  let lastLoggedBytes = 0;
  let responseBodyComplete = false;

  try {
    file = await open(temporaryPath, "w");

    // Match Music Bot's downloader: consume the Response body explicitly and
    // write each chunk. This avoids relying on Bun.write(Response) behavior in
    // the plugin's embedded Bun runtime and provides visible download progress.
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      await file.writeFile(value);
      downloadedBytes += value.byteLength;

      if (declaredSize > 0) {
        const percent = Math.floor((downloadedBytes / declaredSize) * 100);
        if (percent >= lastLoggedPercent + 10 || percent >= 100) {
          logger.log(
            `[SharkTube] Downloading ${description}: ${Math.min(percent, 100)}% ` +
              `(${downloadedBytes}/${declaredSize} bytes).`,
          );
          lastLoggedPercent = percent;
        }
      } else if (downloadedBytes - lastLoggedBytes >= 5 * 1024 * 1024) {
        logger.log(
          `[SharkTube] Downloading ${description}: ${downloadedBytes} bytes received.`,
        );
        lastLoggedBytes = downloadedBytes;
      }
    }
    responseBodyComplete = true;
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw new Error(
      `The ${description} download stream failed after ${downloadedBytes} bytes: ${errorDetails(error)}`,
    );
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The response reader may already have released its lock.
    }
    if (file) await file.close();
    if (!responseBodyComplete) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  try {
    if (declaredSize > 0 && downloadedBytes !== declaredSize) {
      throw new Error(
        `Incomplete ${description} download: received ${downloadedBytes} of ${declaredSize} bytes.`,
      );
    }
    if (downloadedBytes < MIN_BINARY_SIZE) {
      throw new Error(
        `The ${description} download was unexpectedly small (${downloadedBytes} bytes). GitHub may have returned an error page.`,
      );
    }

    await chmod(temporaryPath, 0o755);
    await rename(temporaryPath, destination);
    logger.log(
      `[SharkTube] Finished downloading ${description}: ${downloadedBytes} bytes ` +
        `in ${Math.round((Date.now() - startedAt) / 1000)}s.`,
    );
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
};

const installYtDlp = async (binDir: string, logger: TLogger): Promise<string> => {
  const path = join(binDir, "yt-dlp");
  if (await isUsableYtDlp(path)) {
    logger.log("[SharkTube] Using cached yt-dlp:", path);
    return path;
  }

  logger.log("[SharkTube] Downloading yt-dlp nightly build...");
  await downloadToFile(YTDLP_URL, path, "yt-dlp nightly binary", logger);

  if (!(await isUsableYtDlp(path))) {
    await rm(path, { force: true });
    throw new Error(
      "The downloaded yt-dlp binary could not be started. Check the server architecture and executable permissions.",
    );
  }

  const version = await runCommand([path, "--version"]);
  logger.log("[SharkTube] yt-dlp ready:", version.output.split(/\r?\n/)[0]);
  return path;
};

const findFileRecursive = async (
  rootDir: string,
  fileName: string,
): Promise<string | null> => {
  const entries = await readdir(rootDir, { withFileTypes: true });

  for (const entry of entries) {
    const entryPath = join(rootDir, entry.name);
    if (entry.isFile() && entry.name === fileName) return entryPath;
    if (entry.isDirectory()) {
      const nested = await findFileRecursive(entryPath, fileName);
      if (nested) return nested;
    }
  }
  return null;
};

const installFfmpeg = async (binDir: string, logger: TLogger): Promise<string> => {
  // Use a new filename so an older cached eugeneware ffmpeg binary cannot be
  // mistaken for the IPTV-compatible build after updating the plugin.
  const path = join(binDir, "ffmpeg-iptv");
  if (await isUsableFfmpeg(path)) {
    const version = await runCommand([path, "-version"]);
    logger.log("[SharkTube] Using cached IPTV-compatible FFmpeg:", version.output.split(/\r?\n/)[0]);
    return path;
  }

  const archivePath = join(binDir, "ffmpeg-iptv-linux-x64.tar.gz");
  const extractPath = join(binDir, "ffmpeg-iptv-extract");
  const temporaryBinaryPath = `${path}.install-${Date.now()}`;
  await rm(extractPath, { recursive: true, force: true });

  logger.log(
    "[SharkTube] Downloading the same FFmpeg distribution used by Sharkord IPTV...",
  );
  try {
    await downloadToFile(FFMPEG_URL, archivePath, "IPTV-compatible FFmpeg archive", logger);
    const archiveBytes = await Bun.file(archivePath).bytes();
    const archive = new Bun.Archive(archiveBytes);
    const entryCount = await archive.extract(extractPath);
    logger.log(`[SharkTube] Extracted ${entryCount} FFmpeg archive entries.`);

    const extractedBinaryPath =
      (await findFileRecursive(extractPath, "ffmpeg-linux-x64")) ??
      (await findFileRecursive(extractPath, "ffmpeg"));
    if (!extractedBinaryPath) {
      throw new Error(`Could not find the FFmpeg executable inside ${archivePath}.`);
    }

    await copyFile(extractedBinaryPath, temporaryBinaryPath);
    await chmod(temporaryBinaryPath, 0o755);
    if (!(await isUsableFfmpeg(temporaryBinaryPath))) {
      throw new Error(
        "The IPTV-compatible FFmpeg binary could not run or lacks the required libx264/libopus encoders.",
      );
    }

    await rename(temporaryBinaryPath, path);
    const version = await runCommand([path, "-version"]);
    logger.log("[SharkTube] IPTV-compatible FFmpeg ready:", version.output.split(/\r?\n/)[0]);
    return path;
  } catch (error) {
    await rm(temporaryBinaryPath, { force: true }).catch(() => undefined);
    await rm(path, { force: true }).catch(() => undefined);
    throw new Error(
      `Could not install IPTV-compatible FFmpeg: ${errorDetails(error)}`,
    );
  } finally {
    await rm(archivePath, { force: true }).catch(() => undefined);
    await rm(extractPath, { recursive: true, force: true }).catch(() => undefined);
  }
};

const installRuntimeBinaries = async (
  dataPath: string,
  logger: TLogger,
): Promise<TRuntimeBinaries> => {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error(
      `Automatic dependency downloads currently support Linux x86_64 servers. This server reports ${process.platform}/${process.arch}.`,
    );
  }

  const binDir = join(dataPath, "bin");
  await mkdir(binDir, { recursive: true });

  logger.log("[SharkTube] Checking local dependencies in", binDir);
  logger.log(
    `[SharkTube] Runtime platform: ${process.platform}/${process.arch}; data directory: ${dataPath}.`,
  );

  // Music Bot initializes its two required binaries concurrently. Wait for
  // both tasks to settle before clearing the shared setup promise; otherwise a
  // retry could start a duplicate FFmpeg download while the first one is alive.
  const [ytDlpResult, ffmpegResult] = await Promise.allSettled([
    installYtDlp(binDir, logger),
    installFfmpeg(binDir, logger),
  ]);

  const failures: string[] = [];
  if (ytDlpResult.status === "rejected") {
    failures.push(`yt-dlp: ${errorDetails(ytDlpResult.reason)}`);
  }
  if (ffmpegResult.status === "rejected") {
    failures.push(`FFmpeg: ${errorDetails(ffmpegResult.reason)}`);
  }
  if (failures.length > 0) {
    throw new Error(`Could not prepare runtime dependencies. ${failures.join(" | ")}`);
  }
  if (ytDlpResult.status !== "fulfilled" || ffmpegResult.status !== "fulfilled") {
    throw new Error("Runtime dependency preparation did not return both binaries.");
  }

  return {
    ytDlpPath: ytDlpResult.value,
    ffmpegPath: ffmpegResult.value,
  };
};

/**
 * Downloads the plugin's own yt-dlp and FFmpeg binaries on first use.
 * They live under ctx.dataPath, which Sharkord preserves across plugin updates.
 */
export const ensureRuntimeBinaries = (
  dataPath: string,
  logger: TLogger,
): Promise<TRuntimeBinaries> => {
  if (!setupPromise) {
    setupPromise = installRuntimeBinaries(dataPath, logger).catch((error: unknown) => {
      setupPromise = undefined;
      logger.error(
        `[SharkTube] Runtime dependency setup failed: ${errorDetails(error)}`,
      );
      throw error;
    });
  }

  return setupPromise;
};

export type { TRuntimeBinaries };
