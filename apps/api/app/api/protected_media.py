"""Only published media and acceptance review pages may leave the data root."""

from os import stat_result
from pathlib import Path, PureWindowsPath

from starlette._utils import get_route_path
from starlette.responses import Response
from starlette.staticfiles import StaticFiles
from starlette.types import Scope

from app.core.links import is_link

_PUBLISHED = (
    "assets/",
    "videos/",
    "audio/",
    "storyboards/",
    "products/",
    "scenes/",
    "characters/",
    "subtitles/",
    "final/",
)
_MEDIA_EXTENSIONS = frozenset(
    "jpg jpeg png webp gif avif heic heif bmp tif tiff mp4 mov m4v webm avi mkv mpeg mpg "
    "mp3 wav m4a aac flac ogg oga opus wma srt vtt ass svg".split()
)
# JPEG, PNG, GIF, TIFF, BMP, icon, WebM, RIFF (WebP, WAV, AVI), AIFF, Ogg, FLAC, MP3, AAC
_MEDIA_SIGNATURES = (
    b"\xff\xd8\xff",
    b"\x89PNG\r\n\x1a\n",
    b"GIF8",
    b"II*\x00",
    b"MM\x00*",
    b"BM",
    b"\x00\x00\x01\x00",
    b"\x1aE\xdf\xa3",
    b"RIFF",
    b"FORM",
    b"OggS",
    b"fLaC",
    b"ID3",
    b"\xff\xfb",
    b"\xff\xf3",
    b"\xff\xf2",
    b"\xff\xf1",
    b"\xff\xf9",
)
_PRIVATE = {"model-calls", "codex-handoff", "staging", "runs", "diagnostics"}


def _published(parts: tuple[str, ...]) -> bool:
    if any(
        not part
        or part.startswith(".")
        or part.endswith((".", " "))
        or ":" in part
        or "\\" in part
        or PureWindowsPath(part).is_reserved()
        or part in _PRIVATE
        for part in parts
    ):
        return False
    if parts[:2] == ("v2", "acceptance-runs"):
        return len(parts) == 4 and parts[-1] == "review.html"
    return "/".join(parts).startswith(_PUBLISHED)


def _is_media(path: Path) -> bool:
    if path.suffix.casefold()[1:] in _MEDIA_EXTENSIONS:
        return True
    # Older uploads keep the name from the person's computer: photo.jfif, or no extension.
    with path.open("rb") as file:
        start = file.read(12)
    return start.startswith(_MEDIA_SIGNATURES) or start[4:8] == b"ftyp"


class ProtectedMediaFiles(StaticFiles):
    def get_path(self, scope: Scope) -> str:
        # Inspect URL segments before StaticFiles normalizes dots and Windows separators.
        return get_route_path(scope).removeprefix("/")

    def lookup_path(self, path: str) -> tuple[str, stat_result | None]:
        parts = tuple(path.casefold().split("/"))
        if not _published(parts):
            return "", None
        try:
            root = Path(self.all_directories[0]).resolve(strict=True)
            candidate = root
            for part in path.split("/"):
                candidate /= part
                entry = candidate.lstat()
                if is_link(entry):
                    return "", None
            canonical = candidate.resolve(strict=True)
            if tuple(p.casefold() for p in canonical.relative_to(root).parts) != parts:
                return "", None
            if parts[0] != "v2" and not _is_media(canonical):
                return "", None
            return str(canonical), entry
        except (OSError, ValueError, RuntimeError):
            return "", None

    def file_response(self, full_path, stat_result, scope: Scope, status_code=200) -> Response:
        response = super().file_response(full_path, stat_result, scope, status_code)
        if str(full_path).casefold().endswith(".svg"):
            # Opened by itself, a vector image could otherwise run scripts as AdCraft.
            response.headers["content-security-policy"] = (
                "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"
            )
        return response
