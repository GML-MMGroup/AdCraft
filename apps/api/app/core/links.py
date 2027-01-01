"""Keep paths inside the folders AdCraft owns."""

from __future__ import annotations

import errno
import os
from pathlib import Path
import stat

# Set in the reparse tag of everything that stands for another place, such as
# symbolic links and junctions. Folders synchronized by OneDrive have a tag too,
# without this bit, and are ordinary folders.
_NAME_SURROGATE = 0x20000000


def is_link(entry: os.stat_result) -> bool:
    """Tell from an ``lstat`` result whether the entry leads somewhere else."""
    return stat.S_ISLNK(entry.st_mode) or bool(
        getattr(entry, "st_reparse_tag", 0) & _NAME_SURROGATE
    )


def owned_path(root: Path, *parts: str) -> Path:
    """Return a path below ``root`` that may not exist yet, refusing any link on the way.

    Comparing with ``Path.resolve()`` would refuse ordinary folders on Windows: it returns the
    extended form of the same path while another request is creating the missing folders.
    """
    path = root.resolve()
    for part in parts:
        path /= part
        try:
            entry = path.lstat()
        except FileNotFoundError:
            continue
        if is_link(entry):
            raise OSError(errno.ELOOP, "AdCraft's own folders cannot contain links.")
    return path
