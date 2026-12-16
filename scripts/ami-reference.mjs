export function parseReference(rttm, meeting) {
  return rttm.trim().split(/\r?\n/).map((line) => {
    const [type, recording, , offset, duration, , , speaker] = line.trim().split(/\s+/);
    const start = Number(offset);
    const length = Number(duration);
    if (type !== "SPEAKER" || recording !== meeting || !speaker ||
        !Number.isFinite(start) || start < 0 || !Number.isFinite(length) || length <= 0) {
      throw new Error(`Invalid RTTM row for ${meeting}: ${line}`);
    }
    return { speaker, start, end: start + length };
  });
}
