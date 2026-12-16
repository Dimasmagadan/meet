import type { DiarSegment } from "./diarization.js";

export interface EvaluationUtterance {
  text: string;
  speaker?: string;
}

export interface EvaluationOutput {
  utterances?: EvaluationUtterance[];
  segments?: DiarSegment[];
  wallSeconds?: number;
}

interface EditCounts {
  substitutions: number;
  deletions: number;
  insertions: number;
}

interface TextScore extends EditCounts {
  referenceLength: number;
  rate: number | null;
}

interface DiarizationCounts {
  referenceSeconds: number;
  missedSeconds: number;
  falseAlarmSeconds: number;
  confusionSeconds: number;
  exclusiveOverlapSeconds: number;
  mergedSeconds: number;
}

function sumEdits(counts: EditCounts): number {
  return counts.substitutions + counts.deletions + counts.insertions;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function scoreEdits(counts: EditCounts, referenceLength: number): TextScore {
  return { ...counts, referenceLength, rate: ratio(sumEdits(counts), referenceLength) };
}

export function normalizeWords(text: string): string[] {
  return text.normalize("NFC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

function editCounts(reference: string[], hypothesis: string[]): EditCounts {
  let previous = Array.from({ length: hypothesis.length + 1 }, (_, insertions) =>
    ({ substitutions: 0, deletions: 0, insertions }));
  let current = Array<EditCounts>(previous.length);

  for (let i = 1; i <= reference.length; i++) {
    current[0] = { substitutions: 0, deletions: i, insertions: 0 };
    for (let j = 1; j <= hypothesis.length; j++) {
      const diagonal = previous[j - 1];
      if (reference[i - 1] === hypothesis[j - 1]) {
        current[j] = diagonal;
        continue;
      }
      const up = previous[j];
      const left = current[j - 1];
      // Prefer substitution, then deletion, on equal-cost paths so the
      // component counts are reproducible as well as the total.
      if (sumEdits(diagonal) <= Math.min(sumEdits(up), sumEdits(left))) {
        current[j] = { ...diagonal, substitutions: diagonal.substitutions + 1 };
      } else if (sumEdits(up) <= sumEdits(left)) {
        current[j] = { ...up, deletions: up.deletions + 1 };
      } else {
        current[j] = { ...left, insertions: left.insertions + 1 };
      }
    }
    [previous, current] = [current, previous];
  }
  return previous[hypothesis.length];
}

// Minimum-cost assignment on a square matrix. The augmenting paths update
// dual potentials, so ties and crossed preferences still give a global optimum.
function minimumAssignment(cost: number[][]): number[] {
  const size = cost.length;
  const rowPotential = Array<number>(size + 1).fill(0);
  const columnPotential = Array<number>(size + 1).fill(0);
  const matchedRow = Array<number>(size + 1).fill(0);
  const previousColumn = Array<number>(size + 1).fill(0);

  for (let row = 1; row <= size; row++) {
    matchedRow[0] = row;
    let column = 0;
    const distance = Array<number>(size + 1).fill(Infinity);
    const visited = Array<boolean>(size + 1).fill(false);
    do {
      visited[column] = true;
      const currentRow = matchedRow[column];
      let delta = Infinity;
      let next = 0;
      for (let candidate = 1; candidate <= size; candidate++) {
        if (visited[candidate]) continue;
        const reduced = cost[currentRow - 1][candidate - 1] - rowPotential[currentRow] - columnPotential[candidate];
        if (reduced < distance[candidate]) {
          distance[candidate] = reduced;
          previousColumn[candidate] = column;
        }
        if (distance[candidate] < delta) {
          delta = distance[candidate];
          next = candidate;
        }
      }
      for (let candidate = 0; candidate <= size; candidate++) {
        if (visited[candidate]) {
          rowPotential[matchedRow[candidate]] += delta;
          columnPotential[candidate] -= delta;
        } else {
          distance[candidate] -= delta;
        }
      }
      column = next;
    } while (matchedRow[column] !== 0);

    do {
      const previous = previousColumn[column];
      matchedRow[column] = matchedRow[previous];
      column = previous;
    } while (column !== 0);
  }

  const assignment = Array<number>(size);
  for (let column = 1; column <= size; column++) assignment[matchedRow[column] - 1] = column - 1;
  return assignment;
}

function totalEdits(items: EditCounts[]): EditCounts {
  const total = { substitutions: 0, deletions: 0, insertions: 0 };
  for (const item of items) {
    total.substitutions += item.substitutions;
    total.deletions += item.deletions;
    total.insertions += item.insertions;
  }
  return total;
}

function speakerStreams(utterances: EvaluationUtterance[]): string[][] | null {
  const streams = new Map<string, string[]>();
  for (const { speaker, text } of utterances) {
    const words = normalizeWords(text);
    if (words.length === 0) continue;
    if (!speaker) return null;
    const stream = streams.get(speaker) ?? [];
    stream.push(...words);
    streams.set(speaker, stream);
  }
  return [...streams.values()];
}

function cpwer(reference: EvaluationUtterance[], hypothesis: EvaluationUtterance[]): TextScore | null {
  const ref = speakerStreams(reference);
  const hyp = speakerStreams(hypothesis);
  if (!ref || !hyp) return null;

  const size = Math.max(ref.length, hyp.length);
  const counts = Array.from({ length: size }, (_, row) =>
    Array.from({ length: size }, (_, column) => editCounts(ref[row] ?? [], hyp[column] ?? [])));
  const assignment = minimumAssignment(counts.map((row) => row.map(sumEdits)));
  return scoreEdits(totalEdits(assignment.map((column, row) => counts[row][column])),
    ref.reduce((total, stream) => total + stream.length, 0));
}

function scoreDiarization(counts: DiarizationCounts) {
  const { referenceSeconds, missedSeconds, falseAlarmSeconds, confusionSeconds, exclusiveOverlapSeconds, mergedSeconds } = counts;
  return {
    ...counts,
    rate: ratio(missedSeconds + falseAlarmSeconds + confusionSeconds, referenceSeconds),
    missedSpeechRate: ratio(missedSeconds, referenceSeconds),
    exclusiveMergeRate: ratio(mergedSeconds, exclusiveOverlapSeconds),
  };
}

function diarization(reference: DiarSegment[], hypothesis: DiarSegment[]) {
  const refLabels = new Map([...new Set(reference.map((segment) => segment.speaker))].map((label, i) => [label, i]));
  const hypLabels = new Map([...new Set(hypothesis.map((segment) => segment.speaker))].map((label, i) => [label, i]));
  const size = Math.max(refLabels.size, hypLabels.size);
  const overlap = Array.from({ length: size }, () => Array<number>(size).fill(0));
  const exclusiveOverlap = Array.from({ length: hypLabels.size }, () => Array<number>(refLabels.size).fill(0));

  const events = [reference, hypothesis].flatMap((segments, channel) => {
    const labels = channel === 0 ? refLabels : hypLabels;
    return segments.flatMap(({ speaker, start, end }) => {
      const label = labels.get(speaker)!;
      return [{ time: start, channel, label, change: 1 }, { time: end, channel, label, change: -1 }];
    });
  }).sort((a, b) => a.time - b.time);
  const active = [new Map<number, number>(), new Map<number, number>()];
  const [ref, hyp] = active;
  let previousTime = 0;
  let referenceSeconds = 0;
  let missedSeconds = 0;
  let falseAlarmSeconds = 0;
  let possibleMatchSeconds = 0;
  for (const event of events) {
    const duration = event.time - previousTime;
    if (duration > 0) {
      referenceSeconds += ref.size * duration;
      missedSeconds += Math.max(0, ref.size - hyp.size) * duration;
      falseAlarmSeconds += Math.max(0, hyp.size - ref.size) * duration;
      possibleMatchSeconds += Math.min(ref.size, hyp.size) * duration;
      for (const r of ref.keys()) {
        for (const h of hyp.keys()) {
          overlap[r][h] += duration;
          if (ref.size === 1 && hyp.size === 1) exclusiveOverlap[h][r] += duration;
        }
      }
    }
    const labels = active[event.channel];
    const count = (labels.get(event.label) ?? 0) + event.change;
    if (count === 0) labels.delete(event.label);
    else labels.set(event.label, count);
    previousTime = event.time;
  }

  const assignment = minimumAssignment(overlap.map((row) => row.map((seconds) => -seconds)));
  const matchedSeconds = assignment.reduce((total, column, row) => total + overlap[row][column], 0);
  let exclusiveOverlapSeconds = 0;
  let mergedSeconds = 0;
  for (const row of exclusiveOverlap) {
    const total = row.reduce((sum, seconds) => sum + seconds, 0);
    exclusiveOverlapSeconds += total;
    mergedSeconds += total - Math.max(0, ...row);
  }
  return scoreDiarization({
    referenceSeconds, missedSeconds, falseAlarmSeconds,
    confusionSeconds: Math.max(0, possibleMatchSeconds - matchedSeconds),
    exclusiveOverlapSeconds, mergedSeconds,
  });
}

export function evaluateSample(reference: EvaluationOutput, hypothesis: EvaluationOutput, durationSeconds: number) {
  const ref = reference.utterances;
  const hyp = hypothesis.utterances;
  const refWords = ref?.flatMap(({ text }) => normalizeWords(text));
  const hypWords = hyp?.flatMap(({ text }) => normalizeWords(text));
  const refChars = refWords ? [...refWords.join("")] : null;
  return {
    wer: refWords && hypWords ? scoreEdits(editCounts(refWords, hypWords), refWords.length) : null,
    cer: refChars && hypWords ? scoreEdits(editCounts(refChars, [...hypWords.join("")]), refChars.length) : null,
    cpwer: ref && hyp ? cpwer(ref, hyp) : null,
    der: reference.segments && hypothesis.segments ? diarization(reference.segments, hypothesis.segments) : null,
    runtime: hypothesis.wallSeconds === undefined ? null : {
      wallSeconds: hypothesis.wallSeconds,
      audioSeconds: durationSeconds,
      rtf: ratio(hypothesis.wallSeconds, durationSeconds),
    },
  };
}

type SampleScore = ReturnType<typeof evaluateSample>;

export function summarizeScores(scores: SampleScore[]) {
  const textSummary = (metric: "wer" | "cer" | "cpwer") => {
    const items = scores.flatMap((score) => score[metric] ? [score[metric]] : []);
    return items.length === 0 ? null : {
      samples: items.length,
      ...scoreEdits(totalEdits(items), items.reduce((sum, item) => sum + item.referenceLength, 0)),
    };
  };
  const diar = scores.flatMap((score) => score.der ? [score.der] : []);
  const runtimes = scores.flatMap((score) => score.runtime ? [score.runtime] : []);
  const wallSeconds = runtimes.reduce((sum, item) => sum + item.wallSeconds, 0);
  const audioSeconds = runtimes.reduce((sum, item) => sum + item.audioSeconds, 0);
  return {
    wer: textSummary("wer"),
    cer: textSummary("cer"),
    cpwer: textSummary("cpwer"),
    der: diar.length === 0 ? null : {
      samples: diar.length,
      ...scoreDiarization({
        referenceSeconds: diar.reduce((sum, score) => sum + score.referenceSeconds, 0),
        missedSeconds: diar.reduce((sum, score) => sum + score.missedSeconds, 0),
        falseAlarmSeconds: diar.reduce((sum, score) => sum + score.falseAlarmSeconds, 0),
        confusionSeconds: diar.reduce((sum, score) => sum + score.confusionSeconds, 0),
        exclusiveOverlapSeconds: diar.reduce((sum, score) => sum + score.exclusiveOverlapSeconds, 0),
        mergedSeconds: diar.reduce((sum, score) => sum + score.mergedSeconds, 0),
      }),
    },
    runtime: runtimes.length === 0 ? null : { samples: runtimes.length, wallSeconds, audioSeconds, rtf: ratio(wallSeconds, audioSeconds) },
  };
}
