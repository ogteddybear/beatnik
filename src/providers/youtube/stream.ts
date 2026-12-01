// adapted from https://github.com/balumohan-azure/YouTube.js/blob/1daf18860eeb040591f168e524e9731f2e980e7e/examples/download/index.ts
// and https://github.com/LuanRT/BgUtils/blob/main/examples/index.ts
import type { ReloadPlaybackContext } from "googlevideo/protos";
import { type SabrPlaybackOptions, SabrStream } from "googlevideo/sabr-stream";
import { buildSabrFormat } from "googlevideo/utils";
import { Readable } from "node:stream";
import { Constants, type Innertube } from "youtubei.js";

import { logYouTubeStream, sabrErrorDetail } from "./diagnostics";
import { getWebPoMinter } from "./minter";

export async function createSabrStream(
  innertube: Innertube,
  videoId: string,
  options: SabrPlaybackOptions,
) {
  let stage = "setup";
  try {
    logYouTubeStream(videoId, "SABR setup: requesting a Web player response");
    const info = await innertube.getBasicInfo(videoId);
    checkPlayability(info);
    const minter = await getWebPoMinter();
    const contentPoToken = await minter.mintAsWebsafeString(videoId);
    stage = "startup";
    const attempt = await startSabrAudio(innertube, videoId, info, contentPoToken, options);
    if ("audio" in attempt) return attempt.audio;

    stage = "reload";
    logYouTubeStream(
      videoId,
      "SABR requested a startup reload; refreshing the Web player response",
      "WARN",
    );
    // getBasicInfo cannot forward this context. Use the same session's /player
    // endpoint and start fresh while no bytes have reached the consumer.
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
    const retry = await startSabrAudio(innertube, videoId, reloaded, contentPoToken, options);
    if ("audio" in retry) return retry.audio;
    throw new Error("SABR requested another player response reload before producing audio.");
  } catch (error) {
    throw new Error(`SABR ${stage} failed: ${sabrErrorDetail(error)}`);
  }
}

type SabrPlayerInfo = Pick<
  Awaited<ReturnType<Innertube["getBasicInfo"]>>,
  "playability_status" | "streaming_data" | "player_config"
>;

function checkPlayability(info: SabrPlayerInfo) {
  if (info.playability_status?.status !== "OK") {
    throw new Error(`Video is not playable: ${info.playability_status?.status}`);
  }
}

async function startSabrAudio(
  innertube: Innertube,
  videoId: string,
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
  if (!serverAbrStreamingUrl) throw new Error("This video has no SABR streaming URL.");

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
  let aborted = false;
  const abort = () => {
    if (aborted) return;
    aborted = true;
    stream.abort();
  };
  stream.once("reloadPlayerResponse", (context) => {
    reloadContext = context;
    abort();
  });

  logYouTubeStream(videoId, `SABR startup: waiting for audio (${formats.length} adaptive formats)`);
  const { audioStream } = await stream.start(options);
  const reader = audioStream.getReader();
  let firstChunk: Uint8Array;
  try {
    const first = await reader.read();
    if (reloadContext || first.done) throw new Error("SABR ended without producing audio.");
    firstChunk = first.value;
  } catch (error) {
    abort();
    reader.releaseLock();
    if (reloadContext) return { reloadContext };
    throw error;
  }

  const fail = (error: unknown) => {
    if (audio.destroyed) return;
    const reason = reloadContext
      ? "YouTube requested a player response reload"
      : sabrErrorDetail(error);
    const message = `SABR playback interrupted: ${reason.replace(/\.$/, "")}. Try playing the track again.`;
    logYouTubeStream(videoId, message, "ERROR");
    audio.destroy(new Error(message));
  };
  const audio: Readable = new Readable({
    read() {
      void reader.read().then(({ done, value }) => {
        if (!audio.destroyed) audio.push(done ? null : value);
      }, fail);
    },
    destroy(error, callback) {
      if (!audio.readableEnded) abort();
      reader.releaseLock();
      callback(error);
    },
  });
  // A terminal SABR error can arrive before Discord attaches its pipeline,
  // or while Discord is paused and has no read pending.
  audio.on("error", () => {});
  void reader.closed.catch(fail);
  audio.push(firstChunk);
  logYouTubeStream(videoId, "SABR startup complete: handing off audio");
  return { audio };
}
