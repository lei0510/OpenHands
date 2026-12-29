import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDictation } from "./use-dictation";

type Handler<T = unknown> = ((event: T) => void) | null;

class MockSpeechRecognition {
  static instances: MockSpeechRecognition[] = [];

  continuous = false;

  interimResults = false;

  onresult: Handler<{
    resultIndex?: number;
    results: ArrayLike<{
      isFinal?: boolean;
      0?: { transcript: string };
    }>;
  }> = null;

  onerror: Handler<{ error: string }> = null;

  onend: Handler = null;

  started = 0;

  stopped = 0;

  aborted = 0;

  constructor() {
    MockSpeechRecognition.instances.push(this);
  }

  start() {
    this.started += 1;
  }

  stop() {
    this.stopped += 1;
  }

  abort() {
    this.aborted += 1;
  }
}

describe("useDictation", () => {
  beforeEach(() => {
    MockSpeechRecognition.instances = [];
    vi.useFakeTimers();
    (
      window as unknown as { webkitSpeechRecognition?: unknown }
    ).webkitSpeechRecognition = MockSpeechRecognition;
    (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition =
      MockSpeechRecognition;
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps listening after a silence timeout and emits everything on stop", () => {
    const onTranscript = vi.fn();
    const onError = vi.fn();
    const { result } = renderHook(() =>
      useDictation({ onTranscript, onError }),
    );

    act(() => {
      void result.current.toggle();
    });
    expect(result.current.status).toBe("recording");
    const first = MockSpeechRecognition.instances[0];
    expect(first.started).toBe(1);

    act(() => {
      first.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "你好" } }],
      });
      first.onerror?.({ error: "no-speech" });
      first.onend?.();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(result.current.status).toBe("recording");

    act(() => {
      vi.advanceTimersByTime(0);
    });
    const second = MockSpeechRecognition.instances[1];
    expect(second).toBeDefined();
    expect(second.started).toBe(1);

    act(() => {
      second.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "世界" } }],
      });
      void result.current.toggle();
    });
    expect(result.current.status).toBe("transcribing");
    expect(second.stopped).toBe(1);

    act(() => {
      second.onend?.();
    });
    expect(result.current.status).toBe("idle");
    expect(onTranscript).toHaveBeenCalledWith("你好世界");
    expect(onError).not.toHaveBeenCalled();
  });

  it("finalizes and emits transcript even if stop() never fires onend", () => {
    const onTranscript = vi.fn();
    const onError = vi.fn();
    const { result } = renderHook(() =>
      useDictation({ onTranscript, onError }),
    );

    act(() => {
      void result.current.toggle();
    });
    const recognition = MockSpeechRecognition.instances[0];
    act(() => {
      recognition.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "hello world" } }],
      });
      void result.current.toggle();
    });
    expect(result.current.status).toBe("transcribing");

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(result.current.status).toBe("idle");
    expect(onTranscript).toHaveBeenCalledWith("hello world");
    expect(recognition.aborted).toBe(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
