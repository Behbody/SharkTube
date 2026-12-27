import {
  Permission,
  PluginSlot,
  type PluginContext,
  type UnloadPluginContext,
} from "@sharkord/plugin-sdk";
import type { TPlugin } from "../types";
import {
  getYoutubePlayerState,
  getYoutubeStreamOwner,
  enqueueYoutubeVideo,
  skipYoutubeVideo,
  stopCurrentYoutubeVideo,
  toggleYoutubePause,
  startYoutubeStream,
  stopAllYoutubeStreams,
  stopYoutubeStream,
} from "./streaming";
import { ensureRuntimeBinaries } from "./binaries";
import { validateYouTubePageUrl } from "./youtube";

const PLAY_PERMISSION = "play";
const STOP_OTHERS_PERMISSION = "stop_others";

type TStartPayload = { url: string };

const requireVoiceChannel = (channelId: number | undefined): number => {
  if (channelId == null) {
    throw new Error("Join a voice channel before using SharkTube.");
  }
  return channelId;
};

const validateStartPayload = (payload: unknown): TStartPayload => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Paste a YouTube video URL first.");
  }

  const url = (payload as Record<string, unknown>).url;
  return { url: validateYouTubePageUrl(url) };
};

const onLoad = async (ctx: PluginContext<TPlugin>): Promise<void> => {
  ctx.logger.log("[SharkTube] Loading SharkTube.");

  // Match Music Bot: enable the top-right slot immediately during plugin startup.
  // Users must be allowed to join voice channels to see and use this player.
  ctx.ui.enable({
    [PluginSlot.TOPBAR_RIGHT]: Permission.JOIN_VOICE_CHANNELS,
  });

  ctx.permissions.register([
    {
      key: PLAY_PERMISSION,
      name: "Control SharkTube",
      description: "Allow users to play and control shared YouTube videos.",
      defaultAccess: "everyone",
    },
    {
      key: STOP_OTHERS_PERMISSION,
      name: "Control other users' SharkTube sessions",
      description: "Allow users to pause, skip, or stop another user’s session.",
      // Owner-only by default; server owners can grant this to other roles.
    },
  ]);

  const settings = await ctx.settings.register([
    {
      key: "videoBitrate",
      name: "Video bitrate",
      description: "Target video bitrate (300k–5000k). Lower values use less bandwidth.",
      type: "string",
      defaultValue: "1800k",
    },
  ] as const);

  const getVideoBitrate = (): string => {
    const bitrate = String(settings.get("videoBitrate") ?? "1800k").trim();
    if (!/^([3-9]\d{2}|[1-4]\d{3}|5000)k$/i.test(bitrate)) {
      throw new Error("Video bitrate must be between 300k and 5000k, for example 1800k.");
    }
    return bitrate;
  };

  // Dependency downloads happen in the background. The player action never waits
  // for GitHub downloads or YouTube extraction, so it returns within Sharkord's
  // 30-second action limit and reports progress through push updates.
  void ensureRuntimeBinaries(ctx.dataPath, ctx.logger).catch((error: unknown) => {
    const details = error instanceof Error
      ? `${error.name}: ${error.message}${error.stack ? `\n${error.stack}` : ""}`
      : String(error);
    // Pass a string instead of the raw Error object: some Sharkord logger
    // transports serialize Error instances as {}, hiding the useful message.
    ctx.logger.error(`[SharkTube] Background dependency setup failed: ${details}`);
  });

  ctx.events.on("voice:runtime_closed", ({ channelId }) => {
    stopYoutubeStream(channelId);
  });

  // The top-bar React player uses actions, not chat commands. This is intentionally
  // button-only so users paste a link into the player just like Music Bot.
  ctx.actions.register({
    name: "getYoutubeState",
    description: "Read the YouTube player state for the caller's voice channel.",
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) =>
      getYoutubePlayerState(requireVoiceChannel(invoker.currentVoiceChannelId)),
  });

  ctx.actions.register({
    name: "startYoutube",
    description: "Start a YouTube video in the caller's voice channel.",
    requiresPermission: PLAY_PERMISSION,
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    logPayload: false,
    validate: validateStartPayload,
    executes: async (invoker, payload) => {
      const channelId = requireVoiceChannel(invoker.currentVoiceChannelId);
      // startYoutubeStream only marks the channel as preparing and schedules the
      // actual pipeline. It deliberately does not await downloads or yt-dlp.
      const message = startYoutubeStream(
        ctx,
        channelId,
        payload.url,
        invoker.userId,
        getVideoBitrate(),
      );
      return { message, player: getYoutubePlayerState(channelId) };
    },
  });

  ctx.actions.register({
    name: "enqueueYoutube",
    description: "Add a YouTube video to the SharkTube queue.",
    requiresPermission: PLAY_PERMISSION,
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    logPayload: false,
    validate: validateStartPayload,
    executes: async (invoker, payload) => {
      const channelId = requireVoiceChannel(invoker.currentVoiceChannelId);
      const message = enqueueYoutubeVideo(ctx, channelId, payload.url, invoker.userId);
      return { message, player: getYoutubePlayerState(channelId) };
    },
  });

  const requireStreamControl = async (invoker: { userId: number }, channelId: number): Promise<void> => {
    const ownerUserId = getYoutubeStreamOwner(channelId);
    if (ownerUserId !== undefined && ownerUserId !== invoker.userId) {
      await ctx.permissions.requiresPermission(invoker.userId, STOP_OTHERS_PERMISSION);
    }
  };

  ctx.actions.register({
    name: "toggleYoutubePause",
    description: "Pause or resume the current SharkTube video.",
    requiresPermission: PLAY_PERMISSION,
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      const channelId = requireVoiceChannel(invoker.currentVoiceChannelId);
      await requireStreamControl(invoker, channelId);
      const paused = await toggleYoutubePause(channelId);
      return {
        message: paused ? "Paused the video." : "Resumed the video.",
        player: getYoutubePlayerState(channelId),
      };
    },
  });

  ctx.actions.register({
    name: "skipYoutube",
    description: "Skip the current video and play the next queued video.",
    requiresPermission: PLAY_PERMISSION,
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      const channelId = requireVoiceChannel(invoker.currentVoiceChannelId);
      await requireStreamControl(invoker, channelId);
      const message = skipYoutubeVideo(ctx, channelId, getVideoBitrate());
      return { message, player: getYoutubePlayerState(channelId) };
    },
  });

  ctx.actions.register({
    name: "stopYoutube",
    description: "Stop the current video and continue with the next queued video.",
    requiresPermission: PLAY_PERMISSION,
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      const channelId = requireVoiceChannel(invoker.currentVoiceChannelId);
      await requireStreamControl(invoker, channelId);
      const message = stopCurrentYoutubeVideo(ctx, channelId, getVideoBitrate());
      return {
        message,
        player: getYoutubePlayerState(channelId),
      };
    },
  });

  ctx.logger.log("[SharkTube] Loaded. Open SharkTube from the top bar in a voice channel.");
};

const onUnload = (ctx: UnloadPluginContext): void => {
  stopAllYoutubeStreams();
  ctx.logger.log("[SharkTube] Unloaded.");
};

export { onLoad, onUnload };
