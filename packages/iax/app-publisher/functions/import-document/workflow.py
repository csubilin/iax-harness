#!/usr/bin/env python3
"""Import drawings and mining data using the native tools bundled with the app."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

DRAWING_SOURCES = {'.dwg', '.dxf'}
MINE_SOURCES = {'.dmb', '.dmf', '.dmg'}
EXTERNAL_SOURCES = {
    'datamine': {'.dm'},
    'micromine': {'.dat', '.str'},
    'surpac': {'.dtm', '.str'},
    'minesight': {'.msr'},
    '3dmine': {'.3dm', '.3ds', '.blk'},
}
PRODUCT_SUFFIX = {'.dwg': '.iaxp', '.dxf': '.iaxp', '.dmb': '.iamh'}
LOG_TAIL_LENGTH = 4000
REPORT_LIMIT = 1024 * 1024


class WorkflowError(RuntimeError):
    """The request cannot be answered with the files it supplied."""


def _app_root() -> Path:
    # <app>/workflows/<name>/workflow.py
    return Path(__file__).resolve().parents[2]


def _base_directory() -> Path:
    """Where a relative path the dialog takes is resolved: the app workspace."""
    configured = os.environ.get('IAX_EXECUTION_WORKSPACE')
    if configured:
        return Path(configured)
    return _app_root() / 'workspace'


def _path(value: str) -> Path:
    path = Path(value).expanduser()
    if path.is_absolute():
        return path
    return (_base_directory() / path).resolve()


def _executable(stem: str) -> Path:
    name = stem + ('.exe' if os.name == 'nt' else '')
    path = _app_root() / name
    if not path.is_file():
        raise WorkflowError('the importer is not installed beside this app: %s' % path)
    return path


def _tail(log) -> str:
    length = log.seek(0, os.SEEK_END)
    log.seek(max(0, length - LOG_TAIL_LENGTH))
    return log.read().decode('utf-8', 'replace').strip()


def _source_path(kwargs, directory) -> Path:
    raw = kwargs.get('source')
    if not isinstance(raw, str) or not raw.strip():
        raise WorkflowError('source is required')
    source = _path(raw)
    if not (source.is_dir() if directory else source.is_file()):
        raise WorkflowError('source does not exist as a %s: %s' %
                            ('directory' if directory else 'file', source))
    return source


def _part(kwargs):
    value = kwargs.get('part')
    if value is None or value == '':
        return None
    if value not in ('mining', 'drawing'):
        raise WorkflowError('part must be "mining" or "drawing", not %r' % (value,))
    return value


def _product(source: Path, part, kwargs, format=None, directory=False, additional=()):
    """The product path and the importer that writes it."""
    suffix = source.suffix.lower()
    block_only = format == '3dmine' and not directory and all(
        file.suffix.lower() == '.blk' for file in (source, *additional))
    if format in EXTERNAL_SOURCES:
        tool = 'IaxMiningDataImportTool'
        extension = '.iamh' if block_only else '.iam'
    elif suffix in DRAWING_SOURCES:
        tool = 'IaxDwgTool' if suffix == '.dwg' else 'IaxDxfTool'
        extension = '.iaxp'
        part = None
    elif suffix in MINE_SOURCES:
        tool = 'IamImportTool'
        extension = PRODUCT_SUFFIX.get(suffix)
        if extension is None:  # .dmf / .dmg carry both halves
            extension = '.iaxp' if part == 'drawing' else '.iam'
    else:
        raise WorkflowError('unsupported source type: %s' % source.name)
    given = kwargs.get('out')
    if given is not None and given != '':
        if not isinstance(given, str):
            raise WorkflowError('out, when given, must be a path')
        product = _path(given)
    else:
        if directory or additional:
            raise WorkflowError('out is required for directory and multi-file imports')
        # The Import plugin's naming rule: the source's directory and stem, and
        # a .dmg keeps its suffix so it cannot overwrite the .dmf import beside it.
        stem = source.name if suffix == '.dmg' else source.stem
        product = source.with_name(stem + extension)
    valid = {extension}
    if block_only:
        valid.add('.iam')
    if directory and format == '3dmine':
        valid.add('.iamh')
    if product.suffix.lower() not in valid:
        raise WorkflowError('out must end in %s' % ' or '.join(sorted(valid)))
    if not product.parent.is_dir():
        raise WorkflowError('the product directory does not exist: %s' % product.parent)
    return product, tool, part


def _format(source, directory, hint):
    if hint not in (None, '', 'auto'):
        if hint not in (*EXTERNAL_SOURCES, 'dimine', 'drawing'):
            raise WorkflowError('unsupported format: %s' % hint)
        return hint
    if directory:
        raise WorkflowError('directory imports require an explicit format')
    extension = source.suffix.lower()
    if extension == '.str':
        raise WorkflowError('choose micromine or surpac for a .str file')
    return next((name for name, suffixes in EXTERNAL_SOURCES.items() if extension in suffixes),
                'drawing' if extension in DRAWING_SOURCES else 'dimine')


def _additional_sources(value):
    if value is None:
        return []
    if isinstance(value, str):
        value = [line.strip() for line in value.splitlines() if line.strip()]
    if not isinstance(value, list) or len(value) > 255 or any(
            not isinstance(line, str) or not line.strip() for line in value):
        raise WorkflowError('additionalSources must contain at most 255 paths')
    return [_path(line) for line in value]


def _arguments(source, directory, format, additional, part, kwargs):
    extensions = EXTERNAL_SOURCES.get(format)
    files = (source, *additional)
    companion = kwargs.get('companion')
    if companion not in (None, '') and not isinstance(companion, str):
        raise WorkflowError('companion must be a path')
    if (directory and (format in ('drawing', 'dimine', 'datamine') or additional or companion)):
        raise WorkflowError('directory imports require a supported format and no additional files')
    if not directory:
        supported = extensions or (MINE_SOURCES if format == 'dimine' else DRAWING_SOURCES)
        if not all(file.suffix.lower() in supported for file in files):
            raise WorkflowError('file extension does not match %s' % format)
    if extensions is None and additional:
        raise WorkflowError('%s imports one file at a time' % format)
    if part is not None and extensions is not None:
        raise WorkflowError('part is a Dimine option')
    argv = ['--format', format] if extensions is not None else []
    if directory:
        argv += ['--directory', str(source)]
    else:
        for file in files:
            argv += ['--import', str(file)]
    if part is not None and format == 'dimine':
        argv += ['--part', part]
    if companion:
        if format not in ('datamine', 'micromine'):
            raise WorkflowError('companion is available for DataMine and MicroMine pairs')
        argv += ['--companion', str(_path(companion))]
    for name, flag in (('projectId', '--project-id'), ('projectName', '--project-name'),
                       ('metresPerUnit', '--metres-per-unit'), ('maxCells', '--max-cells'),
                       ('batchRows', '--batch-rows')):
        value = kwargs.get(name)
        if value is None or value == '':
            continue
        if name == 'maxCells' or name == 'batchRows':
            block = format == '3dmine' and (directory or any(
                file.suffix.lower() == '.blk' for file in files))
            if not block and not (format == 'dimine' and source.suffix.lower() == '.dmb'):
                raise WorkflowError('%s requires block-model inputs' % name)
            limit = 100000000 if name == 'maxCells' else 65536
            if type(value) not in (int, float) or not 1 <= value <= limit or int(value) != value:
                raise WorkflowError('%s must be an integer from 1 to %s' % (name, limit))
            value = int(value)
        elif extensions is None:
            raise WorkflowError('%s applies to the external mining formats' % name)
        elif name == 'metresPerUnit':
            if type(value) not in (int, float) or not 0 < value <= sys.float_info.max:
                raise WorkflowError('metresPerUnit must be a finite positive number')
        elif not isinstance(value, str) or not value.strip() or '\0' in value:
            raise WorkflowError('%s must be a nonempty string' % name)
        argv += [flag, str(value)]
    return argv


def _read_report(report_path: Path):
    """The importer's key=value report, folded like the Import plugin does."""
    try:
        with report_path.open('rb') as stream:
            data = stream.read(REPORT_LIMIT + 1)
    except OSError:
        return None
    if len(data) > REPORT_LIMIT:
        return None
    report = {}
    counted = {'dropped': {}, 'lost': {}}
    for line in data.decode('utf-8', 'replace').splitlines():
        key, separator, raw = line.partition('=')
        if not separator or not key:
            continue
        value = int(raw) if len(raw) <= 17 and re.fullmatch(r'-?[0-9]+', raw) else raw
        for group in ('dropped', 'lost'):
            prefix = group + '.'
            if key.startswith(prefix):
                if isinstance(value, int):
                    counted[group][key[len(prefix):]] = value
                break
        else:
            report[key] = value
    for group, entries in counted.items():
        if entries:
            report[group] = entries
    return report


def run(**kwargs):
    mode = kwargs.get('sourceMode') or 'file'
    if mode not in ('file', 'directory'):
        raise WorkflowError('sourceMode must be file or directory')
    directory = mode == 'directory'
    source = _source_path(kwargs, directory)
    format = _format(source, directory, kwargs.get('format'))
    additional = _additional_sources(kwargs.get('additionalSources'))
    part = _part(kwargs)
    argv = _arguments(source, directory, format, additional, part, kwargs)
    product, tool, _ = _product(source, part, kwargs, format, directory, additional)
    overwrite = kwargs.get('overwrite')
    if overwrite is None:
        overwrite = format not in EXTERNAL_SOURCES
    if type(overwrite) is not bool:
        raise WorkflowError('overwrite must be a boolean')
    if not overwrite and product.exists():
        raise WorkflowError('the product already exists: %s' % product)
    command = [str(_executable(tool)), *argv, '--out']
    with tempfile.TemporaryDirectory(prefix='.iax-convert-', dir=product.parent) as staging:
        staged = Path(staging) / product.name
        with tempfile.TemporaryFile(dir=staging) as log:
            process = subprocess.run(
                [*command, str(staged)], stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            if process.returncode != 0:
                raise WorkflowError('the importer failed (exit %s). %s' % (process.returncode, _tail(log)))
        if not staged.is_file():
            raise WorkflowError('the importer reported success but wrote no product: %s' % product)
        report = _read_report(Path(str(staged) + '.report'))
        size = staged.stat().st_size
        if overwrite:
            os.replace(staged, product)
        else:
            try:
                os.link(staged, product)
            except FileExistsError as error:
                raise WorkflowError('the product already exists: %s' % product) from error
    return {
        'source': str(source),
        'out': str(product),
        'exit_code': process.returncode,
        'command': ' '.join([*command, str(product)]),
        'report': report,
        'artifacts': [{
            'path': str(product),
            'bytes': size,
            'role': 'document',
        }],
    }
