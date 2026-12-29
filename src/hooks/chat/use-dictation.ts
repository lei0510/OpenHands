import React from "react";
import { isDesktopShell } from "#/utils/desktop-shell";
import {
  DEFAULT_TRANSCRIPTION_MODEL,
  readTranscriptionEndpoint,
  type TranscriptionEndpoint,
} from "#/utils/transcription-endpoint-storage";

export type DictationStatus =
  "idle" | "starting" | "recording" | "transcribing";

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

// How long to wait for onend after the user clicks stop before finalizing
// anyway. Browsers can stall recognition.stop() when the speech service hangs.
const STOP_FINALIZE_TIMEOUT_MS = 1500;

// Browser speech recognition silently ends after a few seconds of silence (or
// a ~60s session cap). Not a fatal error: restart and keep listening.
const MAX_CONSECUTIVE_SPEECH_ERRORS = 3;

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

const canRecordAudio = () =>
  typeof MediaRecorder !== "undefined" &&
  !!navigator.mediaDevices?.getUserMedia;

async function transcribe(
  audio: Blob,
  endpoint: TranscriptionEndpoint,
): Promise<string> {
  // Whisper servers infer the codec from the file extension.
  const extension = audio.type.split(/[/;]/)[1] || "webm";
  const body = new FormData();
  body.append("file", audio, `dictation.${extension}`);
  body.append("model", endpoint.model || DEFAULT_TRANSCRIPTION_MODEL);

  // Without a timeout a stalled transcription request keeps the button in the
  // busy state forever.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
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
 * when set, otherwise the browser's speech recognition.
 */
export function useDictation({ onTranscript, onError }: UseDictationOptions) {
  const [status, setStatus] = React.useState<DictationStatus>("idle");
  const sessionRef = React.useRef<DictationSession | null>(null);
  const mountedRef = React.useRef(true);
  const endpoint = readTranscriptionEndpoint();
  const isSupported = endpoint.baseUrl
    ? canRecordAudio()
    : !!getSpeechRecognition();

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
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!mountedRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    let cancelled = false;

    recorder.ondataavailable = (event) => chunks.push(event.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach((track) => track.stop());
      sessionRef.current = null;
      if (cancelled) return;

      setStatus("transcribing");
      try {
        const text = await transcribe(
          new Blob(chunks, { type: recorder.mimeType }),
          target,
        );
        if (text) onTranscript(text);
      } catch (error) {
        onError(error);
      } finally {
        if (mountedRef.current) setStatus("idle");
      }
    };

    recorder.start();
    sessionRef.current = {
      stop: () => recorder.stop(),
      cancel: () => {
        cancelled = true;
        recorder.stop();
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
      const Recognition = getSpeechRecognition();
      if (endpoint.baseUrl) {
        await startRecording(endpoint);
      } else if (Recognition) {
        startSpeechRecognition(Recognition);
      }
    } catch (error) {
      setStatus("idle");
      onError(error);
    }
  };

  return { status, isSupported, toggle };
}
