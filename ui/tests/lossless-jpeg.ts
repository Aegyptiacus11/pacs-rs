// A real image's 16-bit samples as JPEG Lossless, Non-Hierarchical, First-Order Prediction
// (transfer syntax 1.2.840.10008.1.2.4.70): ITU-T T.81, process 14 selection value 1. Neither
// pacs-server nor the browser writes it, and the sample sets kept here have no CT in it.

/** `samples`, `columns` a row, as the unsigned 16-bit words the file keeps. */
export function losslessJpeg(samples: Uint16Array, columns: number, rows: number): Buffer {
  const out: number[] = [];
  const segment = (marker: number, ...bytes: number[]) => out.push(0xff, marker, (bytes.length + 2) >> 8, (bytes.length + 2) & 255, ...bytes);
  out.push(0xff, 0xd8);
  // SOF3: 16 bits, one component
  segment(0xc3, 16, rows >> 8, rows & 255, columns >> 8, columns & 255, 1, 1, 0x11, 0);
  // the 17 sizes a difference can have (H.1.2.2), each coded in 5 bits, by itself
  segment(0xc4, 0, 0, 0, 0, 0, 17, ...Array(11).fill(0), ...Array.from({ length: 17 }, (_, size) => size));
  // predictor 1, the sample to the left; no point transform
  segment(0xda, 1, 1, 0, 1, 0, 0);
  let bits = 0, held = 0;
  const put = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) {
      held = (held << 1) | ((value >> i) & 1);
      if (++bits < 8) continue;
      out.push(held);
      if (held === 0xff) out.push(0);
      bits = held = 0;
    }
  };
  for (let i = 0; i < rows * columns; i++) {
    const predicted = i === 0 ? 0x8000 : i % columns ? samples[i - 1] : samples[i - columns];
    const difference = ((samples[i] - predicted) << 16) >> 16; // modulo 2^16
    const size = 32 - Math.clz32(Math.abs(difference));
    put(size, 5);
    // a size of 16 is -32768 alone, with no bits after it
    if (size && size < 16) put(difference > 0 ? difference : difference + (1 << size) - 1, size);
  }
  while (bits) put(1, 1);
  out.push(0xff, 0xd9);
  return Buffer.from(out);
}
