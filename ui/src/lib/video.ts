// The video transfer syntaxes (PS3.6 Table A-1; PS3.5 8.2.5 to 8.2.11): MPEG-2, MPEG-4
// AVC/H.264 and HEVC/H.265, and their fragmentable forms. Kept here so that pages without
// the viewer tell a video without loading Cornerstone.

const VIDEO = new Set([
  "1.2.840.10008.1.2.4.100",
  "1.2.840.10008.1.2.4.100.1",
  "1.2.840.10008.1.2.4.101",
  "1.2.840.10008.1.2.4.101.1",
  "1.2.840.10008.1.2.4.102",
  "1.2.840.10008.1.2.4.102.1",
  "1.2.840.10008.1.2.4.103",
  "1.2.840.10008.1.2.4.103.1",
  "1.2.840.10008.1.2.4.104",
  "1.2.840.10008.1.2.4.104.1",
  "1.2.840.10008.1.2.4.105",
  "1.2.840.10008.1.2.4.105.1",
  "1.2.840.10008.1.2.4.106",
  "1.2.840.10008.1.2.4.106.1",
  "1.2.840.10008.1.2.4.107",
  "1.2.840.10008.1.2.4.108",
]);

export const isVideoSyntax = (uid: unknown) => typeof uid === "string" && VIDEO.has(uid);
