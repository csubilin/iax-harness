"""Native block-model lookups on an immutable Host snapshot."""

import ctypes
from array import array
import json
import sys
from threading import RLock

from . import _abi


NO_LEAF = 2**64 - 1
MAX_QUERY_ROWS = 65536


def _view(values, size, dtype):
    return memoryview(values).cast("B")[:size * ctypes.sizeof(values._type_)].cast(dtype).toreadonly()


def _double_records(records, width, limit):
    try:
        view = memoryview(records)
    except TypeError:
        values = array("d")
        for row in records:
            if len(values) == width * limit:
                raise ValueError("too many rows in one query")
            if width == 1:
                values.append(row)
            elif len(row) == width:
                values.extend(row)
            else:
                raise ValueError(f"each row must contain {width} values")
        view = memoryview(values)
    record_size = width * ctypes.sizeof(ctypes.c_double)
    if (view.format != "d" or not view.c_contiguous or view.ndim not in (1, 2)
            or view.ndim == 2 and view.shape[1] != width or view.nbytes % record_size):
        raise ValueError(f"input must be native contiguous float64 rows of width {width}")
    count = view.nbytes // record_size
    if count > limit:
        raise ValueError("too many rows in one query")
    buffer = ctypes.c_double * (width * count)
    # ctypes borrows writable buffers. A read-only input needs one bounded copy.
    return (buffer.from_buffer_copy(view) if view.readonly else buffer.from_buffer(view)), count


def _rows(values):
    try:
        view = memoryview(values)
    except TypeError:
        rows = array("Q")
        for row in values:
            if len(rows) == MAX_QUERY_ROWS:
                raise ValueError("too many rows in one set")
            rows.append(row)
        view = memoryview(rows)
    if view.ndim != 1 or not view.c_contiguous or view.itemsize != 8 or view.format not in ("Q", "L"):
        raise ValueError("row sets require a one-dimensional native contiguous uint64 buffer")
    count = len(view)
    if count > MAX_QUERY_ROWS:
        raise ValueError("too many rows in one set")
    buffer = ctypes.c_uint64 * count
    return (buffer.from_buffer_copy(view) if view.readonly else buffer.from_buffer(view)), count


def _id(value):
    if not isinstance(value, str) or not value or "\x00" in value:
        raise ValueError("expected a nonempty resource id without NUL")
    return value.encode("utf-8")


class BlockSpatialIndex:
    """Snapshot-owned native index. Construct with Port.build_block_spatial_index."""

    def __init__(self, library, project, model_id):
        self._lock = RLock()
        self._library = library
        self._handle = ctypes.c_void_p()
        create = getattr(library.lib, "iamBlockSpatialCreate", None)
        if create is None:
            raise _abi.IamError(_abi.UNSUPPORTED, "Block spatial queries require an updated IamC library.")
        revision, count = ctypes.c_uint64(), ctypes.c_uint64()
        library.check(create(project, _id(model_id), ctypes.byref(self._handle),
                             ctypes.byref(revision), ctypes.byref(count)), "building block spatial index")
        self._metadata = {"model_id": model_id, "revision": revision.value, "leaf_count": count.value}

    def _open_handle(self):
        if not self._handle:
            raise RuntimeError("block spatial index is closed")
        return self._handle

    def close(self):
        with self._lock:
            if self._handle:
                self._library.lib.iamBlockSpatialRelease(self._handle)
                self._handle = ctypes.c_void_p()

    def __del__(self):
        if getattr(self, "_handle", None):
            self.close()

    def __enter__(self):
        self._open_handle()
        return self

    def __exit__(self, *_):
        self.close()

    def locate(self, points, *, space="uvw"):
        """Locate points in half-open cells and return aligned uint64 rows."""
        if space not in ("uvw", "project"):
            raise ValueError("space must be uvw or project")
        xyz, count = _double_records(points, 3, MAX_QUERY_ROWS)
        rows = (ctypes.c_uint64 * count)()
        with self._lock:
            self._library.check(self._library.lib.iamBlockSpatialLocate(
                self._open_handle(), xyz, count, int(space == "project"), rows), "locating block points")
        return {**self._metadata, "space": space, "no_leaf": NO_LEAF, "rows": _view(rows, count, "Q")}

    def query_box(self, lower, upper, *, max_rows=4096):
        """Query positive-volume overlaps in U/V/W source units, with leaf bounds and m³."""
        if len(lower) != 3 or len(upper) != 3:
            raise ValueError("lower and upper must contain three coordinates")
        if isinstance(max_rows, bool) or not isinstance(max_rows, int) or not 1 <= max_rows <= MAX_QUERY_ROWS:
            raise ValueError("max_rows must be in 1..65536")
        box = (ctypes.c_double * 6)(*lower, *upper)
        rows = (ctypes.c_uint64 * max_rows)()
        bounds = (ctypes.c_double * (6 * max_rows))()
        volumes, fractions = (ctypes.c_double * max_rows)(), (ctypes.c_double * max_rows)()
        actual = ctypes.c_size_t()
        with self._lock:
            self._library.check(self._library.lib.iamBlockSpatialQueryBox(
                self._open_handle(), box, max_rows, rows, bounds, volumes, fractions, ctypes.byref(actual)),
                "querying block box overlaps")
        count = actual.value
        return {**self._metadata, "space": "uvw", "rows": _view(rows, count, "Q"),
                "leaf_bounds": _view(bounds, 6 * count, "d"), "volumes_m3": _view(volumes, count, "d"),
                "fractions": _view(fractions, count, "d")}

    def topology(self, rows, *, connectivity="face", max_step_m=None, max_edges=65536):
        """Return induced contact graph and component representatives on selected leaf rows."""
        rules = {"face": 2, "edge": 1, "point": 0}
        if connectivity not in rules:
            raise ValueError("connectivity must be face, edge or point")
        if isinstance(max_edges, bool) or not isinstance(max_edges, int) or not 1 <= max_edges <= 1000000:
            raise ValueError("max_edges must be in 1..1000000")
        ids, count = _rows(rows)
        # Keep the returned row mapping immutable even when the caller supplied
        # a writable array.
        ids = type(ids).from_buffer_copy(ids)
        endpoints = (ctypes.c_uint32 * (2 * max_edges))()
        dimensions = (ctypes.c_uint8 * max_edges)()
        areas, lengths = ((ctypes.c_double * max_edges)() for _ in range(2))
        bounds = (ctypes.c_double * (6 * max_edges))()
        components = (ctypes.c_uint32 * count)()
        centres = (ctypes.c_double * (3 * count))()
        actual = ctypes.c_size_t()
        with self._lock:
            native = getattr(self._library.lib, "iamBlockSpatialTopology", None)
            if native is None:
                raise _abi.IamError(_abi.UNSUPPORTED, "Block topology requires an updated IamC library.")
            self._library.check(native(self._open_handle(), ids, count, rules[connectivity],
                sys.float_info.max if max_step_m is None else max_step_m, max_edges,
                endpoints, dimensions, areas, lengths, bounds, components, centres, ctypes.byref(actual)),
                "building block leaf topology")
        size = actual.value
        return {**self._metadata, "space": "uvw", "connectivity": connectivity,
                "rows": _view(ids, count, "Q"), "endpoints": _view(endpoints, 2 * size, "I"),
                "dimensions": _view(dimensions, size, "B"), "areas_m2": _view(areas, size, "d"),
                "lengths_m": _view(lengths, size, "d"), "contact_bounds": _view(bounds, 6 * size, "d"),
                "components": _view(components, count, "I"), "centres": _view(centres, 3 * count, "d")}

    def row_set(self, left, right, *, operation):
        """Set algebra over sorted unique leaf rows from this same index."""
        operations = {"union": 0, "intersection": 1, "difference": 2}
        if operation not in operations:
            raise ValueError("operation must be union, intersection or difference")
        a, count_a = _rows(left)
        b, count_b = _rows(right)
        capacity = min(count_a + count_b, MAX_QUERY_ROWS)
        output = (ctypes.c_uint64 * capacity)()
        actual = ctypes.c_size_t()
        with self._lock:
            self._library.check(self._library.lib.iamBlockSpatialRowSet(self._open_handle(), operations[operation],
                a, count_a, b, count_b, output, capacity, ctypes.byref(actual)), "combining block leaf rows")
        return {**self._metadata, "rows": _view(output, actual.value, "Q")}

    def remap_boxes(self, boxes, value_column_id, *, density_column_id=None, target_to_source=None):
        """Aggregate source attributes into boxes, optionally transformed into source UVW."""
        targets, count = _double_records(boxes, 6, 256)
        if target_to_source is None:
            name, extra = "iamBlockSpatialRemap", ()
        else:
            matrix, size = _double_records(target_to_source, 4, 3)
            if size != 3:
                raise ValueError("target_to_source must have three rows of four coordinates")
            name, extra = "iamBlockSpatialRemapTransformed", (matrix,)
        with self._lock:
            return self._remap(name, count, value_column_id, density_column_id,
                               self._open_handle(), targets, count, *extra)

    def remap_model_rows(self, target, rows, value_column_id, *, density_column_id=None):
        """Transfer to sorted active leaf rows of a target index from the same snapshot."""
        if not isinstance(target, BlockSpatialIndex) or target._library.lib._handle != self._library.lib._handle:
            raise TypeError("target must be a block spatial index from the same native library")
        ids, count = _rows(rows)
        if not 1 <= count <= 256:
            raise ValueError("target rows require 1..256 indices")
        ids = type(ids).from_buffer_copy(ids)
        first, second = sorted((self, target), key=id)
        with first._lock, second._lock:
            report = self._remap("iamBlockSpatialRemapModel", count, value_column_id, density_column_id,
                                 self._open_handle(), target._open_handle(), ids, count)
        return {**report, "target_model_id": target._metadata["model_id"], "target_rows": _view(ids, count, "Q")}

    def _remap(self, name, count, value_column_id, density_column_id, *native_args):
        covered, valid, weights, means = ((ctypes.c_double * count)() for _ in range(4))
        has_mean = (ctypes.c_uint8 * count)()
        density = None if density_column_id is None else _id(density_column_id)
        native = getattr(self._library.lib, name, None)
        if native is None:
            raise _abi.IamError(_abi.UNSUPPORTED, "Block remapping requires an updated IamC library.")
        self._library.check(native(*native_args, _id(value_column_id), density, covered, valid, weights, means,
                                   has_mean), "remapping block attributes")
        return {**self._metadata, "weight_unit": "m3" if density is None else "t",
                "covered_m3": _view(covered, count, "d"), "valid_m3": _view(valid, count, "d"),
                "weights": _view(weights, count, "d"), "means": _view(means, count, "d"),
                "mean_valid": _view(has_mean, count, "B")}

    def statistics(self, rows, volumes_m3, request):
        """Evaluate filters and generic grouped statistics using measured overlap volumes."""
        ids, count = _rows(rows)
        volumes, size = _double_records(volumes_m3, 1, MAX_QUERY_ROWS)
        if size != count:
            raise ValueError("rows and volumes_m3 must have the same length")
        selected = (ctypes.c_uint64 * count)()
        actual = ctypes.c_size_t()
        report = ctypes.c_void_p()
        payload = json.dumps(request, allow_nan=False).encode("utf-8")
        with self._lock:
            self._library.call("iamBlockSpatialStatistics", self._open_handle(), ids, volumes, count, payload,
                               selected, ctypes.byref(actual), ctypes.byref(report))
        try:
            result = json.loads(ctypes.string_at(report))
        finally:
            self._library.lib.iamBlockModelAnalysisFreeJson(report)
        return {**self._metadata, **result, "rows": _view(selected, actual.value, "Q")}
