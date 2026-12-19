// @vitest-environment-options {"url":"http://betaclaw.localhost:3000/"}
import { useEffect, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpeechTest } from '@/modules/creator/SpeechTest';
import { CreatorPreview } from '@/modules/app-shell/navigation';
import { CreatorPortrait, CreatorScope, CreatorVisible } from '@/modules/creator/creatorContext';
import * as storage from '@/modules/creator/creatorStorage';
import { restoreProtocol, speechProtocol } from '@/modules/creator/SpeechTestReview';
import * as project from '@/modules/creator/project';
import { cues, excerpt } from '@/modules/creator/SpeechTestAudio';
import type MasterHybrid from '@/modules/master/components/MasterHybrid';
import { articulationSampler } from '@/modules/master/avatar/hybrid';
import { defaultTuning } from '@/modules/master/avatar/mouthModel';
import { neutral } from '@/modules/master/avatar/corrections';
import {
  featureCount,
  speechKey,
  speechStorageKey,
  storeSpeechModel,
  type SpeechModel,
} from '@/modules/master/avatar/speechModel';
import type { PcmPlayback } from '@/modules/master/types';
import * as audio from '@/modules/master/voice/pcm/output';
import * as voice from '@/modules/master/voice/windowsSpeech';

const frames = new Map<string, PcmPlayback | null>();
function Avatar({
  onReady,
  label,
  speechProfile,
  stream,
  mouthOverride,
}: ComponentProps<typeof MasterHybrid>) {
  useEffect(() => onReady?.(true), [onReady]);
  useEffect(() => stream?.observePcm?.((value) => frames.set(label, value)), [stream, label]);
  return (
    <i
      data-testid={'head-' + label}
      data-mouth={mouthOverride ? 'atlas' : mouthOverride === null ? 'standard' : 'active'}
    >
      {speechProfile?.enabled.join(',') ?? 'standard'}
    </i>
  );
}
vi.mock('@/modules/master/components/MasterHybrid', () => ({ default: Avatar }));

const candidate: SpeechModel = {
  version: 1,
  enabled: [true, false, false, true],
  weights: Array.from({ length: 4 }, () => Array<number>(featureCount).fill(0)),
};
const active = { ...candidate, enabled: [false, true, true, false] };
const close = () => {};
const scopedView = (visible: boolean, scope = 'test-a') => (
  <CreatorScope.Provider value={scope}>
    <CreatorVisible.Provider value={visible}>
      <SpeechTest profile={neutral} close={close} />
    </CreatorVisible.Provider>
  </CreatorScope.Provider>
);

function fixture() {
  const pcm = new Int16Array(audio.OUTPUT_SAMPLE_RATE).fill(650);
  const marks = [
    { id: 21, sample: 9600, length: 2400 },
    { id: 18, sample: 22200, length: 1500 },
    { id: 15, sample: 23700, length: 0 },
    { id: 0, sample: 24000, length: 2400 },
  ];
  const speech = vi.spyOn(voice, 'windowsSpeech').mockResolvedValue({ pcm, marks });
  let observe: ((value: PcmPlayback | null) => void) | undefined;
  const play = vi
    .fn<audio.PcmOutput['play']>()
    .mockImplementation((_, data, _done, _failed, guides, line) => {
      observe?.({
        pcm: data,
        marks: guides,
        audio: { currentTime: 3 } as AudioContext,
        origin: 3,
        localText: line,
      });
    });
  const cancel = vi.fn<() => void>(() => observe?.(null));
  const prepare = vi.fn<audio.PcmOutput['prepare']>(async () => {
    observe?.(null);
  });
  vi.spyOn(audio, 'createPcmOutput').mockReturnValue({
    prepare,
    cancel,
    play,
    stream: {
      subscribe: () => () => {},
      observePcm: (listener) => {
        observe = listener;
        return () => {};
      },
    },
    fail: vi.fn<audio.PcmOutput['fail']>(),
  });
  return { speech, cancel, play, prepare, pcm, marks };
}

const button = (name: string) => screen.getByRole('button', { name });
const choose = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function click(name: string) {
  await act(async () => {
    fireEvent.click(button(name));
  });
}

function decoded() {
  const channels = [
    new Float32Array(audio.OUTPUT_SAMPLE_RATE),
    new Float32Array(audio.OUTPUT_SAMPLE_RATE),
  ];
  channels[0].set([1, -1, 1.5, -1.5]);
  channels[1].set([0, 0, 1, -1]);
  for (let i = 9600; i < 14400; i++) channels[0][i] = Math.sin((2 * Math.PI * i) / 120);
  return {
    sampleRate: audio.OUTPUT_SAMPLE_RATE,
    numberOfChannels: 2,
    length: audio.OUTPUT_SAMPLE_RATE,
    duration: 1,
    getChannelData: (i: number) => channels[i],
  };
}

function decoder() {
  const decodeAudioData = vi.fn<() => Promise<ReturnType<typeof decoded>>>(async () => decoded());
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      constructor(_channels: number, _length: number, rate: number) {
        expect(rate).toBe(audio.OUTPUT_SAMPLE_RATE);
      }
      decodeAudioData = decodeAudioData;
    },
  );
  return decodeAudioData;
}

function recording() {
  return Object.assign(new File(['mock'], 'privat.wav', { type: 'audio/wav' }), {
    arrayBuffer: vi.fn<() => Promise<ArrayBuffer>>(async () => new ArrayBuffer(4)),
  });
}

async function loadRecording(file: File = recording()) {
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Eigene Audiodatei'), { target: { files: [file] } });
  });
}

function Portrait({ children }: { children: ReactNode }) {
  return (
    <CreatorPortrait.Provider
      value={{
        file: new File(['mock'], 'portrait.jpg'),
        sha256: 'a'.repeat(64),
        width: 512,
        height: 512,
        face: [],
      }}
    >
      {children}
    </CreatorPortrait.Provider>
  );
}

async function renderPreview(view: ReactElement) {
  const panel = render(view, {
    wrapper: ({ children }) => (
      <CreatorPreview.Provider value={true}>
        <Portrait>{children}</Portrait>
      </CreatorPreview.Provider>
    ),
  });
  await click('Windows-Stimmen prüfen');
  return panel;
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('NEXT_PUBLIC_MASTER_PREVIEW', 'lam');
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { headers: { 'x-master-voice': 'sarah' } })),
  );
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.removeItem(speechKey);
  localStorage.removeItem(speechStorageKey('test-a'));
  frames.clear();
});

describe('Creator · Sprechtest', () => {
  it('isolates the mouth atlas while both sides share the Master articulation profile and one voice track', async () => {
    const { speech } = fixture();
    storeSpeechModel(active);
    const mouth = {
      tuning: defaultTuning,
      model: {
        subject: 'project-target',
        reference: 'a'.repeat(64),
        photos: 1,
        frames: 2,
        scale: [1, 1, 1, 1, 1],
        anchors: [[0, 0.1, -0.1, 0.2, 0.6]],
        rgba: new Uint8Array(96 * 64 * 4),
      },
    };
    const { rerender } = await renderPreview(
      <SpeechTest profile={neutral} mouth={mouth} close={close} />,
    );
    const left = screen.getByTestId('head-Standardmund');
    const right = screen.getByTestId('head-Mundmodell');
    expect(left).toHaveAttribute('data-mouth', 'standard');
    expect(right).toHaveAttribute('data-mouth', 'atlas');
    for (const head of [left, right]) expect(head).toHaveTextContent(active.enabled.join(','));
    await click('Sprechen');
    expect(speech).toHaveBeenCalledTimes(1);
    expect(frames.get('Mundmodell')?.pcm).toBeDefined();
    expect(frames.get('Standardmund')?.pcm).toBe(frames.get('Mundmodell')?.pcm);
    rerender(<SpeechTest profile={neutral} mouth={null} close={close} />);
    expect(screen.queryByTestId('head-Mundmodell')).not.toBeInTheDocument();
    expect(button('Wiederholen')).toBeEnabled();
  });
  it('auditions an imported model in a shuffled blind test, locks voting and records only an explicit subjective result', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const { speech, play } = fixture();
    storeSpeechModel(active);
    const saved = localStorage.getItem(speechKey);
    await renderPreview(
      <SpeechTest candidate={candidate} profile={neutral} imported close={close} />,
    );
    expect(screen.getByTestId('head-Import')).toHaveTextContent(candidate.enabled.join(','));
    choose('Vergleichsprofil links', 'master');
    await click('Blindtest');
    expect(speech).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Vergleichsprofil links')).not.toBeInTheDocument();
    expect(screen.getByTestId('head-A')).toHaveTextContent(candidate.enabled.join(','));
    expect(screen.getByTestId('head-B')).toHaveTextContent(active.enabled.join(','));
    expect(button('A')).toBeDisabled();
    expect(screen.getByLabelText('Testsatz')).toBeDisabled();
    await click('Sprechen');
    expect(play).toHaveBeenCalledOnce();
    expect(button('A')).toBeDisabled();
    act(() => play.mock.calls[0][2]());
    choose('Notiz zum Blindtest', 'A ist ruhiger');
    await click('A');
    expect(screen.getByText('A: Import · B: Master-Profil · Urteil: A')).toBeVisible();
    expect(speech).toHaveBeenCalledOnce();
    expect(speech.mock.calls[0][1]).not.toContain('ruhiger');
    expect(localStorage.getItem(speechKey)).toBe(saved);
    fireEvent.click(screen.getByText(/Blindtest-Protokoll/));
    expect(screen.getByText('A ist ruhiger')).toBeVisible();
    expect(screen.getByText(/Import: 1 · Master-Profil: 0/)).toBeVisible();
    vi.mocked(Math.random).mockReturnValue(0.9);
    await click('Neu mischen');
    expect(screen.getByTestId('head-A')).toHaveTextContent(active.enabled.join(','));
    expect(button('B')).toBeDisabled();
    expect(screen.getByLabelText('Notiz zum Blindtest')).toHaveValue('');
    await click('Wiederholen');
    act(() => play.mock.calls[1][2]());
    await click('Gleichwertig');
    expect(screen.getByText(/Import: 1 · Master-Profil: 0 · Gleichwertig: 1/)).toBeVisible();
    await click('Protokoll leeren');
    expect(screen.getByText('A ist ruhiger')).toBeVisible();
    await click('Alle Urteile löschen');
    expect(screen.queryByText(/Blindtest-Protokoll/)).not.toBeInTheDocument();
  });

  it('uses the original analysis context, clock and source marks on both avatars even for a short excerpt', async () => {
    const { pcm, marks, speech, play } = fixture();
    await renderPreview(<SpeechTest candidate={candidate} profile={neutral} close={close} />);
    await click('Sprechen');
    act(() => play.mock.calls[0][2]());
    choose('Lautstelle', '0');
    choose('Kontext vor und nach Lautstelle', '200');
    expect(screen.getByText('Ausschnitt 0,20 s – 0,70 s · 0,50 s')).toBeVisible();
    await click('Wiederholen');
    expect(speech).toHaveBeenCalledOnce();
    expect(play.mock.calls[1][1]).toHaveLength(12000);
    expect(play.mock.calls[1][1][0]).toBe(0);
    expect(pcm[4800]).toBe(650);
    const frame = frames.get('Standard');
    expect(frames.get('Trainiert')).toBe(frame);
    expect(frame?.pcm).toBe(pcm);
    expect(frame?.marks).toBe(marks);
    expect(frame?.origin).toBeCloseTo(2.8);
    act(() => play.mock.calls[1][2]());
    choose('Lautstelle', '-1');
    await click('Wiederholen');
    expect(play.mock.calls[2][1]).toBe(pcm);
    expect(play.mock.calls[2][4]).toBe(marks);
    expect(frames.get('Trainiert')?.origin).toBe(3);
  });

  it('uses only valid marks, bounds edge selections and does not fade natural ends', () => {
    const { pcm, marks } = fixture();
    const sample = { line: 'synthetic', voice: 'de' as const, pcm, marks };
    expect(cues(sample)).toEqual([
      { index: 0, label: '0,40 s · M/B/P' },
      { index: 1, label: '0,93 s · F/V' },
    ]);
    const end = excerpt(sample, 1, 200);
    expect(end.end).toBe(pcm.length);
    expect(end.pcm.at(-1)).toBe(650);
    expect(excerpt(sample, 2, 200).pcm).toBe(pcm);
    expect(excerpt(sample, 3, 200).pcm).toBe(pcm);
    expect(excerpt(sample, -1, 200).pcm).toBe(pcm);
  });
  it('repeats only after explicit play, reuses samples, and cancels pending repeats on stop or unmount', async () => {
    vi.useFakeTimers();
    const { speech, play, pcm, marks } = fixture();
    const { unmount } = await renderPreview(
      <SpeechTest candidate={candidate} profile={neutral} close={close} />,
    );
    choose('Durchgänge', '3');
    choose('Pause zwischen Durchgängen', '1500');
    await click('Blindtest');
    expect(play).not.toHaveBeenCalled();
    await click('Sprechen');
    act(() => play.mock.calls[0][2]());
    expect(screen.getByText('Durchgang 1 von 3 · Pause')).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1499);
    });
    expect(play).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(play).toHaveBeenCalledTimes(2);
    expect(play.mock.calls[1][1]).toBe(pcm);
    expect(play.mock.calls[1][4]).toBe(marks);
    act(() => play.mock.calls[1][2]());
    await click('Stoppen');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(play).toHaveBeenCalledTimes(2);
    expect(button('B')).toBeDisabled();
    await click('Wiederholen');
    act(() => play.mock.calls[2][2]());
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(speech).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledTimes(3);
  });

  it('distinguishes real Windows voices, translates presets and keys the cache by voice even with identical text', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    );
    const { speech, play, pcm } = fixture();
    await renderPreview(<SpeechTest profile={neutral} close={close} />);
    expect(screen.queryByRole('button', { name: 'Blindtest' })).not.toBeInTheDocument();
    choose('Lokale Stimme', 'en');
    expect(screen.getByLabelText('Sprechtest mit Zira')).toHaveValue(
      'Mum packed a big blue bag with plums, bread and apples.',
    );
    expect(speech).not.toHaveBeenCalled();
    choose('Sprechtest mit Zira', 'Test');
    await click('Sprechen');
    expect(speech.mock.calls[0].slice(0, 2)).toEqual(['en', 'Test']);
    act(() => play.mock.calls[0][2]());
    choose('Lokale Stimme', 'de');
    expect(screen.queryByLabelText('Lautstelle')).not.toBeInTheDocument();
    speech.mockResolvedValueOnce({ pcm, marks: [] });
    await click('Sprechen');
    expect(speech.mock.calls[1].slice(0, 2)).toEqual(['de', 'Test']);
    expect(screen.getByText(/Keine Lautmarken/)).toBeVisible();
    expect(screen.queryByLabelText('Lautstelle')).not.toBeInTheDocument();
    act(() => play.mock.calls[1][2]());
    choose('Lokale Stimme', 'sarah');
    speech.mockRejectedValueOnce(Error('unavailable'));
    await click('Sprechen');
    expect(screen.getByRole('alert')).toHaveTextContent(/Sarah ist nicht verfügbar/);
    expect(button('Sprechen')).toBeEnabled();
  });

  it('invalidates an unfinished judgment when active profile or corrections change', async () => {
    const { play, cancel } = fixture();
    storeSpeechModel(active);
    const { rerender } = await renderPreview(
      <SpeechTest candidate={candidate} profile={neutral} close={close} />,
    );
    choose('Vergleichsprofil links', 'master');
    await click('Blindtest');
    await click('Sprechen');
    act(() => play.mock.calls[0][2]());
    expect(button('B')).toBeEnabled();
    act(() => storeSpeechModel());
    expect(button('Blindtest')).toBeEnabled();
    expect(screen.queryByLabelText('Notiz zum Blindtest')).not.toBeInTheDocument();
    await click('Blindtest');
    await click('Wiederholen');
    rerender(<SpeechTest candidate={candidate} profile={{ ...neutral, jaw: 2 }} close={close} />);
    expect(cancel).toHaveBeenCalled();
    act(() => play.mock.calls[1][2]());
    expect(screen.queryByLabelText('Notiz zum Blindtest')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Korrekturen geändert/);
  });

  it('switches an unavailable voice explicitly without revealing sides or refetching after audio-only failure', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const { speech, play } = fixture();
    speech.mockRejectedValueOnce(Error('voice unavailable'));
    await renderPreview(
      <SpeechTest imported candidate={candidate} profile={neutral} close={close} />,
    );
    choose('Lokale Stimme', 'en');
    await click('Blindtest');
    await click('Sprechen');
    expect(screen.getByRole('alert')).toHaveTextContent('Zira ist nicht verfügbar');
    expect(screen.queryByTestId('head-Import')).not.toBeInTheDocument();
    expect(button('A')).toBeDisabled();
    await click('Zu Sarah wechseln');
    expect(speech).toHaveBeenCalledOnce();
    expect(play).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Lokale Stimme')).toHaveValue('sarah');
    expect(screen.getByTestId('head-A')).toHaveTextContent(candidate.enabled.join(','));
    await click('Sprechen');
    expect(speech).toHaveBeenCalledTimes(2);
    act(() => play.mock.calls[0][3]());
    expect(screen.getByRole('alert')).toHaveTextContent('Audioausgabe');
    expect(screen.queryByRole('button', { name: 'Zu Hedda wechseln' })).not.toBeInTheDocument();
    expect(button('B')).toBeDisabled();
    await click('Wiederholen');
    act(() => play.mock.calls[0][2]());
    expect(button('B')).toBeDisabled();
    expect(speech).toHaveBeenCalledTimes(2);
    expect(play.mock.calls[1][1]).toBe(play.mock.calls[0][1]);
    act(() => play.mock.calls[1][2]());
    expect(button('A')).toBeEnabled();
    expect(screen.queryByTestId('head-Import')).not.toBeInTheDocument();
    await click('A');
    expect(screen.getByTestId('head-Import')).toBeVisible();
  });

  it('aborts an in-flight import utterance on close even when the response arrives late', async () => {
    const { speech, play, pcm, marks, cancel } = fixture();
    let finish!: () => void;
    speech.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ pcm, marks });
        }),
    );
    const onClose = vi.fn<() => void>();
    await renderPreview(
      <SpeechTest imported candidate={candidate} profile={neutral} close={onClose} />,
    );
    await click('Blindtest');
    await click('Sprechen');
    await click('← Importtest schließen');
    expect(onClose).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalled();
    expect(speech.mock.calls[0][2].aborted).toBe(true);
    await act(async () => {
      finish();
    });
    expect(play).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('interrupts hidden blind tests and requires a complete visible replay on the same samples', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { speech, play, cancel } = fixture();
    await renderPreview(<SpeechTest candidate={candidate} profile={neutral} close={close} />);
    await click('Blindtest');
    await click('Sprechen');
    hidden.mockReturnValue(true);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(cancel).toHaveBeenCalled();
    act(() => play.mock.calls[0][2]());
    expect(button('A')).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/unterbrochen/);
    hidden.mockReturnValue(false);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(play).toHaveBeenCalledOnce();
    await click('Wiederholen');
    expect(speech).toHaveBeenCalledOnce();
    act(() => play.mock.calls[1][2]());
    expect(button('A')).toBeEnabled();
  });

  it.each(['Macintosh', 'X11; Linux x86_64', 'Windows NT 10.0'])(
    'shares one local recording without network or voice requests on %s',
    async (ua) => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
      if (ua.startsWith('Windows')) vi.stubEnv('NODE_ENV', 'production');
      const { speech, play } = fixture();
      const decode = decoder();
      const download = vi
        .spyOn(project, 'download')
        .mockReturnValue({ href: '', name: '', requested: true, release: close });
      render(<SpeechTest imported candidate={candidate} profile={neutral} close={close} />, {
        wrapper: Portrait,
      });
      expect(screen.queryByLabelText('Lokale Stimme')).not.toBeInTheDocument();
      expect(screen.queryByText('Windows-Stimmen prüfen')).not.toBeInTheDocument();
      expect(screen.queryByText('Sprechen')).not.toBeInTheDocument();
      expect(button('Abspielen')).toBeDisabled();
      expect(button('Blindtest')).toBeDisabled();
      await loadRecording();
      expect(play).not.toHaveBeenCalled();
      await click('Abspielen');
      const pcm = play.mock.calls[0][1];
      expect(pcm.slice(0, 4)).toEqual(new Int16Array([16384, -16383, 32767, -32767]));
      expect(frames.get('Import')?.pcm).toBe(pcm);
      expect(frames.get('Standard')).toBe(frames.get('Import'));
      expect(frames.get('Import')?.marks).toEqual([]);
      expect(frames.get('Import')?.localText).toBeUndefined();
      const pose = articulationSampler({ pcm, marks: [] });
      expect(pose(0.5, 'neutral')[0]).toBeGreaterThan(pose(0.8, 'neutral')[0]);
      act(() => play.mock.calls[0][2]());
      await click('Blindtest');
      expect(screen.getByLabelText('Eigene Audiodatei')).toBeDisabled();
      await click('Abspielen');
      expect(button('B')).toBeDisabled();
      expect(play.mock.calls[1][1]).toBe(pcm);
      expect(frames.get('A')?.pcm).toBe(pcm);
      expect(frames.get('B')).toBe(frames.get('A'));
      act(() => play.mock.calls[1][2]());
      await click('B');
      fireEvent.click(screen.getByText(/Blindtest-Protokoll · 1 Urteil/));
      await click('Als JSON exportieren');
      const raw = await download.mock.calls[0][0].text();
      expect(raw).not.toMatch(/privat|pcm|Sarah/);
      expect(restoreProtocol(JSON.parse(raw))[0].source).toContain('Lokale Audiodatei · 1,00 s');
      expect(decode).toHaveBeenCalledOnce();
      expect(speech).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('probes Windows voices with the Creator capability even without LAM assets', async () => {
    vi.stubEnv('NEXT_PUBLIC_MASTER_PREVIEW', '');
    const { speech } = fixture();
    await renderPreview(<SpeechTest profile={neutral} close={close} />);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      '/__rust/master-preview/voice-sarah',
      expect.objectContaining({ method: 'HEAD' }),
    );
    expect(speech).not.toHaveBeenCalled();
  });

  it('keeps local audio but offers no voice probe without the gateway capability', () => {
    fixture();
    render(<SpeechTest profile={neutral} close={close} />, { wrapper: Portrait });
    expect(screen.queryByText('Windows-Stimmen prüfen')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Eigene Audiodatei')).toBeEnabled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not mount a hybrid renderer or probe voices without a portrait', () => {
    fixture();
    render(<SpeechTest profile={neutral} close={close} />);
    expect(screen.getByText(/zuerst ein Porträt/)).toBeVisible();
    expect(screen.queryByTestId('head-Standard')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Eigene Audiodatei')).toBeDisabled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps file playback available on a missing dev route and hides unconfirmed Sarah', async () => {
    const { speech } = fixture();
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }));
    await renderPreview(<SpeechTest profile={neutral} close={close} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Windows-Vorschau nicht verfügbar');
    expect(screen.getByLabelText('Eigene Audiodatei')).toBeEnabled();
    expect(screen.queryByLabelText('Lokale Stimme')).not.toBeInTheDocument();
    vi.mocked(fetch).mockResolvedValue(
      new Response(null, { headers: { 'content-type': 'application/json' } }),
    );
    await click('Windows-Stimmen prüfen');
    expect(screen.getByLabelText('Lokale Stimme')).toHaveValue('de');
    expect(screen.queryByText('Sarah · DE')).not.toBeInTheDocument();
    await click('Eigene Audiodatei');
    expect(screen.getByLabelText('Eigene Audiodatei')).toBeEnabled();
    expect(speech).not.toHaveBeenCalled();
    expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'HEAD')).toBe(
      true,
    );
  });

  it('rejects empty, oversized, too long, silent and undecodable audio', async () => {
    fixture();
    const decode = decoder();
    render(<SpeechTest profile={neutral} close={close} />, { wrapper: Portrait });
    await loadRecording(new File([], 'empty.wav'));
    expect(screen.getByRole('alert')).toHaveTextContent('leer');
    const large = recording();
    Object.defineProperty(large, 'size', { value: 12 * 1024 * 1024 + 1 });
    await loadRecording(large);
    expect(large.arrayBuffer).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('12 MB');
    expect(decode).not.toHaveBeenCalled();
    decode.mockResolvedValueOnce({ ...decoded(), duration: 31 });
    await loadRecording();
    expect(screen.getByRole('alert')).toHaveTextContent('30 Sekunden');
    decode.mockResolvedValueOnce({
      ...decoded(),
      getChannelData: () => new Float32Array(audio.OUTPUT_SAMPLE_RATE),
    });
    await loadRecording();
    expect(screen.getByRole('alert')).toHaveTextContent('Stille');
    decode.mockRejectedValueOnce(Error('unsupported codec'));
    await loadRecording();
    expect(screen.getByRole('alert')).toHaveTextContent('WAV');
    expect(button('Abspielen')).toBeDisabled();
    await loadRecording();
    expect(button('Abspielen')).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('ignores a late decode after cancellation and drops audio on scope change', async () => {
    const { play } = fixture();
    const decode = decoder();
    let rejectLate!: (error: Error) => void;
    decode.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectLate = reject;
      }),
    );
    const { rerender } = render(scopedView(true), { wrapper: Portrait });
    await loadRecording();
    await click('Abbrechen');
    expect(button('Abspielen')).toBeDisabled();
    await loadRecording();
    await act(async () => rejectLate(Error('late')));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(button('Abspielen')).toBeEnabled();
    rerender(scopedView(true, 'test-b'));
    expect(button('Abspielen')).toBeDisabled();
    expect(play).not.toHaveBeenCalled();
  });
  it('explains unavailable browser audio before sending the sentence to the gateway', async () => {
    const { speech, prepare } = fixture();
    prepare.mockRejectedValueOnce(Error('No AudioContext'));
    await renderPreview(<SpeechTest profile={neutral} close={close} />);
    await click('Sprechen');
    expect(screen.getByRole('alert')).toHaveTextContent(/Keine Audioausgabe.*Web-Audio/);
    expect(speech).not.toHaveBeenCalled();
    expect(button('Sprechen')).toBeEnabled();
  });

  it('uses the scoped master profile and cancels playback when leaving Creator', async () => {
    const { play, cancel, speech } = fixture();
    storeSpeechModel(active, 'test-a');
    const { rerender } = await renderPreview(scopedView(true));
    expect(screen.getByTestId('head-Master-Profil')).toHaveTextContent(active.enabled.join(','));
    act(() => storeSpeechModel(candidate));
    expect(screen.getByTestId('head-Master-Profil')).toHaveTextContent(active.enabled.join(','));
    await click('Blindtest');
    await click('Sprechen');
    rerender(scopedView(false));
    expect(cancel).toHaveBeenCalled();
    expect(speech.mock.calls[0][2].aborted).toBe(true);
    act(() => play.mock.calls[0][2]());
    rerender(scopedView(true));
    expect(button('A')).toBeDisabled();
    await click('Wiederholen');
    act(() => play.mock.calls[1][2]());
    await click('A');
    rerender(scopedView(false));
    rerender(scopedView(true));
    expect(screen.getByText(/Blindtest-Protokoll · 1 Urteil/)).toBeVisible();
    act(() => storeSpeechModel(candidate, 'test-a'));
    expect(screen.getByTestId('head-Master-Profil')).toHaveTextContent(candidate.enabled.join(','));
    expect(screen.getByText(/Blindtest-Protokoll · 1 Urteil/)).toBeVisible();
    rerender(scopedView(true, 'test-b'));
    expect(screen.queryByText(/Blindtest-Protokoll/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('head-Master-Profil')).not.toBeInTheDocument();
  });

  it('ends a pending trial when the portrait changes but retains recorded judgments', async () => {
    const { play } = fixture();
    const file = new File(['mock'], 'portrait.jpg');
    const view = (sha256: string) => (
      <CreatorPortrait.Provider value={{ file, sha256, width: 512, height: 512, face: [] }}>
        <SpeechTest profile={neutral} candidate={candidate} close={close} />
      </CreatorPortrait.Provider>
    );
    const { rerender } = await renderPreview(view('a'.repeat(64)));
    await click('Blindtest');
    await click('Sprechen');
    act(() => play.mock.calls[0][2]());
    await click('A');
    await click('Neu mischen');
    await click('Wiederholen');
    rerender(view('b'.repeat(64)));
    act(() => play.mock.calls[1][2]());
    expect(screen.queryByLabelText('Notiz zum Blindtest')).not.toBeInTheDocument();
    expect(screen.getByText(/Blindtest-Protokoll · 1 Urteil/)).toBeVisible();
  });

  it('restores a saved vote after remount without replaying or resuming the old trial', async () => {
    vi.stubGlobal('indexedDB', {});
    const write = vi.spyOn(storage, 'writeCreatorData').mockImplementation(async () => {});
    vi.spyOn(storage, 'readCreatorData').mockImplementation(async () =>
      structuredClone(write.mock.calls.at(-1)?.[2]),
    );
    const { play } = fixture();
    storeSpeechModel(active, 'test-a');
    const first = await renderPreview(scopedView(true));
    await click('Blindtest');
    await click('Sprechen');
    act(() => play.mock.calls[0][2]());
    choose('Notiz zum Blindtest', 'Gespeichert');
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
    await click('B');
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0].slice(0, 2)).toEqual(['test-a', 'speech-test']);
    first.unmount();
    await renderPreview(scopedView(true));
    fireEvent.click(await screen.findByText(/Blindtest-Protokoll · 1 Urteil/));
    expect(screen.getByText('Gespeichert')).toBeVisible();
    expect(button('Blindtest')).toBeEnabled();
    expect(play).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    await click('Protokoll leeren');
    await click('Alle Urteile löschen');
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1][2]).toBeUndefined();
  });

  it('exports separate series for identically labelled models without audio or custom text', async () => {
    const { play } = fixture();
    const download = vi
      .spyOn(project, 'download')
      .mockReturnValue({ href: '', name: '', requested: true, release: close });
    const view = (model: SpeechModel) => (
      <SpeechTest candidate={model} profile={neutral} imported close={close} />
    );
    const { rerender } = await renderPreview(view(candidate));
    choose('Sprechtest mit Sarah', 'Privater Testsatz');
    for (const [index, model] of [candidate, active].entries()) {
      rerender(view(model));
      await click('Blindtest');
      await click(index ? 'Wiederholen' : 'Sprechen');
      act(() => play.mock.calls[index][2]());
      choose('Notiz zum Blindtest', 'Notiz ' + index);
      await click('Gleichwertig');
    }
    fireEvent.click(screen.getByText(/Blindtest-Protokoll · 2 Urteile/));
    expect(screen.getAllByText(/Import: 0 · Standard: 0 · Gleichwertig: 1/)).toHaveLength(2);
    await click('Als JSON exportieren');
    const [file, name] = download.mock.calls[0];
    expect(name).toBe('Blindtest-Protokoll.json');
    expect(file.type).toBe('application/json');
    const raw = await file.text();
    expect(raw).not.toMatch(/Privater Testsatz|weights|pcm/);
    const protocol = JSON.parse(raw) as ReturnType<typeof speechProtocol>;
    const results = restoreProtocol(protocol);
    expect(results.map((entry) => entry.note)).toEqual(['Notiz 1', 'Notiz 0']);
    expect(results[0].series).not.toBe(results[1].series);
    expect(() =>
      restoreProtocol({ ...protocol, results: [{ ...results[0], series: '' }] }),
    ).toThrow(/ungültig/);
  });
});
