import React from "react";
import { Loader2, Mic, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { I18nKey } from "#/i18n/declaration";
import {
  LOCAL_TRANSCRIPTION_ENDPOINT,
  useDictation,
  type DictationStatus,
} from "#/hooks/chat/use-dictation";
import { readTranscriptionEndpoint } from "#/utils/transcription-endpoint-storage";
import { displayErrorToast } from "#/utils/custom-toast-handlers";
import { chatInputIconButtonClassName } from "#/utils/form-control-classes";
import { cn } from "#/utils/utils";

const STATUS_ICONS: Record<DictationStatus, typeof Mic> = {
  idle: Mic,
  starting: Loader2,
  recording: Square,
  transcribing: Loader2,
};

// getUserMedia rejects with NotAllowedError; speech recognition reports
// "not-allowed", which useDictation passes on as an error message.
const isMicrophoneDenied = (error: unknown) =>
  (error instanceof DOMException && error.name === "NotAllowedError") ||
  (error instanceof Error && error.message === "not-allowed");

interface DictationUsageSummary {
  totalCostYuan: number;
  totalRequests: number;
  totalAudioSeconds: number;
}

/**
 * Polls the bundled local transcription proxy for cumulative voice-input cost
 * so the chat input can show how much dictation has spent in real time.
 */
function useDictationUsage(enabled: boolean): DictationUsageSummary | null {
  const [usage, setUsage] = React.useState<DictationUsageSummary | null>(null);

  React.useEffect(() => {
    if (!enabled) return undefined;
    const baseUrl = LOCAL_TRANSCRIPTION_ENDPOINT.baseUrl.replace(
      /\/v1\/?$/,
      "",
    );
    let active = true;
    const refresh = async () => {
      try {
        const response = await fetch(`${baseUrl}/usage`, {
          cache: "no-store",
        });
        if (!response.ok) return;
        const data = await response.json();
        if (
          active &&
          typeof data?.totalCostYuan === "number" &&
          typeof data?.totalRequests === "number"
        ) {
          setUsage({
            totalCostYuan: data.totalCostYuan,
            totalRequests: data.totalRequests,
            totalAudioSeconds: Number(data.totalAudioSeconds) || 0,
          });
        }
      } catch {
        // Local proxy not running or temporarily busy; keep the last value.
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [enabled]);

  return usage;
}

export interface ChatDictationButtonProps {
  onTranscript: (text: string) => void;
  disabled?: boolean;
}

export function ChatDictationButton({
  onTranscript,
  disabled = false,
}: ChatDictationButtonProps) {
  const { t } = useTranslation("openhands");
  const { status, isSupported, toggle } = useDictation({
    onTranscript,
    onError: (error) =>
      displayErrorToast(
        t(
          isMicrophoneDenied(error)
            ? I18nKey.CHAT_INTERFACE$DICTATION_MICROPHONE_DENIED
            : I18nKey.CHAT_INTERFACE$DICTATION_FAILED,
        ),
      ),
  });
  const usingLocalProxy = !readTranscriptionEndpoint().baseUrl;
  const usage = useDictationUsage(usingLocalProxy && isSupported);

  if (!isSupported) return null;

  const isRecording = status === "recording";
  const isBusy = status === "starting" || status === "transcribing";
  // Stopping stays possible even if the text field turned read-only.
  const isDisabled = !isRecording && (disabled || status !== "idle");
  const Icon = STATUS_ICONS[status];
  const costLabel =
    usage && usage.totalRequests > 0
      ? `¥${usage.totalCostYuan.toFixed(4)}`
      : null;

  return (
    <>
      {costLabel ? (
        <span
          data-testid="chat-dictation-cost"
          className="shrink-0 select-none px-0.5 text-2xs tabular-nums text-text-subtle"
          title={`语音转写累计：¥${usage?.totalCostYuan.toFixed(6)}（${usage?.totalRequests} 次，${Number(usage?.totalAudioSeconds || 0).toFixed(1)} 秒）`}
        >
          {costLabel}
        </span>
      ) : null}
      <button
        type="button"
        className={cn(
          chatInputIconButtonClassName,
          "shrink-0 size-7",
          isRecording && "text-danger",
          isDisabled && "cursor-not-allowed text-text-subtle",
        )}
        aria-label={t(
          isRecording
            ? I18nKey.CHAT_INTERFACE$STOP_DICTATION
            : I18nKey.CHAT_INTERFACE$START_DICTATION,
        )}
        aria-pressed={isRecording}
        aria-busy={isBusy}
        data-testid="chat-dictation-button"
        onClick={toggle}
        disabled={isDisabled}
      >
        <Icon
          className={cn("size-4", isBusy && "animate-spin")}
          fill={isRecording ? "currentColor" : "none"}
          aria-hidden
        />
      </button>
    </>
  );
}
