# pydicom

Compressed images taken unchanged from the test data of [pydicom](https://github.com/pydicom/pydicom)
3.0.2 (`pydicom/data/test_files`), for the tests of the series previews (`../../previews.spec.ts`).

| File | What it is | SHA-256 |
|---|---|---|
| `MR_small_jp2klossless.dcm` | an MR image, Toshiba, JPEG 2000 Lossless, 64 x 64, 16 bits | `4c0049e0355b560c8c846538d827afbdae5311b20fc5e5a93a3892e109bb140d` |
| `MR_small_RLE.dcm` | the same image in RLE Lossless | `2e5cb60878dc0acc494298ccdad28fce2cf14c51096e5d8cedab40248ea02e6c` |
| `examples_ybr_color.dcm` | Ultrasound Multi-frame, SonoSite, JPEG Baseline, YBR_FULL_422, 30 frames of 240 x 320 | `6fa3a087d3c631b43216a8abec8aac8d2d73751c5bf5885708d1150b09283f72` |

The first two are pydicom's versions of `MR_small.dcm`, downsized from `MR1_UNC` of the NEMA WG04
compression sample set. The uncompressed image they are compared with, `CT_small.dcm` and
`JPEG-lossy.dcm` are in `crates/pacs-core/tests/data/pydicom`, whose README says more on where
pydicom's files come from.

pydicom ships its files under its MIT licence, copied here as `LICENSE`. They are not under the
licences of pacs-rs.
