"""Transform explicitly registered geographic and projected project positions."""

from dataclasses import dataclass
from math import isfinite

from .project_manifest import ManifestError, inspect_spatial_reference, read_manifest


def _finite(values):
    try:
        return all(type(value) in (float, int) and isfinite(value) for value in values)
    except OverflowError:
        return False


@dataclass(frozen=True)
class GaussKruger:
    central_meridian_deg: float
    false_easting_m: float
    false_northing_m: float

    def __post_init__(self):
        if (not _finite((self.central_meridian_deg, self.false_easting_m, self.false_northing_m))
                or not -180 <= self.central_meridian_deg <= 180):
            raise ManifestError("Gauss-Kruger parameters must be finite with the meridian in degrees.")

    def parameters(self):
        return dict(central_meridian_deg=self.central_meridian_deg, false_easting=self.false_easting_m,
                    false_northing=self.false_northing_m)


@dataclass(frozen=True)
class CoordinateSystem:
    frame: str
    horizontal_datum: str
    vertical_datum: str
    semi_major_m: float
    semi_minor_m: float
    projection: GaussKruger | None = None
    map_unit_to_meters: float = 1.0
    epsg: int | None = None
    local_to_grid_m: tuple[float, ...] | None = None

    def __post_init__(self):
        if any(not isinstance(value, str) or not value.strip()
               for value in (self.frame, self.horizontal_datum, self.vertical_datum)):
            raise ManifestError("Declare the frame and both datum names explicitly.")
        if (not _finite((self.semi_major_m, self.semi_minor_m, self.map_unit_to_meters))
                or not 0 < self.semi_minor_m <= self.semi_major_m or self.map_unit_to_meters <= 0):
            raise ManifestError("Declare valid ellipsoid axes and a positive map unit scale.")
        if self.projection is None and self.map_unit_to_meters != 1:
            raise ManifestError("Geographic longitude and latitude are degrees.")
        if self.projection is not None and not isinstance(self.projection, GaussKruger):
            raise ManifestError("The available native projected coordinate method is Gauss-Kruger.")
        if self.epsg is not None and (type(self.epsg) is not int or self.epsg < 1):
            raise ManifestError("EPSG must be a positive integer when declared.")
        if self.local_to_grid_m is not None:
            matrix = self.local_to_grid_m
            if (self.projection is None or not isinstance(matrix, (tuple, list)) or len(matrix) != 16 or not _finite(matrix)
                    or tuple(matrix[12:]) != (0, 0, 0, 1)):
                raise ManifestError("Local registration needs a projected grid and a finite affine 4×4 matrix.")


@dataclass(frozen=True)
class VerticalControl:
    """A surveyed local datum offset in metres, with provenance and validity bounds."""

    source: str
    target: str
    offset_m: float
    uncertainty_m: float
    control_id: str
    bounds_deg: tuple[float, float, float, float]  # west, south, east, north

    def __post_init__(self):
        if (any(not isinstance(value, str) or not value.strip() for value in (self.source, self.target, self.control_id))
                or self.source == self.target or not _finite((self.offset_m, self.uncertainty_m))
                or self.uncertainty_m < 0 or not isinstance(self.bounds_deg, (tuple, list))
                or len(self.bounds_deg) != 4 or not _finite(self.bounds_deg)):
            raise ManifestError("A vertical control needs distinct datums, provenance, offset, uncertainty and bounds.")
        west, south, east, north = self.bounds_deg
        if not (-180 <= west < east <= 180 and -90 <= south < north <= 90):
            raise ManifestError("Vertical control bounds must be ordered geographic coordinates in degrees.")


def transform_points(points, source, target, *, vertical_control=None):
    """Transform geographic, projected or explicitly registered local XYZ positions."""
    from iam_algorithms import IamError, direct

    datum = (source.horizontal_datum, source.semi_major_m, source.semi_minor_m)
    if datum != (target.horizontal_datum, target.semi_major_m, target.semi_minor_m):
        raise ManifestError("The source and target need the same registered horizontal datum and ellipsoid.")
    delta = 0.0
    if source.vertical_datum != target.vertical_datum:
        if vertical_control is None:
            raise ManifestError("Different vertical datums need a surveyed vertical control.")
        datums = source.vertical_datum, target.vertical_datum
        pair = vertical_control.source, vertical_control.target
        if datums not in (pair, pair[::-1]):
            raise ManifestError("The vertical control does not cover the requested datums.")
        delta = vertical_control.offset_m if datums == pair else -vertical_control.offset_m
    elif vertical_control is not None:
        raise ManifestError("Specify a vertical control only for a change of datum.")

    ellipsoid = dict(coordinate_frame=datum[0], semi_major_axis=datum[1], semi_minor_axis=datum[2],
                     length_unit="m", unit_to_meters=1.0)
    units = dict(coordinate_frame=datum[0], length_unit="m", unit_to_meters=1.0)
    inverse_target = None
    try:
        if source.local_to_grid_m is not None:
            direct.geometry__transform__matrix_inverse(matrix=list(source.local_to_grid_m), **units)
        if target.local_to_grid_m is not None:
            inverse_target = direct.geometry__transform__matrix_inverse(matrix=list(target.local_to_grid_m), **units)["value"]
    except (IamError, ValueError) as error:
        raise ManifestError("The local project registrations must be invertible.") from error
    transformed = []
    for index, point in enumerate(points):
        if not isinstance(point, (list, tuple)) or len(point) != 3 or not _finite(point):
            raise ManifestError(f"Point {index} must have three finite coordinates.")
        x, y, z = point
        try:
            if source.projection is not None:
                if source.local_to_grid_m is not None:
                    x, y, z = direct.geometry__transform__matrix_apply(
                        matrix=list(source.local_to_grid_m), value=[x, y, z], is_vector=False, **units)["value"]
                else:
                    x, y = x * source.map_unit_to_meters, y * source.map_unit_to_meters
                geographic = direct.geodesy__gauss_kruger__inverse(
                    easting=x, northing=y, height=z,
                    **source.projection.parameters(), **ellipsoid)["value"]
                x, y = geographic["longitude_deg"], geographic["latitude_deg"]
            if not (-180 <= x <= 180 and -90 <= y <= 90):
                raise ManifestError(f"Point {index} is outside geographic coordinate bounds.")
            if vertical_control is not None:
                west, south, east, north = vertical_control.bounds_deg
                if not (west <= x <= east and south <= y <= north):
                    raise ManifestError(f"Point {index} is outside the surveyed vertical control bounds.")
                z += delta
            if target.projection is not None:
                grid = direct.geodesy__gauss_kruger__forward(
                    longitude_deg=x, latitude_deg=y, height=z, **target.projection.parameters(), **ellipsoid)["value"]
                if inverse_target is not None:
                    x, y, z = direct.geometry__transform__matrix_apply(
                        matrix=inverse_target, value=[grid["easting"], grid["northing"], z],
                        is_vector=False, **units)["value"]
                else:
                    x, y = grid["easting"] / target.map_unit_to_meters, grid["northing"] / target.map_unit_to_meters
        except IamError as error:
            raise ManifestError(f"Native projection refused point {index}: {error}") from error
        if not _finite((x, y, z)):
            raise ManifestError(f"Coordinate conversion overflowed for point {index}.")
        transformed.append((x, y, z))
    return dict(points=transformed, source=source.frame, target=target.frame,
                control_id=vertical_control.control_id if vertical_control else None,
                vertical_uncertainty_m=vertical_control.uncertainty_m if vertical_control else 0.0)


def transform_resource_points(manifest_path, resource_id, points, source, target, *, vertical_control=None):
    """Transform source map positions into an explicitly defined project grid in metres."""
    declared = read_manifest(manifest_path).spatial_reference
    if declared is None or (target.frame, target.vertical_datum) != (declared.frame, declared.vertical_datum):
        raise ManifestError("The target frame and vertical datum must match the project declaration.")
    if declared.horizontal_epsg is not None and target.epsg != declared.horizontal_epsg:
        raise ManifestError("The target EPSG code must match the project declaration.")
    if target.projection is None or target.map_unit_to_meters != 1:
        raise ManifestError("The target project grid must use metres.")
    native = inspect_spatial_reference(manifest_path, resource_id)
    if (native.get("frame"), native.get("vertical_datum")) != (source.frame, source.vertical_datum):
        raise ManifestError("The source frame and vertical datum must match the native resource declaration.")
    if native.get("epsg") and source.epsg != native["epsg"]:
        raise ManifestError("The source EPSG code must match the native resource declaration.")
    if source.projection is not None and native.get("map_unit_to_meters", native.get("unit_to_meters")) != source.map_unit_to_meters:
        raise ManifestError("The source map units must match the native resource declaration.")
    return transform_points(points, source, target, vertical_control=vertical_control)


def transform_crs_resource_points(manifest_path, resource_id, points, runtime, *, bounds_deg, height_grid=None,
                                  accuracy_m=None, vertical_accuracy_m=None):
    """Read the resource and project EPSG declarations and return project map positions in metres."""
    declared = read_manifest(manifest_path).spatial_reference
    if declared is None or declared.horizontal_epsg is None:
        raise ManifestError("Declare the target project's horizontal EPSG code before a CRS conversion.")
    if declared.height_grid is not None:
        if height_grid is not None and height_grid != declared.height_grid:
            raise ManifestError("The requested grid differs from the project registration.")
        height_grid = declared.height_grid
    native = inspect_spatial_reference(manifest_path, resource_id)
    if not native.get("epsg") or not native.get("vertical_datum"):
        raise ManifestError("The resource needs a native EPSG code and a declared height datum.")
    source = f"EPSG:{native['epsg']}"
    target = f"EPSG:{declared.horizontal_epsg}"
    source_vertical = native.get("vertical_epsg")
    target_vertical = declared.vertical_epsg
    source_unit = native.get("map_unit_to_meters")
    if height_grid is not None:
        if source_vertical or target_vertical:
            raise ManifestError("Use either the registered height grid or authoritative compound CRS conversion.")
        if (height_grid.source_datum, height_grid.target_datum) != (native["vertical_datum"], declared.vertical_datum):
            raise ManifestError("The registered height grid does not match the resource and project height datums.")
        geographic = f"EPSG:{height_grid.geographic_epsg}"
        first = runtime.transform(points, source, geographic, bounds_deg=bounds_deg, source_unit_m=source_unit)
        corrected = runtime.grid_heights(first["points"], height_grid)
        if (vertical_accuracy_m is not None and (not _finite([vertical_accuracy_m]) or vertical_accuracy_m < 0
                                                 or corrected["accuracy_m"] > vertical_accuracy_m)):
            raise ManifestError("The registered height grid does not meet the requested vertical accuracy.")
        last = runtime.transform(corrected["points"], geographic, target, bounds_deg=bounds_deg, metric_target=True)
        horizontal_accuracy = (first["accuracy_m"], last["accuracy_m"])
        if (accuracy_m is not None and (not _finite([accuracy_m]) or accuracy_m < 0 or None in horizontal_accuracy
                                        or sum(horizontal_accuracy) > accuracy_m)):
            raise ManifestError("The horizontal operations do not establish the requested accuracy.")
        return dict(points=last["points"], source=source, target=target,
                    operations=[first["operation"], last["operation"]],
                    grids=[*first["grids"], corrected["grid"], *last["grids"]],
                    height_grid_sha256=corrected["sha256"], vertical_accuracy_m=corrected["accuracy_m"])
    if vertical_accuracy_m is not None:
        raise ManifestError("A separate vertical accuracy limit needs a registered height grid.")
    if source_vertical:
        source += f"+{source_vertical}"
    if target_vertical:
        target += f"+{target_vertical}"
    if native["vertical_datum"] != declared.vertical_datum and not (source_vertical and target_vertical):
        raise ManifestError("A height datum change needs a registered grid or both authoritative vertical CRS codes.")
    return runtime.transform(points, source, target, bounds_deg=bounds_deg, metric_target=True,
                             accuracy_m=accuracy_m, source_unit_m=source_unit)
