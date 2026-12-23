"""Compatibility alias for the IAXP draft writer.

The retired plot binding is gone; this module now forwards to
:mod:`iam.draft`, whose ``Draft`` class is exposed as ``Plot`` here.  Nothing in
this file names or loads the removed DLL.
"""

from .draft import (  # noqa: F401
    ABI_VERSION, CORRUPT, INTERNAL, IO, LIMIT, LINE_WEIGHT_DEFAULT, NOT_FOUND, OK,
    ROLES, SHEET_TYPES, SOURCE_KINDS, STATUS_NAMES, UNSUPPORTED, INVALID,
    Draft as Plot, DraftError as PlotError, discover_draft as discover_plot,
    library_path, load_library,
)

__all__ = [
    "Plot", "PlotError", "library_path", "load_library", "discover_plot",
    "ABI_VERSION", "SHEET_TYPES", "ROLES", "SOURCE_KINDS", "STATUS_NAMES",
    "LINE_WEIGHT_DEFAULT",
]
