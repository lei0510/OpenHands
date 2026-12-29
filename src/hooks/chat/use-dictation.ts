import React from "react";
import { isDesktopShell } from "#/utils/desktop-shell";
import {
  DEFAULT_TRANSCRIPTION_MODEL,
  readTranscriptionEndpoint,
  type TranscriptionEndpoint,
} from "#/utils/transcription-endpoint-storage";

export type DictationStatus =
  "idle" | "starting" | "recording" | "transcribing";

// Local OpenAI-compatible transcription proxy started together with OpenHands
// (see 语音转写代理.mjs). It records WAV audio in the browser and forwards it
// to DashScope qwen3-asr-flash, which works reliably on this machine where the
// browser's built-in Web Speech online service is unreachable.
export const LOCAL_TRANSCRIPTION_ENDPOINT: TranscriptionEndpoint = {
  baseUrl: "http://127.0.0.1:8766/v1",
  apiKey: "",
  model: "qwen3-asr-flash",
};

// Web Speech API types are not in lib.dom; this is the subset we use.
interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  0?: { transcript: string };
}

interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

interface DictationSession {
  stop: () => void;
  cancel: () => void;
}

interface WavRecording {
  stop: () => Blob;
  cancel: () => void;
}

// How long to wait for onend after the user clicks stop before finalizing
// anyway. Browsers can stall recognition.stop() when the speech service hangs.
const STOP_FINALIZE_TIMEOUT_MS = 1500;

// Browser speech recognition silently ends after a few seconds of silence (or
// a ~60s session cap). Not a fatal error: restart and keep listening.
const MAX_CONSECUTIVE_SPEECH_ERRORS = 3;

const TARGET_SAMPLE_RATE = 16000;

export function formatDictationTranscript(parts: string[]): string {
  let result = "";
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    if (!result) {
      result = part;
      continue;
    }
    // Put a space between two Latin/digit boundaries (English phrases), but
    // join Chinese text directly so it does not get artificial spaces.
    const needsSpace = /[A-Za-z0-9]$/.test(result) && /^[A-Za-z0-9]/.test(part);
    result = needsSpace ? `${result} ${part}` : `${result}${part}`;
  }
  return result;
}

function getSpeechRecognition(): SpeechRecognitionConstructor | undefined {
  // Electron exposes the Web Speech API without Google's speech service
  // behind it, so recognition there always fails with a "network" error.
  if (typeof window === "undefined" || isDesktopShell()) return undefined;
  const speechWindow = window as Window & {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
}

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | undefined {
  if (typeof window === "undefined") return undefined;
  const audioWindow = window as Window & {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return audioWindow.AudioContext ?? audioWindow.webkitAudioContext;
}

const canRecordAudio = () =>
  !!navigator.mediaDevices?.getUserMedia && !!getAudioContextCtor();

/** Concatenate the PCM chunks captured by the ScriptProcessorNode. */
function mergeChunks(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/** Linear-interpolation resample so the WAV can be kept small (16 kHz mono). */
export function resampleTo16k(
  samples: Float32Array,
  inputRate: number,
  targetRate = TARGET_SAMPLE_RATE,
): Float32Array {
  if (inputRate === targetRate) return samples;
  const ratio = inputRate / targetRate;
  const length = Math.max(1, Math.round(samples.length / ratio));
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const position = i * ratio;
    const lower = Math.floor(position);
    const fraction = position - lower;
    const s0 = samples[lower] ?? 0;
    const s1 = samples[Math.min(lower + 1, samples.length - 1)] ?? s0;
    output[i] = s0 + (s1 - s0) * fraction;
  }
  return output;
}

/** Encode mono float samples as a 16-bit PCM WAV blob. */
export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };
  writeString(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1, offset += 2) {
    const sample = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/**
 * Capture microphone audio continuously with Web Audio and return a handle
 * that produces a WAV blob when the user clicks Stop. Unlike Web Speech this
 * never auto-stops on silence and never calls an online browser service.
 */
async function startWavRecording(): Promise<WavRecording> {
  const AudioCtx = getAudioContextCtor();
  if (!AudioCtx) throw new Error("AudioContext is not available");
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
    },
  });
  const audioContext = new AudioCtx();
  if (audioContext.state === "suspended") {
    try {
      await audioContext.resume();
    } catch {
      // Ignore resume failures; capture will still work if the context runs.
    }
  }
  const source = audioContext.createMediaStreamSource(stream);
  const processor = audioContext.createScriptProcessor(4096, 1, 1);
  // ScriptProcessor must be connected to the destination to keep firing, but
  // route it through a zero-gain node so the microphone is not played back.
  const silentGain = audioContext.createGain();
  silentGain.gain.value = 0;
  const chunks: Float32Array[] = [];
  let active = true;

  processor.onaudioprocess = (event) => {
    if (!active) return;
    chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
  };
  source.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(audioContext.destination);

  const cleanup = () => {
    active = false;
    try {
      processor.onaudioprocess = null;
      source.disconnect();
      processor.disconnect();
      silentGain.disconnect();
    } catch {
      // Best-effort cleanup only.
    }
    stream.getTracks().forEach((track) => track.stop());
    void audioContext.close().catch(() => {});
  };

  return {
    stop: () => {
      const sampleRate = audioContext.sampleRate;
      cleanup();
      const merged = mergeChunks(chunks);
      const resampled = resampleTo16k(merged, sampleRate);
      return encodeWav(resampled, TARGET_SAMPLE_RATE);
    },
    cancel: cleanup,
  };
}

async function transcribe(
  audio: Blob,
  endpoint: TranscriptionEndpoint,
): Promise<string> {
  // Whisper servers infer the codec from the file extension.
  const extension = audio.type.split(/[/;]/)[1] || "wav";
  const body = new FormData();
  body.append("file", audio, `dictation.${extension}`);
  body.append("model", endpoint.model || DEFAULT_TRANSCRIPTION_MODEL);

  // Without a timeout a stalled transcription request keeps the button in the
  // busy state forever.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  let response: Response;
  try {
    response = await fetch(
      `${endpoint.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`,
      {
        method: "POST",
        headers: endpoint.apiKey
          ? { Authorization: `Bearer ${endpoint.apiKey}` }
          : undefined,
        body,
        signal: controller.signal,
      },
    );
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new Error(`Transcription failed with status ${response.status}`);
  }
  const { text } = await response.json();
  return typeof text === "string" ? text.trim() : "";
}

interface UseDictationOptions {
  onTranscript: (text: string) => void;
  onError: (error: unknown) => void;
}

/**
 * Push-to-toggle dictation. Uses the configured OpenAI-compatible endpoint
 * when set, otherwise the bundled local transcription proxy; falls back to
 * browser speech recognition only when audio recording is unavailable.
 */
export function useDictation({ onTranscript, onError }: UseDictationOptions) {
  const [status, setStatus] = React.useState<DictationStatus>("idle");
  const sessionRef = React.useRef<DictationSession | null>(null);
  const mountedRef = React.useRef(true);
  const configuredEndpoint = readTranscriptionEndpoint();
  const endpoint = configuredEndpoint.baseUrl
    ? configuredEndpoint
    : LOCAL_TRANSCRIPTION_ENDPOINT;
  const isSupported = canRecordAudio() || !!getSpeechRecognition();

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionRef.current?.cancel();
    };
  }, []);

  const startSpeechRecognition = (
    Recognition: SpeechRecognitionConstructor,
  ) => {
    let transcriptParts: string[] = [];
    let cancelled = false;
    let finalized = false;
    let stopRequested = false;
    let consecutiveErrors = 0;
    let activeRecognition: SpeechRecognitionLike | null = null;
    let finalizeTimer: number | null = null;
    let restartTimer: number | null = null;

    const clearTimers = () => {
      if (finalizeTimer !== null) {
        window.clearTimeout(finalizeTimer);
        finalizeTimer = null;
      }
      if (restartTimer !== null) {
        window.clearTimeout(restartTimer);
        restartTimer = null;
      }
    };

    const finish = (error?: unknown) => {
      if (finalized) return;
      finalized = true;
      clearTimers();
      activeRecognition = null;
      sessionRef.current = null;
      if (!cancelled && mountedRef.current) {
        const text = formatDictationTranscript(transcriptParts);
        if (text) onTranscript(text);
        if (error) onError(error);
      }
      if (mountedRef.current) setStatus("idle");
    };

    const startInstance = () => {
      if (finalized || cancelled || stopRequested) return;
      const recognition = new Recognition();
      activeRecognition = recognition;
      recognition.continuous = true;
      recognition.interimResults = false;
      let lastFinalIndex = 0;

      recognition.onresult = (event) => {
        consecutiveErrors = 0;
        const results = event.results;
        const from = Math.max(event.resultIndex ?? 0, lastFinalIndex);
        for (let i = from; i < results.length; i += 1) {
          const result = results[i];
          if (!result) continue;
          if (result.isFinal === false) continue;
          const text = result[0]?.transcript;
          if (text) transcriptParts = [...transcriptParts, text];
          lastFinalIndex = i + 1;
        }
      };

      recognition.onerror = (event) => {
        const error = event.error;
        if (error === "aborted") return;
        // Silence timeout / no speech detected: not an error. onend fires next
        // and restarts recognition so the session keeps listening.
        if (error === "no-speech") return;
        if (
          error === "not-allowed" ||
          error === "service-not-allowed" ||
          error === "audio-capture"
        ) {
          finish(new Error(error));
          return;
        }
        // network / service failures: retry a few times, then surface the error.
        consecutiveErrors += 1;
        if (consecutiveErrors > MAX_CONSECUTIVE_SPEECH_ERRORS) {
          finish(new Error(error));
        }
      };

      recognition.onend = () => {
        if (finalized) return;
        activeRecognition = null;
        if (stopRequested || cancelled) {
          finish();
          return;
        }
        // The browser ended recognition on its own (silence timeout, session
        // length cap or a transient error). Keep listening until the user
        // clicks Stop.
        const delay = consecutiveErrors > 0 ? 400 : 0;
        restartTimer = window.setTimeout(() => {
          restartTimer = null;
          try {
            startInstance();
          } catch (error) {
            finish(error);
          }
        }, delay);
      };

      try {
        recognition.start();
      } catch (error) {
        finish(error);
      }
    };

    const stop = () => {
      if (finalized) return;
      stopRequested = true;
      setStatus("transcribing");
      // Do not rely solely on onend: finalize after a short fallback timeout.
      finalizeTimer = window.setTimeout(() => {
        try {
          activeRecognition?.abort();
        } catch {
          // Ignore abort errors; we finalize below.
        }
        finish();
      }, STOP_FINALIZE_TIMEOUT_MS);
      try {
        activeRecognition?.stop();
      } catch {
        finish();
      }
    };

    const cancel = () => {
      cancelled = true;
      clearTimers();
      try {
        activeRecognition?.abort();
      } catch {
        // Ignore abort errors while unmounting.
      }
      finish();
    };

    sessionRef.current = { stop, cancel };
    setStatus("recording");
    startInstance();
  };

  const startRecording = async (target: TranscriptionEndpoint) => {
    // Enter "starting" before the permission prompt so further clicks are
    // ignored instead of opening a second, untracked stream.
    setStatus("starting");
    const recording = await startWavRecording();
    if (!mountedRef.current) {
      recording.cancel();
      return;
    }
    let cancelled = false;

    sessionRef.current = {
      stop: () => {
        sessionRef.current = null;
        if (cancelled) return;
        let audio: Blob;
        try {
          audio = recording.stop();
        } catch (error) {
          if (mountedRef.current) setStatus("idle");
          onError(error);
          return;
        }
        // Header-only WAV: user clicked stop before any audio was captured.
        if (audio.size <= 44) {
          if (mountedRef.current) setStatus("idle");
          return;
        }
        setStatus("transcribing");
        void (async () => {
          try {
            const text = await transcribe(audio, target);
            if (!cancelled && mountedRef.current && text) onTranscript(text);
          } catch (error) {
            if (!cancelled && mountedRef.current) onError(error);
          } finally {
            if (mountedRef.current) setStatus("idle");
          }
        })();
      },
      cancel: () => {
        cancelled = true;
        recording.cancel();
      },
    };
    setStatus("recording");
  };

  const toggle = async () => {
    if (sessionRef.current) {
      sessionRef.current.stop();
      return;
    }
    if (status !== "idle") return;

    try {
      if (canRecordAudio()) {
        await startRecording(endpoint);
        return;
      }
      const Recognition = getSpeechRecognition();
      if (Recognition) startSpeechRecognition(Recognition);
    } catch (error) {
      sessionRef.current = null;
      setStatus("idle");
      onError(error);
    }
  };

  return { status, isSupported, toggle };
}
