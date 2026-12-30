"""Only published media and acceptance review pages may leave the data root."""

from os import stat_result
from pathlib import Path, PureWindowsPath
import stat

from starlette._utils import get_route_path
from starlette.staticfiles import StaticFiles
from starlette.types import Scope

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
    "mp3 wav m4a aac flac ogg oga opus wma srt vtt ass".split()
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
    return (
        "/".join(parts).startswith(_PUBLISHED) and Path(parts[-1]).suffix[1:] in _MEDIA_EXTENSIONS
    )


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
                if stat.S_ISLNK(entry.st_mode) or (
                    getattr(entry, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
                ):
                    return "", None
            canonical = candidate.resolve(strict=True)
            if tuple(p.casefold() for p in canonical.relative_to(root).parts) != parts:
                return "", None
            return str(canonical), entry
        except (OSError, ValueError, RuntimeError):
            return "", None
