export interface WhisperSegment {
  fromMs: number;
  toMs: number;
  text: string;
}

export interface WhisperJsonOutput {
  transcription?: Array<{
    timestamps?: { from?: string; to?: string };
    offsets?: { from?: number; to?: number };
    text?: string;
  }>;
}

export function parseWhisperJson(data: WhisperJsonOutput): WhisperSegment[] {
  const segments: WhisperSegment[] = [];
  const transcription = data.transcription || [];

  for (const seg of transcription) {
    const text = (seg.text || "").trim();
    if (!text) continue;

    let fromMs = 0;
    if (seg.offsets?.from !== undefined) {
      fromMs = seg.offsets.from;
    } else if (seg.timestamps?.from) {
      fromMs = parseTimestampMs(seg.timestamps.from);
    }

    let toMs = fromMs;
    if (seg.offsets?.to !== undefined) {
      toMs = seg.offsets.to;
    } else if (seg.timestamps?.to) {
      toMs = parseTimestampMs(seg.timestamps.to);
    }

    segments.push({ fromMs, toMs, text });
  }

  return segments;
}

export function parseTimestampMs(ts: string): number {
  const parts = ts.split(":");
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const secParts = parts[2].split(/[.,]/);
  const s = parseInt(secParts[0], 10);
  const ms = secParts[1] ? parseInt(secParts[1], 10) : 0;
  return h * 3600000 + m * 60000 + s * 1000 + ms;
}
