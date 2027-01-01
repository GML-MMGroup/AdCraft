"""Stage a managed reference video in Ark Files for one Seedance generation."""

from pathlib import Path
import time
from urllib.parse import quote, urlsplit, urlunsplit

import httpx

from app.core.config import Settings
from app.services.agent_canvas_media_transport import send_httpx


class ArkReferenceUploadError(Exception):
    """A bounded, credential-free delivery failure suitable for the Canvas error."""


def upload_reference_video(
    settings: Settings,
    path: Path,
    mime_type: str,
) -> str:
    endpoint = urlsplit(settings.video_generation_endpoint or "")
    tasks = "/contents/generations/tasks"
    api_path = endpoint.path.rstrip("/")
    if not (
        settings.video_generation_api_key
        and endpoint.scheme == "https"
        and endpoint.hostname
        and api_path.endswith(tasks)
    ):
        raise ArkReferenceUploadError("ark_files_configuration_missing")
    url = urlunsplit(("https", endpoint.netloc, api_path.removesuffix(tasks) + "/files", "", ""))
    try:
        with httpx.Client(
            headers={"Authorization": f"Bearer {settings.video_generation_api_key}"},
            timeout=httpx.Timeout(90, connect=10),
        ) as client:
            with path.open("rb") as video:
                response = send_httpx(
                    client,
                    "POST",
                    url,
                    operation="upload_reference",
                    data={
                        "purpose": "agent",
                        # Ark's minimum lifetime is one day. Allow a minute for clock skew.
                        "expire_at": str(int(time.time()) + 86460),
                    },
                    files={"file": ("reference" + path.suffix, video, mime_type)},
                )
            response.raise_for_status()
            info = response.json()
            file_id = info.get("id")
            if not isinstance(file_id, str) or not file_id:
                raise ArkReferenceUploadError("ark_files_invalid_response")
            # Ark may return the download URL only on the subsequent File GET.
            for attempt in range(8):
                if attempt:
                    details = send_httpx(
                        client,
                        "GET",
                        f"{url}/{quote(file_id, safe='')}",
                        operation="reference_status",
                    )
                    details.raise_for_status()
                    info = details.json()
                if info.get("status") == "failed":
                    raise ArkReferenceUploadError("ark_files_processing_failed")
                download_url = info.get("download_url")
                if isinstance(download_url, str) and download_url.startswith("https://"):
                    return download_url
                if 0 < attempt < 7:
                    time.sleep(2)
    except httpx.HTTPStatusError as error:
        raise ArkReferenceUploadError(f"ark_files_http_{error.response.status_code}") from None
    except (httpx.RequestError, OSError, ValueError, AttributeError) as error:
        raise ArkReferenceUploadError("ark_files_upload_failed") from error
    raise ArkReferenceUploadError("ark_files_download_url_unavailable")
