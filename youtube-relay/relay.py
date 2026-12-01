import asyncio
import hmac
import logging
import os
import re
from typing import Iterator

import requests
import yt_dlp
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import StreamingResponse

from youtube_colab_proxy import const
from youtube_colab_proxy.app.dependencies import build_ydl_base_opts


logger = logging.getLogger("sashimi.youtube-relay")
VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
BEARER_TOKEN = os.environ.get("RELAY_BEARER_TOKEN", "")
if len(BEARER_TOKEN) < 32:
    raise RuntimeError("RELAY_BEARER_TOKEN must be set to at least 32 characters")

# Keep the package's yt-dlp options, but don't send a fabricated country hint.
const.YT_LANG = "en-US"
const.YT_GEO_BYPASS_COUNTRY = None

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def authenticate(request: Request, call_next):
    if request.url.path == "/health":
        return await call_next(request)

    supplied = request.headers.get("authorization", "").encode("utf-8")
    expected = f"Bearer {BEARER_TOKEN}".encode("utf-8")
    if not hmac.compare_digest(supplied, expected):
        return Response(status_code=401, headers={"WWW-Authenticate": "Bearer"})
    return await call_next(request)


@app.get("/health")
async def health():
    return {"ok": True}


def resolve_and_open(video_id: str):
    options = build_ydl_base_opts()
    options.pop("geo_bypass_country", None)
    options.update(
        {
            "format": "bestaudio/best",
            "noplaylist": True,
            "quiet": True,
            "no_warnings": True,
            "skip_download": True,
        }
    )

    with yt_dlp.YoutubeDL(options) as extractor:
        info = extractor.extract_info(
            f"https://www.youtube.com/watch?v={video_id}", download=False
        )

    media_url = info.get("url")
    if not media_url:
        raise RuntimeError("yt-dlp did not return a media URL")

    headers = info.get("http_headers") or {}
    media = requests.get(
        media_url,
        headers=headers,
        stream=True,
        timeout=(15, 60),
    )
    media.raise_for_status()
    return media


def iter_media(video_id: str, media: requests.Response) -> Iterator[bytes]:
    try:
        for chunk in media.iter_content(chunk_size=64 * 1024):
            if chunk:
                yield chunk
    except requests.RequestException as error:
        logger.error(
            "relay stream interrupted video_id=%s error_type=%s",
            video_id,
            type(error).__name__,
        )
        raise RuntimeError("upstream media stream interrupted") from None
    finally:
        media.close()


@app.get("/audio")
async def audio(video_id: str = "", id: str = ""):
    selected_id = (id or video_id).strip()
    if not VIDEO_ID.fullmatch(selected_id):
        raise HTTPException(status_code=400, detail="Invalid YouTube video ID")

    logger.info("relay extraction started video_id=%s", selected_id)
    try:
        media = await asyncio.to_thread(resolve_and_open, selected_id)
    except Exception as error:
        logger.warning(
            "relay extraction failed video_id=%s error_type=%s",
            selected_id,
            type(error).__name__,
        )
        raise HTTPException(status_code=502, detail="YouTube audio unavailable") from None

    logger.info("relay audio stream opened video_id=%s status=%s", selected_id, media.status_code)
    response_headers = {"Cache-Control": "no-store", "Accept-Ranges": "none"}
    content_length = media.headers.get("Content-Length")
    if content_length:
        response_headers["Content-Length"] = content_length
    return StreamingResponse(
        iter_media(selected_id, media),
        status_code=media.status_code,
        media_type=media.headers.get("Content-Type", "application/octet-stream"),
        headers=response_headers,
    )
