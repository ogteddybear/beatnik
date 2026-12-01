import { log } from "@/shared";

export function logYouTubeStream(id: string, message: string, level?: "INFO" | "WARN" | "ERROR") {
  log({ component: "PROVIDER", name: "youtube", level, message: `youtube:${id}: ${message}` });
}

// Library errors may contain request bodies or signed URLs. Only report known
// messages and numeric protocol/status codes from those errors.
const SABR_MESSAGES = new Set([
  "No media parts or protocol updates received from server.",
  "No valid parts received from server.",
  "Received empty response from server.",
  "Cannot proceed with stream: attestation required",
  "Stream was aborted.",
  "Download aborted.",
  "Player response reload requested by server",
  "Main format is not initialized, cannot get state.",
  "No suitable formats found for download",
  "Invalid duration",
  "Video playback ustreamer config must be set before starting.",
  "Client info must be set before starting.",
  "Server ABR streaming URL not configured.",
  "Could not find the ustreamer config in the player response.",
  "This video has no SABR streaming URL.",
  "SABR ended without producing audio.",
  "SABR requested another player response reload before producing audio.",
  "This video is unavailable",
  "Interpreter javascript not available",
  "fetch failed",
]);

export function sabrErrorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const retry =
    /^(?:\[SabrStream\] )?Maximum retries \((\d+)\) exceeded while fetching segment: /.exec(
      message,
    );
  const reason = retry ? message.slice(retry[0].length) : message;
  const detail =
    sabrMessageDetail(reason) ??
    (error instanceof Error && error.name === "AbortError"
      ? "SABR request aborted"
      : "Unexpected error from the YouTube playback library");
  return retry
    ? `Maximum retries (${retry[1]}) exceeded while fetching segment: ${detail}`
    : detail;
}

function sabrMessageDetail(message: string): string | undefined {
  if (SABR_MESSAGES.has(message) || /^Stream stalled \d+ times, aborting$/.test(message))
    return message;
  const status = /^(?:Server returned|Request to [^\s]+ failed with status code) (\d{3})\b/.exec(
    message,
  );
  if (status) return `HTTP ${status[1]}`;
  const playability =
    /^Video is not playable: (ERROR|UNPLAYABLE|LOGIN_REQUIRED|AGE_CHECK_REQUIRED|LIVE_STREAM_OFFLINE|undefined)$/.exec(
      message,
    );
  if (playability) return message;
  if (message.startsWith("Unexpected content type from server:"))
    return "Unexpected SABR response content type";
  if (/^Format .*?: Missing segments: \[[\d, ]*\]/.test(message))
    return "Missing SABR media segments";
  if (
    /^Format .*?: Found duplicate segment numbers \(\d+ segments but \d+ unique numbers\)$/.test(
      message,
    )
  )
    return "Duplicate SABR media segments";
  if (message.startsWith("SABR Error:")) return "Server returned a SABR protocol error";
}

export function ytDlpErrorDetail(stderr: string): string {
  // Keep diagnostic categories from stderr without passing through extractor output.
  const error = stderr.split(/\r?\n/).findLast((line) => line.startsWith("ERROR:")) ?? "";
  if (/not made this video available in your country/i.test(error))
    return "Video unavailable in this country";
  if (/video (?:is (?:not available|unavailable)|unavailable)/i.test(error))
    return "Video unavailable";
  if (/private video|video is private/i.test(error)) return "Private video";
  if (/removed by the uploader/i.test(error)) return "Video removed by the uploader";
  const http = /HTTP Error (\d{3})\b/i.exec(error);
  if (http) return `HTTP ${http[1]}`;
  if (/sign in/i.test(error)) return "YouTube requires sign-in";
  if (/timed out/i.test(error)) return "Request timed out";
  if (/requested format is not available/i.test(error))
    return "Requested audio format is not available";
  return "Extractor did not report a recognized error";
}
