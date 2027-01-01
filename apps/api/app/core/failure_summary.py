"""Describe an unexpected failure in the log without repeating user content."""

from pathlib import Path
import re
import traceback

_APP = Path(__file__).resolve().parents[1]


def failure_summary(error: BaseException, *, causes: int = 3) -> str:
    """Name the exception, its code and its place. Messages can hold prompts and paths."""
    text = type(error).__name__
    code = getattr(error, "code", None)
    if isinstance(code, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", code):
        text += f" {code}"
    frames = traceback.extract_tb(error.__traceback__)
    own = [frame for frame in frames if Path(frame.filename).is_relative_to(_APP)]
    if frames:
        frame = (own or frames)[-1]
        text += f" at {Path(frame.filename).name}:{frame.lineno}"
    cause = error.__cause__ or (None if error.__suppress_context__ else error.__context__)
    if cause is not None and causes:
        text += f" from {failure_summary(cause, causes=causes - 1)}"
    return text
