import type { DrawProbe, DrawSample } from '../master/components/MasterHybrid';

// Nearest rank: avoid reporting a single maximum as a 95th percentile.
function p95(values: number[]) {
  return values.length < 20 ? undefined : values[Math.ceil(values.length * 0.95) - 1];
}

export function summarizeDraws(draws: DrawSample[], elapsedMs: number) {
  if (!draws.length || elapsedMs <= 0) return;
  const times = draws.map((draw) => draw.end - draw.start).sort((a, b) => a - b);
  const gaps = draws.slice(1).map((draw, index) => draw.end - draws[index].end);
  gaps.sort((a, b) => a - b);
  const sizes = new Set(draws.map(({ width, height }) => width + ' × ' + height));
  const n = times.length;
  return {
    count: n,
    sizes: [...sizes].join(' → '),
    rate: n >= 2 && elapsedMs >= 500 ? (n * 1000) / elapsedMs : undefined,
    median: (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2,
    p95: p95(times),
    gap95: p95(gaps),
  };
}

export type TimingReport = {
  seconds: number;
  views: ReturnType<typeof summarizeDraws>[];
  browser: string;
};

function browserContext() {
  // Coarse context only: no raw user agent, device identifier, or GPU lookup.
  const ua = navigator.userAgent;
  const family =
    ua.match(/(?:Edg|OPR|Firefox|FxiOS)\/(\d+)/)?.[0] ??
    ua.match(/(?:Chrome|Chromium|CriOS)\/(\d+)/)?.[0] ??
    (ua.includes('Safari/') ? ua.match(/Version\/(\d+)/)?.[0].replace('Version', 'Safari') : '');
  return (family || 'Browser') + ' · DPR ' + window.devicePixelRatio.toLocaleString('de-DE');
}

// Observe the ordinary playback path without adding a RAF loop or forcing redraws.
export function observePreview(
  video: HTMLVideoElement,
  probes: DrawProbe[],
  seconds: number,
  started: () => void,
  finished: (result: TimingReport | string) => void,
) {
  const events = new AbortController();
  const options = { signal: events.signal };
  const draws = probes.map((): DrawSample[] => []);
  let start: number | undefined;
  let timeout: number | undefined;
  function dispose() {
    events.abort();
    window.clearTimeout(timeout);
    for (const probe of probes) probe.current = null;
  }
  function stop(reason?: string) {
    if (events.signal.aborted) return;
    const elapsed = start === undefined ? 0 : performance.now() - start;
    dispose();
    if (document.hidden) return finished('Tab im Hintergrund. Messung verworfen.');
    if (reason) return finished(reason);
    if (!elapsed || !draws.some((view) => view.length)) {
      return finished(
        start === undefined ? 'Messung abgebrochen.' : 'Keine WebGL-Aufrufe erfasst.',
      );
    }
    finished({
      seconds: elapsed / 1000,
      views: draws.map((view) => summarizeDraws(view, elapsed)),
      browser: browserContext(),
    });
  }
  function begin() {
    if (start !== undefined || events.signal.aborted) return;
    if (document.hidden) return stop();
    start = performance.now();
    probes.forEach((probe, i) => {
      probe.current = (sample) => {
        if (!sample) return stop('WebGL unterbrochen. Messung verworfen.');
        draws[i].push(sample);
      };
    });
    timeout = window.setTimeout(() => stop(), seconds * 1000);
    started();
  }
  const endPlayback = () => {
    if (start !== undefined) stop();
  };
  document.addEventListener('visibilitychange', () => document.hidden && stop(), options);
  window.addEventListener('pagehide', () => stop('Seite verlassen. Messung verworfen.'), options);
  video.addEventListener('playing', begin, options);
  video.addEventListener('seeking', endPlayback, options);
  video.addEventListener('pause', endPlayback, options);
  video.addEventListener('ended', endPlayback, options);
  video.addEventListener('waiting', endPlayback, options);
  video.addEventListener('stalled', endPlayback, options);
  video.addEventListener('error', () => stop('Videofehler. Messung verworfen.'), options);
  if (document.hidden) stop();
  else if (!video.paused && !video.ended && !video.seeking && video.readyState >= 3) begin();
  // A synchronous cancellation must not leave the caller holding a dead session.
  return events.signal.aborted ? null : { stop, dispose };
}
