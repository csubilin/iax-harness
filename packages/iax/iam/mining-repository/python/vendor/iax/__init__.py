"""Shared Python bindings over the IAX Drawing layer.

``iax.Draft`` (also available as ``iax.draft.Draft``) composes drawing entities
and writes native ``.iaxp`` files through ``IAXDrawingDraft`` in
``IAX/Host/C``.  IAM, IAA and IAC all import this shared package.
"""

from .draft import *  # noqa: F401,F403
from .draft import __all__ as __all__
