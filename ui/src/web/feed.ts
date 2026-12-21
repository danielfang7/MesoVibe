// A share's frames for one engine worker. Where the browser can (Chrome, Edge), they come straight
// from the share's track as a stream the worker reads; elsewhere (Firefox, Safari) the page draws
// them from a video element eight times a second, which a hidden tab may slow down. Each worker
// gets its own copy of the track, so stopping one worker's frames never stops the share.

import type { Feed } from "./engine.js";

declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack });
  readonly readable: ReadableStream<VideoFrame>;
}

/** Twice the engine's four ticks a second, so each tick finds a fresh frame. */
const DRAW_EVERY_MS = 125;

export function feedOf(share: MediaStream, send: (frame: VideoFrame) => void): Feed {
  const track = share.getVideoTracks()[0];
  if (track === undefined) return { readable: null, stop: () => {} };
  const own = track.clone();
  if ("MediaStreamTrackProcessor" in window) {
    const processor = new MediaStreamTrackProcessor({ track: own });
    return { readable: processor.readable, stop: () => own.stop() };
  }
  const video = document.createElement("video");
  video.muted = true;
  video.srcObject = new MediaStream([own]);
  void video.play().catch(() => {});
  const timer = window.setInterval(() => {
    if (video.readyState < 2) return;
    send(new VideoFrame(video, { timestamp: performance.now() * 1000 }));
  }, DRAW_EVERY_MS);
  return {
    readable: null,
    stop: () => {
      window.clearInterval(timer);
      video.srcObject = null;
      own.stop();
    },
  };
}
