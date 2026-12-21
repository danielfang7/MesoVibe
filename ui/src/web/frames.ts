// How a frame of the shared game window reaches the engine, for the browser version's engine
// worker and the test page's. The engine asks for a part of the frame; it's copied as the video's
// own planes when the engine converts that format, so each pixel keeps its own 2x2 block's color,
// else as BGRA, converted by the browser or, where it can't convert, drawn on a canvas. A browser's
// own conversion may blend neighboring blocks' colors (Chrome does on a Mac), which the readers
// then read as blurred.

import * as mesovibe from "../../../wasm/pkg/mesovibe_wasm.js";

export type Rect = { x: number; y: number; width: number; height: number };

/** How a frame is copied: as its planes where the engine converts them, by `copyTo` as BGRA, or by drawing it on a canvas. */
export type Method = "planes" | "copyTo" | "canvas";

/** What copying needs to know, set once a worker has started. */
export interface Copier {
  method: Method;
  /** `copyTo` can convert a frame to BGRA here ([`copyToConverts`]). */
  converts: boolean;
  /** Frames come from a video element the page draws, not straight from the share's track. */
  fromFrames: boolean;
  canvas: OffscreenCanvas | null;
}

/** Whether `copyTo` converts a frame to BGRA in sRGB here, as Chrome does: some browsers copy only a frame's own format. */
export async function copyToConverts(): Promise<boolean> {
  try {
    const probe = new VideoFrame(new Uint8Array([10, 20, 30, 255]), { format: "RGBA", codedWidth: 1, codedHeight: 1, timestamp: 0 });
    const out = new Uint8Array(4);
    await probe.copyTo(out, { format: "BGRA", colorSpace: "srgb" } as VideoFrameCopyToOptions);
    probe.close();
    return out[0] === 30 && out[1] === 20 && out[2] === 10;
  } catch {
    return false;
  }
}

/** `rect` of `source`'s visible area, in the frame's coded pixels, as `copyTo` takes it. */
export function coded(source: VideoFrame, rect: Rect): Rect {
  const visible = source.visibleRect!;
  return { x: visible.x + rect.x, y: visible.y + rect.y, width: rect.width, height: rect.height };
}

/** `copyTo`'s plane layout from the engine's `[offset, stride, offset, stride, ...]`. */
export function layoutOf(places: number[]): PlaneLayout[] {
  const layout: PlaneLayout[] = [];
  for (let i = 0; i + 1 < places.length; i += 2) layout.push({ offset: places[i]!, stride: places[i + 1]! });
  return layout;
}

/** Whether the frame holds red, green and blue: every pixel its own color. */
export const ownColors = (format: string | null) => format !== null && /^(BGR|RGB)[AX]$/.test(format);

/** A frame's color space as the engine takes it: `VideoColorSpace.toJSON()`, as JSON. */
export const spaceOf = (source: VideoFrame) => JSON.stringify(source.colorSpace.toJSON());

/** A frame's color space, in words. */
export function spaceText(source: VideoFrame): string {
  const { matrix, primaries, transfer, fullRange } = source.colorSpace;
  const range = fullRange === null ? "unknown range" : fullRange ? "full range" : "video range";
  return `${matrix} matrix, ${primaries} primaries, ${transfer} transfer, ${range}`;
}

/**
 * Copies `rect` of a `width` x `height` frame into `engine` and hands it over: as the frame's own
 * planes when it's video the engine converts (and the copy method is planes), else as BGRA. Says
 * how, whether the engine took it, and whether the planes were used.
 */
export async function toEngine(
  engine: mesovibe.Engine,
  memory: WebAssembly.Memory,
  copier: Copier,
  source: VideoFrame,
  rect: Rect,
  width: number,
  height: number,
): Promise<{ how: string; taken: boolean; planes: boolean }> {
  let refused = "";
  // A copy of 4:2:0 video starts at even coordinates of the coded frame; the engine's rect does.
  const even = source.visibleRect!.x % 2 === 0 && source.visibleRect!.y % 2 === 0;
  if (copier.method === "planes" && !even) refused = "the frame's visible area starts at odd coordinates; ";
  if (copier.method === "planes" && even) {
    const plan = [...engine.planes_buffer(source.format ?? "", spaceOf(source), rect.width, rect.height)];
    if (plan.length > 0) {
      const [at, len, ...places] = plan as [number, number, ...number[]];
      try {
        await source.copyTo(new Uint8Array(memory.buffer, at, len), { rect: coded(source, rect), layout: layoutOf(places) });
        const taken = engine.set_planes(width, height, rect.x, rect.y, rect.width, rect.height, true);
        return { how: `the engine converts ${source.format} (${spaceText(source)}) itself`, taken, planes: true };
      } catch (error) {
        refused = `copyTo refused ${source.format}'s planes (${error}); `;
      }
    } else if (!ownColors(source.format)) {
      refused = `the engine doesn't convert ${source.format} (${spaceText(source)}); `;
    }
  }
  const len = rect.width * rect.height * 4;
  const at = engine.buffer(len);
  const how = refused + (await copyBgra(copier, source, rect, new Uint8Array(memory.buffer, at, len)));
  // Only a frame straight from the share's track is trusted to hold each pixel's own color: one the
  // page drew from a video element may hold color blended from video in the same format.
  const color = !copier.fromFrames && ownColors(source.format) ? mesovibe.Color.Pixels : mesovibe.Color.Blended;
  return { how, taken: engine.set_picture(width, height, rect.x, rect.y, rect.width, rect.height, true, color), planes: false };
}

/** Copies `rect` of `source` (in its visible area's pixels) into `out` as BGRA. Says how. */
export async function copyBgra(copier: Copier, source: VideoFrame, rect: Rect, out: Uint8Array): Promise<string> {
  const native = source.format;
  const layout = [{ offset: 0, stride: rect.width * 4 }];
  let refused = "";
  if (copier.method !== "canvas") {
    try {
      if (copier.converts) {
        await source.copyTo(out, { rect: coded(source, rect), layout, format: "BGRA", colorSpace: "srgb" } as VideoFrameCopyToOptions);
        return "copyTo converts to BGRA in sRGB";
      }
      if (native === "BGRA" || native === "BGRX" || native === "RGBA" || native === "RGBX") {
        await source.copyTo(out, { rect: coded(source, rect), layout });
        for (let i = 0; i < out.length; i += 4) {
          if (native.startsWith("RGB")) [out[i], out[i + 2]] = [out[i + 2]!, out[i]!];
          if (native.endsWith("X")) out[i + 3] = 255;
        }
        return `copyTo can't convert; copied ${native} as it is`;
      }
    } catch (error) {
      refused = `copyTo refused ${native} (${error}); `;
    }
  }
  if (copier.canvas === null || copier.canvas.width !== rect.width || copier.canvas.height !== rect.height) {
    copier.canvas = new OffscreenCanvas(rect.width, rect.height);
  }
  const context = copier.canvas.getContext("2d", { colorSpace: "srgb", willReadFrequently: true })!;
  context.drawImage(source, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
  const rgba = context.getImageData(0, 0, rect.width, rect.height, { colorSpace: "srgb" }).data;
  for (let i = 0; i < rgba.length; i += 4) {
    out[i] = rgba[i + 2]!;
    out[i + 1] = rgba[i + 1]!;
    out[i + 2] = rgba[i]!;
    out[i + 3] = rgba[i + 3]!;
  }
  if (refused) return `${refused}drawn on a canvas`;
  return copier.method === "canvas" ? "drawn on a canvas" : `copyTo can't convert ${native}; drawn on a canvas`;
}
