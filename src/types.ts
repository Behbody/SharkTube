export type TYoutubeQueueItem = {
  id: string;
  title: string;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  status: "loading" | "ready" | "error";
};

export type TYoutubePlayerState = {
  status: "idle" | "preparing" | "playing" | "paused" | "error";
  title: string | null;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  positionSeconds: number;
  error: string | null;
  ownerUserId: number | null;
  queue: TYoutubeQueueItem[];
};

export type TYoutubeActionResult = {
  message: string;
  player: TYoutubePlayerState;
};

type TPlugin = {
  actions: {
    getYoutubeState: {
      payload: void;
      response: TYoutubePlayerState;
    };
    startYoutube: {
      payload: { url: string };
      response: TYoutubeActionResult;
    };
    enqueueYoutube: {
      payload: { url: string };
      response: TYoutubeActionResult;
    };
    toggleYoutubePause: {
      payload: void;
      response: TYoutubeActionResult;
    };
    skipYoutube: {
      payload: void;
      response: TYoutubeActionResult;
    };
    stopYoutube: {
      payload: void;
      response: TYoutubeActionResult;
    };
  };
  push: {
    channelId: number;
    player: TYoutubePlayerState;
  };
};

export type { TPlugin };
