// adapted from https://github.com/balumohan-azure/YouTube.js/blob/1daf18860eeb040591f168e524e9731f2e980e7e/examples/download/index.ts
// and https://github.com/LuanRT/BgUtils/blob/main/examples/index.ts
import type { ReloadPlaybackContext } from "googlevideo/protos";
import { type SabrPlaybackOptions, SabrStream } from "googlevideo/sabr-stream";
import { buildSabrFormat } from "googlevideo/utils";
import { once } from "node:events";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { Constants, type Innertube } from "youtubei.js";

import { getWebPoMinter } from "./minter";

export async function createSabrStream(
  innertube: Innertube,
  videoId: string,
  options: SabrPlaybackOptions,
) {
  const info = await innertube.getBasicInfo(videoId);
  checkPlayability(info);
  const minter = await getWebPoMinter();
  const contentPoToken = await minter.mintAsWebsafeString(videoId);
  const attempt = await startSabrAudio(innertube, info, contentPoToken, options);
  if ("audio" in attempt) return attempt.audio;

  // getBasicInfo cannot pass a reload context. Use the same session's player
  // endpoint and start a fresh SABR session before any bytes reach the consumer.
  const reloaded = await innertube.actions.execute("/player", {
    parse: true,
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
    playbackContext: {
      contentPlaybackContext: {
        vis: 0,
        splay: false,
        lactMilliseconds: "-1",
        signatureTimestamp: innertube.session.player?.signature_timestamp,
      },
      reloadPlaybackContext: attempt.reloadContext,
    },
  });
  checkPlayability(reloaded);
  const retry = await startSabrAudio(innertube, reloaded, contentPoToken, options);
  if ("audio" in retry) return retry.audio;
  throw new Error("SABR requested another player response reload before producing audio.");
}

type SabrPlayerInfo = Pick<
  Awaited<ReturnType<Innertube["getBasicInfo"]>>,
  "playability_status" | "streaming_data" | "player_config"
>;

function checkPlayability(info: SabrPlayerInfo) {
  if (info.playability_status?.status !== "OK") {
    throw new Error(
      `Video is not playable: ${info.playability_status?.status} (${info.playability_status?.reason ?? "no reason given"})`,
    );
  }
}

async function startSabrAudio(
  innertube: Innertube,
  info: SabrPlayerInfo,
  contentPoToken: string,
  options: SabrPlaybackOptions,
): Promise<{ audio: Readable } | { reloadContext: ReloadPlaybackContext }> {
  const serverAbrStreamingUrl = await innertube.session.player?.decipher(
    info.streaming_data?.server_abr_streaming_url,
  );
  const ustreamerConfig =
    info.player_config?.media_common_config.media_ustreamer_request_config
      ?.video_playback_ustreamer_config;

  if (!ustreamerConfig)
    throw new Error("Could not find the ustreamer config in the player response.");
  if (!serverAbrStreamingUrl)
    throw new Error("This video has no SABR streaming URL (it may use the legacy protocol).");

  const formats = info.streaming_data?.adaptive_formats.map(buildSabrFormat) ?? [];

  const stream = new SabrStream({
    formats,
    serverAbrStreamingUrl,
    videoPlaybackUstreamerConfig: ustreamerConfig,
    poToken: contentPoToken,
    clientInfo: {
      clientName: parseInt(
        Constants.CLIENT_NAME_IDS[
          innertube.session.context.client.clientName as keyof typeof Constants.CLIENT_NAME_IDS
        ],
      ),
      clientVersion: innertube.session.context.client.clientVersion,
    },
  });

  let reloadContext: ReloadPlaybackContext | undefined;
  let starting = true;
  let aborted = false;
  const abort = () => {
    if (aborted) return;
    aborted = true;
    stream.abort();
  };
  stream.once("reloadPlayerResponse", (context) => {
    if (!starting) return;
    reloadContext = context;
    abort();
  });

  const { audioStream } = await stream.start(options);
  const audio = Readable.fromWeb(audioStream as NodeReadableStream);
  audio.once("close", () => {
    if (!audio.readableEnded) abort();
  });

  try {
    // start() only sets up the streams. Keep startup failures inside getStream's
    // fallback boundary, without consuming the first chunk.
    await once(audio, "readable");
    if (audio.readableLength === 0) throw new Error("SABR ended without producing audio.");
    starting = false;
    return { audio };
  } catch (error) {
    audio.destroy();
    if (reloadContext) return { reloadContext };
    throw error;
  }
}
