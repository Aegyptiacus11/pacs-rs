// Series this viewer does not show, by modality: what each is. They are listed with their
// file to download for a program that reads them, and never hung in a viewport.

export const UNSHOWN: Record<string, string> = {
  SR: "A structured report",
  ECG: "A waveform (ECG)",
  HD: "A waveform (hemodynamic)",
  EPS: "A waveform (electrophysiology)",
  RESP: "A waveform (respiratory)",
  AU: "Audio",
  PR: "A presentation state, for other viewers",
};

export const isUnshown = (s: any) => (s?.MainDicomTags?.Modality ?? "") in UNSHOWN;
