// A compressed frame decoded in the browser, for a thumbnail of an image the server cannot
// decode: with the viewer's own decoders (dicom-image-loader's worker), without the viewer.

import { wrap, type Remote } from "comlink";

type Info = {
  rows: number;
  columns: number;
  bitsAllocated: number;
  bitsStored: number;
  signed: boolean;
  samples: number;
  planar: number;
  photometric: string;
};
/** Native pixels, and what of the image's description they no longer follow. */
type Native = { pixels: Uint8Array<ArrayBuffer>; planar?: number; bitsAllocated?: number; signed?: boolean };
type Decoded = { pixelData: ArrayBufferView<ArrayBuffer> };
type Decoder = { decodeTask(task: object): Promise<Decoded> };

const JPEG_BASELINE = "1.2.840.10008.1.2.4.50";
const RLE = "1.2.840.10008.1.2.5";

let started: { decoder: Remote<Decoder>; broken: Promise<never> } | null = null;

/** The decoders' worker, started once; its codecs load as they are needed. */
function start() {
  if (started) return started;
  const worker = new Worker(new URL("../../node_modules/@cornerstonejs/dicom-image-loader/dist/esm/decodeImageFrameWorker.js", import.meta.url), { type: "module" });
  const broken = new Promise<never>((_, reject) => {
    worker.addEventListener("error", (e) => {
      // a worker that does not load answers nothing: another one is started next time
      started = null;
      worker.terminate();
      reject(new Error(e.message || "the image decoder did not load"));
    });
  });
  // seen by those waiting on it; with nobody waiting it is no error of the page
  broken.catch(() => {});
  started = { decoder: wrap<Decoder>(worker), broken };
  return started;
}

export async function decodeStored(data: Uint8Array<ArrayBuffer>, syntax: string | null, info: Info): Promise<Native> {
  if (!syntax) throw new Error("the frame's transfer syntax is not said");
  if (info.samples === 3 && syntax === JPEG_BASELINE) return browserJpeg(data);
  // the other decoders leave the color space as it is: only RGB, and JPEG 2000's, which they undo
  if (info.samples === 3 && !["RGB", "YBR_RCT", "YBR_ICT"].includes(info.photometric)) throw new Error(`${info.photometric} pixels in ${syntax}`);
  const { decoder, broken } = start();
  const { pixelData } = await Promise.race([
    decoder.decodeTask({
      imageFrame: {
        rows: info.rows,
        columns: info.columns,
        bitsAllocated: info.bitsAllocated,
        bitsStored: info.bitsStored,
        pixelRepresentation: info.signed ? 1 : 0,
        samplesPerPixel: info.samples,
        planarConfiguration: info.planar,
        photometricInterpretation: info.photometric,
      },
      transferSyntax: syntax,
      pixelData: data,
      decodeConfig: {},
      options: { preScale: { enabled: false } },
    }),
    broken,
  ]);
  // the array's type follows the values in it, not Bits Allocated
  const signed = pixelData instanceof Int8Array || pixelData instanceof Int16Array || pixelData instanceof Int32Array;
  const { BYTES_PER_ELEMENT } = pixelData as unknown as { BYTES_PER_ELEMENT: number };
  return {
    pixels: new Uint8Array(pixelData.buffer, pixelData.byteOffset, pixelData.byteLength).slice(),
    bitsAllocated: BYTES_PER_ELEMENT * 8,
    signed,
    planar: syntax === RLE ? info.planar : 0,
  };
}

/** A color JPEG, which the browser decodes itself, to RGB. */
async function browserJpeg(data: Uint8Array<ArrayBuffer>): Promise<Native> {
  const image = await createImageBitmap(new Blob([data], { type: "image/jpeg" }));
  const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
  context.drawImage(image, 0, 0);
  const rgba = context.getImageData(0, 0, image.width, image.height).data;
  image.close();
  const pixels = new Uint8Array((rgba.length / 4) * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) pixels.set(rgba.subarray(i, i + 3), j);
  return { pixels, planar: 0, bitsAllocated: 8, signed: false };
}
