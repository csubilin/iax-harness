"""Write the platform's own drawing format, ``.iaxp``, from Python.

``Draft`` is the shared Python surface over the Drawing module's C writer
(``IAXDrawingDraft``).  It composes a plot database through the Drawing entity
model and writes it directly with ``DbMiningPlotIO::write`` -- no DXF, DWG or
PDF intermediate and no external converter.  IAM, IAA and IAC share this
module.

The writer stages a same-directory temporary file, reads it back to verify the
document identity, sheet structure, layers, text styles and sources, and
atomically replaces the destination.  A failed write leaves an existing
destination untouched.
"""

import ctypes
from ctypes import (POINTER, c_char_p, c_double, c_int32, c_size_t, c_uint32,
                    c_uint64, c_void_p)
import hashlib
import math
import os
from pathlib import Path

__all__ = [
    "Draft", "DraftError", "LibraryMismatch",
    "library_path", "load_library",
    "discover_draft", "ABI_VERSION", "SHEET_TYPES", "ROLES",
    "SOURCE_KINDS", "STATUS_NAMES", "LINE_WEIGHT_DEFAULT",
]

OK = 0
INVALID = 1
NOT_FOUND = 2
UNSUPPORTED = 6
CORRUPT = 7
IO = 8
LIMIT = 10
INTERNAL = 11

STATUS_NAMES = {
    OK: "OK", INVALID: "INVALID", NOT_FOUND: "NOT_FOUND", UNSUPPORTED: "UNSUPPORTED",
    CORRUPT: "CORRUPT", IO: "IO", LIMIT: "LIMIT", INTERNAL: "INTERNAL",
}

ABI_VERSION = 1
LINE_WEIGHT_DEFAULT = -2 ** 31

SHEET_UNSPECIFIED = 0
SHEET_PLAN = 1
SHEET_SECTION = 2
SHEET_LONGITUDINAL = 3
SHEET_DETAIL = 4
SHEET_COLUMNAR = 5
SHEET_TYPES = {
    "unspecified": SHEET_UNSPECIFIED,
    "plan": SHEET_PLAN,
    "section": SHEET_SECTION,
    "longitudinal": SHEET_LONGITUDINAL,
    "detail": SHEET_DETAIL,
    "columnar": SHEET_COLUMNAR,
}

ROLE_UNSPECIFIED = 0
ROLE_MODEL_PROJECTION = 1
ROLE_DIMENSION = 2
ROLE_STATION_LABEL = 3
ROLE_ANNOTATION = 4
ROLE_SECTION_LINE = 5
ROLE_HATCH = 6
ROLE_FRAME = 7
ROLE_TITLE_BLOCK = 8
ROLE_NORTH_ARROW = 9
ROLE_SCALE_BAR = 10
ROLE_GRID = 11
ROLE_DECORATION = 12
ROLES = {
    "unspecified": ROLE_UNSPECIFIED,
    "model_projection": ROLE_MODEL_PROJECTION,
    "dimension": ROLE_DIMENSION,
    "station_label": ROLE_STATION_LABEL,
    "annotation": ROLE_ANNOTATION,
    "section_line": ROLE_SECTION_LINE,
    "hatch": ROLE_HATCH,
    "frame": ROLE_FRAME,
    "title_block": ROLE_TITLE_BLOCK,
    "north_arrow": ROLE_NORTH_ARROW,
    "scale_bar": ROLE_SCALE_BAR,
    "grid": ROLE_GRID,
    "decoration": ROLE_DECORATION,
}

SOURCE_NONE = 0
SOURCE_ELEMENT_GEOMETRY = 1
SOURCE_GEOMETRY_PARAMETER = 2
SOURCE_ELEMENT_ATTRIBUTE = 3
SOURCE_PROJECT_ATTRIBUTE = 4
SOURCE_VIEW_SPEC = 5
SOURCE_RULE = 6
SOURCE_KINDS = {
    "none": SOURCE_NONE,
    "element_geometry": SOURCE_ELEMENT_GEOMETRY,
    "geometry_parameter": SOURCE_GEOMETRY_PARAMETER,
    "element_attribute": SOURCE_ELEMENT_ATTRIBUTE,
    "project_attribute": SOURCE_PROJECT_ATTRIBUTE,
    "view_spec": SOURCE_VIEW_SPEC,
    "rule": SOURCE_RULE,
}

ERROR_CAPACITY = 1024
_LIBRARY_ENV = "IAX_DRAFT_C_LIBRARY"
_LEGACY_LIBRARY_ENV = "IAM_DRAFT_C_LIBRARY"
_PLATFORM_ROOT_ENV = "IAX_PLATFORM_ROOT"
_NATIVE_ENV = ("IAM_C_LIBRARY", _LIBRARY_ENV, _LEGACY_LIBRARY_ENV,
               "IAM_ALGORITHMS_LIBRARY", "IAM_NATIVE_DIR")
_DLL_DIRECTORIES = {}


class LibraryMismatch(RuntimeError):
    """The draft library is missing, cannot be loaded, or speaks a newer ABI."""


def _native_directory():
    """The one native DLL directory this process should use."""
    for variable in _NATIVE_ENV:
        configured = os.environ.get(variable)
        if not configured:
            continue
        path = Path(configured)
        directory = path if variable == "IAM_NATIVE_DIR" or path.is_dir() else path.parent
        if directory.is_dir():
            return directory
    return None


def _register_dll_directory(directory):
    """Adds a directory to the Windows DLL search path once, keeping the handle."""
    if os.name != "nt":
        return
    resolved = str(Path(directory).resolve())
    if resolved in _DLL_DIRECTORIES:
        return
    try:
        _DLL_DIRECTORIES[resolved] = os.add_dll_directory(resolved)
    except OSError:
        pass


class DraftError(RuntimeError):
    """A Draft call failed with a native status and UTF-8 diagnostic."""

    def __init__(self, status, message):
        self.status = status
        self.message = message or ""
        super().__init__("%s: %s" % (STATUS_NAMES.get(status, status), self.message))



class DraftDocumentInfo(ctypes.Structure):
    _fields_ = [
        ("project_id", c_char_p),
        ("sheet_id", c_char_p),
        ("revision", c_uint64),
        ("view_spec", c_char_p),
    ]


class DraftViewDescriptor(ctypes.Structure):
    _fields_ = [
        ("role", c_int32),
        ("kind", c_int32),
        ("level", c_char_p),
        ("scale_numerator", c_int32),
        ("scale_denominator", c_int32),
        ("direction_x", c_double),
        ("direction_y", c_double),
        ("direction_z", c_double),
        ("section_origin", c_double),
        ("block_record", c_uint64),
        ("min_x", c_double),
        ("min_y", c_double),
        ("min_z", c_double),
        ("max_x", c_double),
        ("max_y", c_double),
        ("max_z", c_double),
    ]


class DraftSheetDescriptor(ctypes.Structure):
    _fields_ = [
        ("sheet_type", c_int32),
        ("scale_numerator", c_int32),
        ("scale_denominator", c_int32),
        ("projector_version", c_char_p),
        ("rule_catalog_id", c_char_p),
        ("rule_catalog_version", c_char_p),
        ("views", POINTER(DraftViewDescriptor)),
        ("view_count", c_size_t),
    ]


class DraftEntityAppearance(ctypes.Structure):
    _fields_ = [
        ("layer", c_char_p),
        ("text_style", c_char_p),
        ("color_index", c_int32),
        ("line_weight", c_int32),
    ]


class DraftTextStyle(ctypes.Structure):
    _fields_ = [
        ("name", c_char_p),
        ("typeface", c_char_p),
        ("file_name", c_char_p),
        ("big_font", c_char_p),
        ("is_shape_file", c_int32),
        ("bold", c_int32),
        ("italic", c_int32),
        ("charset", c_int32),
        ("pitch_and_family", c_int32),
    ]


class DraftPoint2d(ctypes.Structure):
    _fields_ = [("x", c_double), ("y", c_double)]


class DraftPoint3d(ctypes.Structure):
    _fields_ = [("x", c_double), ("y", c_double), ("z", c_double)]


class DraftSourceDescriptor(ctypes.Structure):
    _fields_ = [
        ("kind", c_int32),
        ("role", c_int32),
        ("element_id", c_char_p),
        ("geometry_id", c_char_p),
        ("column_id", c_char_p),
        ("field_id", c_char_p),
        ("key", c_char_p),
        ("rule_id", c_char_p),
        ("rule_version", c_char_p),
        ("has_referent", c_int32),
        ("referent", c_uint64),
    ]


class DraftLibrary:
    """A loaded IAXDrawingDraft shared library with every prototype declared."""

    def __init__(self, path):
        self.path = str(path)
        self.lib = ctypes.CDLL(self.path)
        self._bind_function_prototypes()

    def _bind_function_prototypes(self):
        lib = self.lib
        lib.iaxDraftAbiVersion.argtypes = ()
        lib.iaxDraftAbiVersion.restype = c_uint32
        lib.iaxDraftFormatVersion.argtypes = ()
        lib.iaxDraftFormatVersion.restype = c_uint32

        lib.iaxDraftSessionCreate.argtypes = (POINTER(c_void_p), c_char_p, c_size_t)
        lib.iaxDraftSessionCreate.restype = ctypes.c_int
        lib.iaxDraftSessionRelease.argtypes = (c_void_p,)
        lib.iaxDraftSessionRelease.restype = None
        lib.iaxDraftLastError.argtypes = (c_void_p, c_char_p, c_size_t, POINTER(c_size_t))
        lib.iaxDraftLastError.restype = ctypes.c_int

        lib.iaxDraftSetDocumentInfo.argtypes = (c_void_p, POINTER(DraftDocumentInfo))
        lib.iaxDraftSetDocumentInfo.restype = ctypes.c_int
        lib.iaxDraftSetSheet.argtypes = (c_void_p, POINTER(DraftSheetDescriptor))
        lib.iaxDraftSetSheet.restype = ctypes.c_int
        lib.iaxDraftAddLayer.argtypes = (c_void_p, c_char_p, c_int32, c_int32)
        lib.iaxDraftAddLayer.restype = ctypes.c_int
        lib.iaxDraftAddTextStyle.argtypes = (c_void_p, POINTER(DraftTextStyle))
        lib.iaxDraftAddTextStyle.restype = ctypes.c_int

        handle_ptr = POINTER(c_uint64)
        style_ptr = POINTER(DraftEntityAppearance)
        point3_ptr = POINTER(DraftPoint3d)
        point2_ptr = POINTER(DraftPoint2d)
        lib.iaxDraftAddLine.argtypes = (c_void_p, style_ptr, point3_ptr, point3_ptr, handle_ptr)
        lib.iaxDraftAddLine.restype = ctypes.c_int
        lib.iaxDraftAddPolyline.argtypes = (
            c_void_p, style_ptr, point2_ptr, c_size_t, c_int32, c_double, handle_ptr)
        lib.iaxDraftAddPolyline.restype = ctypes.c_int
        lib.iaxDraftAddText.argtypes = (
            c_void_p, style_ptr, point3_ptr, c_char_p, c_double, c_double, c_double, handle_ptr)
        lib.iaxDraftAddText.restype = ctypes.c_int
        lib.iaxDraftAddSource.argtypes = (
            c_void_p, c_uint64, POINTER(DraftSourceDescriptor))
        lib.iaxDraftAddSource.restype = ctypes.c_int
        lib.iaxDraftWrite.argtypes = (c_void_p, c_char_p, POINTER(c_int32))
        lib.iaxDraftWrite.restype = ctypes.c_int

    def abi_version(self):
        return int(self.lib.iaxDraftAbiVersion())

    def format_version(self):
        return int(self.lib.iaxDraftFormatVersion())

    def create_session(self):
        session_handle = c_void_p()
        error_buffer = ctypes.create_string_buffer(ERROR_CAPACITY)
        status = self.lib.iaxDraftSessionCreate(
            ctypes.byref(session_handle), error_buffer, len(error_buffer))
        if status != OK:
            raise DraftError(status, (error_buffer.value or b"").decode("utf-8", "replace"))
        return session_handle

    def last_error(self, session):
        required = c_size_t(0)
        status = self.lib.iaxDraftLastError(session, None, 0, ctypes.byref(required))
        if status == OK:
            return ""
        if status != LIMIT:
            return ""
        capacity = max(int(required.value), 1)
        buffer = ctypes.create_string_buffer(capacity)
        status = self.lib.iaxDraftLastError(
            session, buffer, capacity, ctypes.byref(required))
        if status != OK:
            return ""
        return buffer.value.decode("utf-8", "replace")


def _require_configured_library_file(path, variable):
    if Path(path).is_file():
        return
    raise DraftError(
        INVALID,
        "%s names %s, which is not a file.  Leave %s unset to let the build tree be searched, "
        "or name an existing IAXDrawingDraft library." % (variable, path, variable))


def _library_candidates(root):
    for leaf in ("bin", "exe"):
        for platform in ("win-native", "win", "linux-native", "linux",
                         "macos-native", "macos"):
            directory = Path(root) / "build" / leaf / platform
            if not directory.is_dir():
                continue
            yield from sorted(directory.glob("IAXDrawingDraft.dll"))
            yield from sorted(directory.glob("libIAXDrawingDraft.so*"))
            yield from sorted(directory.glob("libIAXDrawingDraft*.dylib"))
    yield from sorted((Path(root) / "iax-native").glob("*/IAXDrawingDraft.dll"))
    yield from sorted((Path(root) / "iax-native").glob("*/libIAXDrawingDraft.so*"))
    yield from sorted((Path(root) / "iax-native").glob("*/libIAXDrawingDraft*.dylib"))


def library_path(explicit=None):
    """Finds IAXDrawingDraft.

    Resolution order: an explicit path, ``$IAX_DRAFT_C_LIBRARY`` (or its legacy
    ``$IAM_DRAFT_C_LIBRARY`` spelling), the native directory named by
    ``$IAM_NATIVE_DIR`` / ``$IAM_C_LIBRARY``, then the build tree under
    ``$IAX_PLATFORM_ROOT`` or beside this package (including the installed
    ``iax-native/win-x64`` payload).
    """
    if explicit:
        _require_configured_library_file(explicit, "the path given to load_library")
        return Path(explicit)
    for variable in (_LIBRARY_ENV, _LEGACY_LIBRARY_ENV):
        from_env = os.environ.get(variable)
        if from_env:
            _require_configured_library_file(from_env, variable)
            return Path(from_env)
    canonical = _native_directory()
    if canonical is not None:
        for pattern in ("IAXDrawingDraft.dll", "libIAXDrawingDraft.so*",
                        "libIAXDrawingDraft*.dylib"):
            for candidate in sorted(canonical.glob(pattern)):
                if candidate.is_file():
                    return candidate

    candidates = []
    for variable in ("IAM_NATIVE_DIR", "IAM_C_LIBRARY"):
        configured = os.environ.get(variable)
        if configured:
            directory = Path(configured)
            if directory.is_file():
                directory = directory.parent
            candidates.append(directory / "IAXDrawingDraft.dll")

    roots = []
    platform_root = os.environ.get(_PLATFORM_ROOT_ENV)
    if platform_root:
        roots.append(Path(platform_root))
    package = Path(__file__).resolve()
    # .../IAX/Host/Python/iax/draft.py -> repository root; in the installed
    # resources layout this is the directory carrying iax-native/win-x64.
    roots.append(package.parents[4])
    for root in roots:
        candidates.extend(_library_candidates(root))
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise DraftError(
        INVALID,
        "IAXDrawingDraft was not found.  Build the native target or set %s to its path."
        % _LIBRARY_ENV)


_DRAFT_LIBRARIES = {}


def load_library(path=None, required_abi=ABI_VERSION):
    resolved = library_path(path)
    key = str(Path(resolved).resolve())
    library = _DRAFT_LIBRARIES.get(key)
    if library is None:
        _register_dll_directory(Path(resolved).parent)
        try:
            library = DraftLibrary(resolved)
        except OSError as error:
            raise LibraryMismatch(
                "%s is there but could not be loaded: %s.  Its dependencies must sit beside it "
                "or be on the DLL search path." % (resolved, error)) from error
        _DRAFT_LIBRARIES[key] = library
    abi = library.abi_version()
    if abi < required_abi:
        raise LibraryMismatch(
            "%s implements draft ABI %d but %d is required; rebuild the platform."
            % (resolved, abi, required_abi))
    return library


def _resolve_enum_choice(value, table, what):
    if isinstance(value, str):
        if value in table:
            return table[value]
        normalized = value.replace("_", "").lower()
        for key, number in table.items():
            if key.replace("_", "").lower() == normalized:
                return number
        raise ValueError(
            "%s must be one of %s, not %r" % (what, ", ".join(sorted(table)), value))
    return int(value)


def _encode_optional_utf8(value):
    return None if value is None else str(value).encode("utf-8")


def _make_abi_point_2d(value):
    components = list(value)
    if len(components) not in (2, 3):
        raise ValueError("a 2D point needs two or three components")
    return DraftPoint2d(float(components[0]), float(components[1]))


def _make_abi_point_3d(value):
    components = list(value)
    if len(components) == 2:
        components.append(0.0)
    if len(components) != 3:
        raise ValueError("a 3D point needs two or three components")
    return DraftPoint3d(float(components[0]), float(components[1]), float(components[2]))


def _parse_scale_ratio(value):
    if value is None:
        return 1, 1
    numerator, denominator = value
    return int(numerator), int(denominator)


class Draft:
    """One .iaxp document being built.  Use as a context manager or call close()."""

    def __init__(self, library=None):
        self.library = library or load_library()
        self._session = self.library.create_session()

    def close(self):
        if self._session is not None:
            self.library.lib.iaxDraftSessionRelease(self._session)
            self._session = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        self.close()
        return False

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    def _invoke_native_draft_operation(self, operation_name, *operation_arguments):
        if self._session is None:
            raise DraftError(INVALID, "this draft session has been closed")
        status = getattr(self.library.lib, operation_name)(self._session, *operation_arguments)
        if status != OK:
            raise DraftError(status, self.library.last_error(self._session))

    def set_document(self, *, project_id="", sheet_id="", revision=0, view_spec=""):
        """Sets the document identity carried by the .iaxp header."""
        project_id_utf8 = _encode_optional_utf8(project_id)
        sheet_id_utf8 = _encode_optional_utf8(sheet_id)
        view_spec_utf8 = _encode_optional_utf8(view_spec)
        document_info = DraftDocumentInfo(
            project_id_utf8, sheet_id_utf8, int(revision), view_spec_utf8)
        self._invoke_native_draft_operation(
            "iaxDraftSetDocumentInfo", ctypes.byref(document_info))

    def set_sheet(self, *, sheet_type="unspecified", scale=(1, 1),
                  projector_version="", rule_catalog_id="", rule_catalog_version="",
                  views=()):
        """Describes the sheet type, scale, producer and views."""
        numerator, denominator = _parse_scale_ratio(scale)
        projector = _encode_optional_utf8(projector_version)
        catalog_id = _encode_optional_utf8(rule_catalog_id)
        catalog_version = _encode_optional_utf8(rule_catalog_version)

        view_descriptors = list(views)
        abi_views = (DraftViewDescriptor * len(view_descriptors))()
        view_level_buffers = []
        for view_index, view in enumerate(view_descriptors):
            level = _encode_optional_utf8(view.get("level", ""))
            view_level_buffers.append(level)
            view_numerator, view_denominator = _parse_scale_ratio(view.get("scale", (1, 1)))
            direction = list(view.get("direction", (0.0, 0.0, 1.0)))
            if len(direction) != 3:
                raise ValueError("a view direction needs three components")
            extents = list(view.get("extents", (0.0,) * 6))
            if len(extents) != 6:
                raise ValueError("view extents need six components (minX..maxZ)")
            abi_views[view_index].role = _resolve_enum_choice(
                view.get("role", "unspecified"), ROLES, "view role")
            abi_views[view_index].kind = _resolve_enum_choice(
                view.get("kind", "unspecified"), SHEET_TYPES, "view kind")
            abi_views[view_index].level = level
            abi_views[view_index].scale_numerator = view_numerator
            abi_views[view_index].scale_denominator = view_denominator
            abi_views[view_index].direction_x = float(direction[0])
            abi_views[view_index].direction_y = float(direction[1])
            abi_views[view_index].direction_z = float(direction[2])
            abi_views[view_index].section_origin = float(view.get("section_origin", 0.0))
            abi_views[view_index].block_record = int(view.get("block_record", 0))
            (abi_views[view_index].min_x, abi_views[view_index].min_y, abi_views[view_index].min_z,
             abi_views[view_index].max_x, abi_views[view_index].max_y, abi_views[view_index].max_z) = (
                float(value) for value in extents)
        sheet = DraftSheetDescriptor(
            _resolve_enum_choice(sheet_type, SHEET_TYPES, "sheet type"), numerator, denominator,
            projector, catalog_id, catalog_version, abi_views, len(view_descriptors))
        self._invoke_native_draft_operation("iaxDraftSetSheet", ctypes.byref(sheet))

    def add_layer(self, name, *, color=None, line_weight=None):
        """Creates a layer or updates the properties the caller named."""
        encoded = _encode_optional_utf8(name)
        self._invoke_native_draft_operation(
            "iaxDraftAddLayer", encoded,
            -1 if color is None else int(color),
            LINE_WEIGHT_DEFAULT if line_weight is None else int(line_weight))

    def add_text_style(self, name, *, typeface="", file_name="", big_font="",
                       is_shape_file=False, bold=False, italic=False,
                       charset=0, pitch_and_family=0):
        """Creates or updates a text style; a TrueType face needs file_name."""
        if not name:
            raise ValueError("a text style name is required")
        encoded_name = _encode_optional_utf8(name)
        encoded_typeface = _encode_optional_utf8(typeface)
        encoded_file = _encode_optional_utf8(file_name)
        encoded_big_font = _encode_optional_utf8(big_font)
        style = DraftTextStyle(
            encoded_name, encoded_typeface, encoded_file, encoded_big_font,
            1 if is_shape_file else 0, 1 if bold else 0, 1 if italic else 0,
            int(charset), int(pitch_and_family))
        self._invoke_native_draft_operation("iaxDraftAddTextStyle", ctypes.byref(style))

    def _make_abi_entity_appearance(self, layer, color, line_weight, text_style):
        layer_bytes = _encode_optional_utf8(layer)
        text_style_bytes = _encode_optional_utf8(text_style)
        style = DraftEntityAppearance(
            layer_bytes, text_style_bytes,
            -1 if color is None else int(color),
            LINE_WEIGHT_DEFAULT if line_weight is None else int(line_weight))
        return style, (layer_bytes, text_style_bytes)

    def add_line(self, start, end, *, layer="0", color=None, line_weight=None):
        """Adds a line segment and returns its persistent handle."""
        style, appearance_strings = self._make_abi_entity_appearance(
            layer, color, line_weight, None)
        first, second = _make_abi_point_3d(start), _make_abi_point_3d(end)
        handle = c_uint64()
        self._invoke_native_draft_operation(
            "iaxDraftAddLine", ctypes.byref(style), ctypes.byref(first),
            ctypes.byref(second), ctypes.byref(handle))
        return int(handle.value)

    def add_polyline(self, vertices, *, closed=False, elevation=0.0,
                     layer="0", color=None, line_weight=None):
        """Adds a lightweight polyline and returns its persistent handle."""
        points = list(vertices)
        if len(points) < 2:
            raise ValueError("a polyline needs at least two vertices")
        abi_vertices = (DraftPoint2d * len(points))()
        for index, coordinates in enumerate(points):
            point = _make_abi_point_2d(coordinates)
            abi_vertices[index].x = point.x
            abi_vertices[index].y = point.y
        style, appearance_strings = self._make_abi_entity_appearance(
            layer, color, line_weight, None)
        handle = c_uint64()
        self._invoke_native_draft_operation(
            "iaxDraftAddPolyline", ctypes.byref(style), abi_vertices, len(points),
            1 if closed else 0, float(elevation), ctypes.byref(handle))
        return int(handle.value)

    def add_text(self, position, contents, *, height, rotation_degrees=0.0,
                 width_factor=1.0, text_style=None,
                 layer="0", color=None, line_weight=None):
        """Adds single-line text; rotation is accepted in degrees."""
        style, appearance_strings = self._make_abi_entity_appearance(
            layer, color, line_weight, text_style)
        point = _make_abi_point_3d(position)
        encoded = _encode_optional_utf8(contents)
        handle = c_uint64()
        self._invoke_native_draft_operation(
            "iaxDraftAddText", ctypes.byref(style), ctypes.byref(point), encoded,
            float(height), math.radians(float(rotation_degrees)),
            float(width_factor), ctypes.byref(handle))
        return int(handle.value)

    def add_source(self, handle, *, kind="none", role="unspecified",
                   element_id="", geometry_id="", column_id="", field_id="",
                   key="", rule_id="", rule_version="", referent=None):
        """Records provenance for an entity handle returned by an add method."""
        source_strings = [
            _encode_optional_utf8(element_id), _encode_optional_utf8(geometry_id),
            _encode_optional_utf8(column_id), _encode_optional_utf8(field_id),
            _encode_optional_utf8(key), _encode_optional_utf8(rule_id),
            _encode_optional_utf8(rule_version)]
        source = DraftSourceDescriptor(
            _resolve_enum_choice(kind, SOURCE_KINDS, "source kind"),
            _resolve_enum_choice(role, ROLES, "source role"),
            source_strings[0], source_strings[1], source_strings[2], source_strings[3],
            source_strings[4], source_strings[5], source_strings[6],
            0 if referent is None else 1,
            0 if referent is None else int(referent))
        self._invoke_native_draft_operation(
            "iaxDraftAddSource", c_uint64(int(handle)), ctypes.byref(source))

    def write(self, path):
        """Writes the document atomically and returns path, bytes, sha256 and status."""
        output_path = Path(path)
        path_utf8 = str(output_path).encode("utf-8")
        io_status = c_int32(0)
        self._invoke_native_draft_operation(
            "iaxDraftWrite", path_utf8, ctypes.byref(io_status))
        warning = self.library.last_error(self._session) or None
        encoded_drawing = output_path.read_bytes()
        return {
            "path": str(output_path.resolve()),
            "bytes": len(encoded_drawing),
            "sha256": hashlib.sha256(encoded_drawing).hexdigest(),
            "io_status": int(io_status.value),
            "warning": warning,
        }


_DRAFT_CAPABILITIES = (
    ("iax.draft.new", "iax.Draft", "library=None", "Draft"),
    ("iax.draft.document", "iax.Draft.set_document",
     "project_id, sheet_id, revision, view_spec", "Draft"),
    ("iax.draft.sheet", "iax.Draft.set_sheet",
     "sheet_type, scale, projector_version, rule_catalog_id, rule_catalog_version, views", "Draft"),
    ("iax.draft.layer", "iax.Draft.add_layer", "name, color=None, line_weight=None", "Draft"),
    ("iax.draft.text_style", "iax.Draft.add_text_style",
     "name, typeface, file_name, big_font, is_shape_file, bold, italic, charset, pitch_and_family",
     "Draft"),
    ("iax.draft.line", "iax.Draft.add_line",
     "start, end, layer, color, line_weight", "Draft"),
    ("iax.draft.polyline", "iax.Draft.add_polyline",
     "vertices, closed, elevation, layer, color, line_weight", "Draft"),
    ("iax.draft.text", "iax.Draft.add_text",
     "position, contents, height, rotation_degrees, width_factor, text_style, layer, color, line_weight",
     "Draft"),
    ("iax.draft.source", "iax.Draft.add_source",
     "handle, kind, role, element_id, geometry_id, column_id, field_id, key, rule_id, rule_version, referent",
     "Draft"),
    ("iax.draft.write", "iax.Draft.write", "path", "Draft"),
)


def discover_draft(prefix=""):
    """Describes the .iaxp draft write calls for a harness."""
    return [{"id": name, "call_kind": "direct", "python_direct": path,
             "parameters": parameters, "receiver": receiver}
            for name, path, parameters, receiver in _DRAFT_CAPABILITIES
            if name.startswith(prefix)]
