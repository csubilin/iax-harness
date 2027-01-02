"""Use a trusted local PROJ runtime and its matching coordinate database."""

from contextlib import ExitStack, contextmanager, nullcontext
import ctypes as c
from dataclasses import dataclass
import hashlib
from math import degrees, inf, isclose, isfinite
import os
from pathlib import Path
import re

from .project_manifest import ManifestError


_P = c.c_void_p
_S = c.c_char_p
_I = c.c_int
_D = c.c_double
_XYZT = _D * 4  # The four-double PJ_COORD union in proj.h.
_PROJ_GRID_AVAILABILITY_IGNORED = 2
_PROJ_COMPOUND_CRS = 16
_PROJ_PROJECTED_CRS = 15
_PROJ_GEOGRAPHIC_CRS = {12, 13}
_CRS = re.compile(r"EPSG:[1-9][0-9]*(?:\+[1-9][0-9]*)?\Z")
_GRID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:gtx|tif)\Z", re.IGNORECASE)
_SHA256 = re.compile(r"[0-9a-f]{64}\Z")


@dataclass(frozen=True)
class HeightGrid:
    """An explicitly registered height correction grid with a documented error bound."""

    filename: str
    geographic_epsg: int
    source_datum: str
    target_datum: str
    accuracy_m: float
    sha256: str | None = None

    def __post_init__(self):
        if not isinstance(self.filename, str) or not _GRID.fullmatch(self.filename):
            raise ManifestError("Use an approved local GTX or GeoTIFF grid filename.")
        if (type(self.geographic_epsg) is not int or self.geographic_epsg < 1
                or any(not isinstance(value, str) or not value.strip() for value in (self.source_datum, self.target_datum))
                or self.source_datum == self.target_datum or not _finite(self.accuracy_m) or self.accuracy_m < 0):
            raise ManifestError("Register the grid's geographic EPSG, distinct height datums and accuracy.")
        if self.sha256 is not None and (not isinstance(self.sha256, str) or not _SHA256.fullmatch(self.sha256)):
            raise ManifestError("A registered grid SHA-256 must have 64 lowercase hexadecimal characters.")


class OfflineCrs:
    """A local PROJ library with one explicit read-only coordinate data directory."""

    def __init__(self, library, data_directory):
        try:
            library = Path(library).resolve(strict=True)
            self.data_directory = Path(data_directory).resolve(strict=True)
            self.database = (self.data_directory / "proj.db").resolve(strict=True)
            if not self.database.is_file() or self.database.parent != self.data_directory:
                raise ManifestError("The selected coordinate directory must contain its own proj.db.")
            with os.add_dll_directory(str(library.parent)) if os.name == "nt" else nullcontext():
                self._library = c.CDLL(str(library))
        except OSError as error:
            raise ManifestError("Could not load the local PROJ library or its coordinate database.") from error
        self._prefix = "libproj_" if hasattr(self._library, "libproj_proj_context_create") else ""

    def _function(self, name, result, *parameters):
        try:
            function = getattr(self._library, self._prefix + "proj_" + name)
        except AttributeError as error:
            raise ManifestError(f"The local PROJ runtime is missing proj_{name}.") from error
        function.restype = result
        function.argtypes = parameters
        return function

    @contextmanager
    def _session(self):
        # PROJ 8.1 consults the process variable even when passed an empty auxiliary list.
        if os.environ.get("PROJ_AUX_DB"):
            raise ManifestError("The offline transformation context requires PROJ_AUX_DB to be unset.")
        bind = self._function
        context = bind("context_create", _P)()
        if not context:
            raise ManifestError("PROJ could not allocate a transformation context.")
        with ExitStack() as scope:
            scope.callback(bind("context_destroy", _P, _P), context)
            bind("context_set_enable_network", _I, _P, _I)(context, 0)
            if bind("context_is_network_enabled", _I, _P)(context):
                raise ManifestError("PROJ did not disable network access.")
            bind("log_level", _I, _P, _I)(context, 0)
            paths = (_S * 1)(str(self.data_directory).encode("utf-8"))
            bind("context_set_search_paths", None, _P, _I, c.POINTER(_S))(context, 1, paths)
            set_database = bind("context_set_database_path", _I, _P, _S, c.POINTER(_S), c.POINTER(_S))
            if not set_database(context, str(self.database).encode("utf-8"), None, None):
                raise ManifestError("The local PROJ database is missing or is incompatible with this runtime.")
            yield context, scope

    def _own(self, obj, scope, diagnostic):
        if not obj:
            raise ManifestError(diagnostic)
        scope.callback(self._function("destroy", _P, _P), obj)
        return obj

    def _crs(self, context, scope, code):
        if not isinstance(code, str) or not _CRS.fullmatch(code):
            raise ManifestError("Use an EPSG code or an explicit EPSG horizontal+vertical pair.")
        obj = self._function("create", _P, _P, _S)(context, code.encode("ascii"))
        obj = self._own(obj, scope, f"The local coordinate database does not contain {code}.")
        if not self._function("is_crs", _I, _P)(obj):
            raise ManifestError(f"{code} does not identify a coordinate reference system.")
        return obj

    def _axis(self, context, scope, crs, index):
        axes = self._own(self._function("crs_get_coordinate_system", _P, _P, _P)(context, crs), scope,
                         "The selected CRS does not expose a supported coordinate system.")
        count = self._function("cs_get_axis_count", _I, _P, _P)(context, axes)
        if index >= count:
            return None
        unit, direction = _D(), _S()
        string_pointer = c.POINTER(_S)
        axis_info = self._function("cs_get_axis_info", _I, _P, _P, _I, string_pointer, string_pointer,
                                   string_pointer, c.POINTER(_D), string_pointer, string_pointer, string_pointer)
        if not axis_info(context, axes, index, None, None, c.byref(direction), c.byref(unit), None, None, None):
            raise ManifestError("The selected CRS does not supply its axis units.")
        return unit.value, direction.value

    def _layout(self, context, scope, crs):
        bind = self._function
        kind = bind("get_type", _I, _P)(crs)
        if kind == _PROJ_COMPOUND_CRS:
            sub = bind("crs_get_sub_crs", _P, _P, _P, _I)
            horizontal = self._own(sub(context, crs, 0), scope, "The compound CRS is missing its horizontal component.")
            vertical = self._own(sub(context, crs, 1), scope, "The compound CRS is missing its vertical component.")
            height_axis = self._axis(context, scope, vertical, 0)
        else:
            horizontal = crs
            height_axis = self._axis(context, scope, crs, 2)
        horizontal_kind = bind("get_type", _I, _P)(horizontal)
        if horizontal_kind not in _PROJ_GEOGRAPHIC_CRS | {_PROJ_PROJECTED_CRS}:
            raise ManifestError("Use a geographic, projected or equivalent compound EPSG CRS.")
        if height_axis is not None and height_axis[1] != b"up":
            raise ManifestError("The engineering height conversion requires an upward vertical axis.")
        planar_axis = self._axis(context, scope, horizontal, 0) if horizontal_kind == _PROJ_PROJECTED_CRS else None
        return horizontal, planar_axis[0] if planar_axis else None, height_axis[0] if height_axis else None

    def _grid_path(self, filename):
        if Path(filename).name != filename or filename in {".", ".."}:
            raise ManifestError("PROJ returned a grid outside the approved coordinate directory.")
        path = self.data_directory / filename
        if not path.is_file() or path.resolve().parent != self.data_directory:
            raise ManifestError(f"Required offline grid is missing: {filename}.")
        return path

    def _operation(self, context, scope, source, target, bounds):
        bind = self._function
        factory = bind("create_operation_factory_context", _P, _P, _S)(context, None)
        if not factory:
            raise ManifestError("PROJ could not create an operation selector.")
        scope.callback(bind("operation_factory_context_destroy", None, _P), factory)
        bind("operation_factory_context_set_area_of_interest", None, _P, _P, *([_D] * 4))(context, factory, *bounds)
        bind("operation_factory_context_set_allow_ballpark_transformations", None, _P, _P, _I)(context, factory, 0)
        bind("operation_factory_context_set_grid_availability_use", None, _P, _P, _I)(
            context, factory, _PROJ_GRID_AVAILABILITY_IGNORED)
        choices = bind("create_operations", _P, _P, _P, _P, _P)(context, source, target, factory)
        if not choices:
            raise ManifestError("No authoritative CRS operation covers the requested area in the local database.")
        scope.callback(bind("list_destroy", None, _P), choices)
        operation = self._own(bind("list_get", _P, _P, _P, _I)(context, choices, 0), scope,
                              "No authoritative CRS operation covers the requested area in the local database.")
        grid_count = bind("coordoperation_get_grid_used_count", _I, _P, _P)(context, operation)
        if grid_count < 0:
            raise ManifestError("PROJ could not establish the selected operation's grid requirements.")
        get_grid = bind("coordoperation_get_grid_used", _I, _P, _P, _I, *([c.POINTER(_S)] * 4),
                        *([c.POINTER(_I)] * 3))
        grids = []
        for index in range(grid_count):
            name = _S()
            available = _I()
            if (not get_grid(context, operation, index, c.byref(name), None, None, None, None, None, c.byref(available))
                    or not name.value):
                raise ManifestError("PROJ could not identify a required transformation grid.")
            filename = name.value.decode("utf-8")
            self._grid_path(filename)
            if not available.value:
                raise ManifestError(f"PROJ could not use required local grid {filename}.")
            grids.append(filename)
        if not bind("coordoperation_is_instantiable", _I, _P, _P)(context, operation):
            raise ManifestError("The selected authoritative CRS operation is unavailable offline.")
        definition = bind("as_proj_string", _S, _P, _P, _I, c.POINTER(_S))(context, operation, 0, None)
        if definition and b"+t_epoch=" in definition:
            raise ManifestError("This dynamic datum operation requires a coordinate epoch.")
        name = bind("get_name", _S, _P)(operation).decode("utf-8")
        accuracy = bind("coordoperation_get_accuracy", _D, _P, _P)(context, operation)
        normalized = self._normalize(context, scope, operation)
        return normalized, name, (accuracy if accuracy >= 0 else None), grids

    def _normalize(self, context, scope, operation):
        return self._own(self._function("normalize_for_visualization", _P, _P, _P)(context, operation), scope,
                         "PROJ could not normalize the coordinate axes.")

    def _apply(self, context, operation, points, direction=1):
        coordinates = (_XYZT * len(points))(*(_XYZT(*point, inf) for point in points))
        status = self._function("trans_array", _I, _P, _I, c.c_size_t, c.POINTER(_XYZT))(
            operation, direction, len(points), coordinates)
        result = [tuple(row[:3]) for row in coordinates]
        if status or any(not all(map(isfinite, point)) for point in result):
            diagnostic = self._function("context_errno_string", _S, _P, _I)(context, status) if status else None
            message = diagnostic.decode("utf-8") if diagnostic else "invalid native coordinate"
            raise ManifestError(f"PROJ refused the coordinate batch: {message}.")
        return result

    def _geographic(self, context, scope, horizontal, planar_unit, points):
        bind = self._function
        if planar_unit is not None:
            geographic = self._own(bind("crs_get_geodetic_crs", _P, _P, _P)(context, horizontal), scope,
                                   "The source CRS does not expose a geographic base for area validation.")
            create = bind("create_crs_to_crs_from_pj", _P, _P, _P, _P, _P, c.POINTER(_S))
            operation = self._own(create(context, horizontal, geographic, None, None), scope,
                                  "PROJ could not recover the source geographic positions.")
            points = self._apply(context, self._normalize(context, scope, operation), points)
        meridian = self._own(bind("get_prime_meridian", _P, _P, _P)(context, horizontal), scope,
                             "The source CRS does not declare a prime meridian.")
        angle, units = _D(), _D()
        params = bind("prime_meridian_get_parameters", _I, _P, _P, c.POINTER(_D), c.POINTER(_D), c.POINTER(_S))
        if not params(context, meridian, c.byref(angle), c.byref(units), None):
            raise ManifestError("PROJ could not resolve the source prime meridian.")
        offset = degrees(angle.value * units.value)
        return [(x + offset, y, z) for x, y, z in points] if offset else points

    def transform(self, points, source, target, *, bounds_deg, accuracy_m=None, metric_target=False, source_unit_m=None):
        """Transform native EPSG coordinates ordered east/north/up, with explicit area and accuracy policy."""
        points = _points(points)
        bounds = _bounds(bounds_deg)
        with self._session() as (context, scope):
            source_crs = self._crs(context, scope, source)
            target_crs = self._crs(context, scope, target)
            horizontal, planar_unit, source_height = self._layout(context, scope, source_crs)
            _, target_planar, target_height = self._layout(context, scope, target_crs)
            if source_unit_m is not None and (planar_unit is None or not isclose(planar_unit, source_unit_m, rel_tol=1e-12)):
                raise ManifestError("The source map units disagree with the native CRS axis units.")
            if (source_height is None) != (target_height is None):
                raise ManifestError("For height conversion use explicit 3D or compound CRS definitions at both ends.")
            if metric_target and (target_planar != 1 or target_height not in (None, 1)):
                raise ManifestError("The project target CRS must have projected metre axes and metre heights.")
            _inside(self._geographic(context, scope, horizontal, planar_unit, points), bounds)
            operation, name, accuracy, grids = self._operation(context, scope, source_crs, target_crs, bounds)
            if accuracy_m is not None and (not _finite(accuracy_m) or accuracy_m < 0 or accuracy is None
                                           or accuracy > accuracy_m):
                raise ManifestError("The selected CRS operation does not meet the requested accuracy.")
            return dict(points=self._apply(context, operation, points), operation=name,
                        accuracy_m=accuracy, grids=grids, source=source, target=target)

    def grid_heights(self, points, grid, *, inverse=False):
        """Apply a registered GTX/GeoTIFF correction in its geographic CRS, ordered lon/lat/height metres."""
        points = _points(points)
        _inside(points, (-180, -90, 180, 90))
        digest = self._grid_digest(grid.filename)
        if grid.sha256 is not None and digest != grid.sha256:
            raise ManifestError(f"The registered SHA-256 does not match height grid {grid.filename}.")
        with self._session() as (context, scope):
            crs = self._crs(context, scope, f"EPSG:{grid.geographic_epsg}")
            if self._function("get_type", _I, _P)(crs) not in _PROJ_GEOGRAPHIC_CRS:
                raise ManifestError("Register vertical grids with a geographic EPSG CRS.")
            pipeline = ("+proj=pipeline +step +proj=unitconvert +xy_in=deg +xy_out=rad "
                        f"+step +proj=vgridshift +grids={grid.filename} +multiplier=1 "
                        "+step +proj=unitconvert +xy_in=rad +xy_out=deg")
            operation = self._own(self._function("create", _P, _P, _S)(context, pipeline.encode("ascii")), scope,
                                  f"PROJ could not open the registered height grid {grid.filename}.")
            shifted = self._apply(context, operation, points, -1 if inverse else 1)
        if self._grid_digest(grid.filename) != digest:
            raise ManifestError(f"The height grid changed during the conversion: {grid.filename}.")
        return dict(points=shifted, accuracy_m=grid.accuracy_m, grid=grid.filename, sha256=digest,
                    source_datum=grid.target_datum if inverse else grid.source_datum,
                    target_datum=grid.source_datum if inverse else grid.target_datum)

    def _grid_digest(self, filename):
        try:
            with self._grid_path(filename).open("rb") as stream:
                digest = hashlib.sha256()
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
                return digest.hexdigest()
        except OSError as error:
            raise ManifestError(f"Could not read the registered height grid {filename}.") from error


def _points(points):
    result = []
    for point in points:
        if not isinstance(point, (tuple, list)) or len(point) != 3 or not all(map(_finite, point)):
            raise ManifestError("Provide positions with three finite numeric coordinates.")
        result.append(tuple(point))
    return result


def _bounds(bounds):
    if not isinstance(bounds, (tuple, list)) or len(bounds) != 4 or not all(map(_finite, bounds)):
        raise ManifestError("Provide four finite geographic bounds in degrees.")
    west, south, east, north = bounds
    if not (-180 <= west < east <= 180 and -90 <= south < north <= 90):
        raise ManifestError("Provide ordered geographic bounds in degrees.")
    return west, south, east, north


def _finite(value):
    try:
        return type(value) in (float, int) and isfinite(value)
    except OverflowError:
        return False


def _inside(points, bounds):
    west, south, east, north = bounds
    if any(not (west <= x <= east and south <= y <= north) for x, y, _ in points):
        raise ManifestError("A position is outside the registered transformation area.")
