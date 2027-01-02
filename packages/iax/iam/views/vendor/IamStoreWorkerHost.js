// The worker side of the Mining .iamh reader.
//
// HDF5 runs here, in its own wasm instance, and the picked File is mounted with
// WORKERFS: the bytes stay in the browser's Blob storage and are read on demand
// instead of being copied into the main thread's MEMFS. The main thread asks
// for pages by dataset and row range; every page is copied out of wasm and
// transferred, because that is the only data the UI actually needs.
importScripts('IamStoreWorker.js');

const MODULE_OPTIONS = {
  // The wasm sits beside this wrapper.
  locateFile: file => file,
  noInitialRun: true,
};

let queue = Promise.resolve();
let mountPoint = '/iam-store';
let storePath = '';
let mounted = false;

function readCString(Module, text) {
  const bytes = new TextEncoder().encode(text);
  const pointer = Module._malloc(bytes.length + 1);
  if (!pointer) throw new Error('out of memory for a store path');
  Module.HEAPU8.set(bytes, pointer);
  Module.HEAPU8[pointer + bytes.length] = 0;
  return pointer;
}

function pageArgs(offset, count) {
  return [offset >>> 0, Math.floor(offset / 0x100000000) >>> 0,
          count >>> 0, Math.floor(count / 0x100000000) >>> 0];
}

async function openStore(Module, message) {
  const name = String(message.name || 'document.iamh').replace(/^.*[\\/]/, '') || 'document.iamh';
  if (!Module.FS.filesystems.WORKERFS)
    throw new Error('this build has no WORKERFS reader');
  Module.FS.mkdir(mountPoint);
  Module.FS.mount(Module.FS.filesystems.WORKERFS,
    { blobs: [{ name, data: message.file }] }, mountPoint);
  mounted = true;
  storePath = `${mountPoint}/${name}`;

  const path = readCString(Module, storePath);
  let status = 0;
  try {
    status = Module._iamStoreOpen(path);
  } finally {
    Module._free(path);
  }
  if (status !== 0)
    throw new Error(`the store could not be opened (status ${status})`);

  const lengthPointer = Module._malloc(4);
  if (!lengthPointer) throw new Error('out of memory for the store manifest');
  let bytes;
  try {
    const pointer = Module._iamStoreManifest(lengthPointer);
    const length = Module.HEAP32[lengthPointer >> 2];
    if (!pointer || length <= 0) throw new Error('the store has no manifest');
    bytes = Module.HEAPU8.slice(pointer, pointer + length);
  } finally {
    Module._free(lengthPointer);
  }
  return { type: 'manifest', name, bytes };
}

function readPage(Module, message) {
  const dataset = readCString(Module, String(message.dataset || ''));
  const lengthPointer = Module._malloc(4);
  const statusPointer = Module._malloc(4);
  if (!dataset || !lengthPointer || !statusPointer) {
    if (dataset) Module._free(dataset);
    if (lengthPointer) Module._free(lengthPointer);
    if (statusPointer) Module._free(statusPointer);
    throw new Error('out of memory for a store page');
  }
  try {
    const [offsetLow, offsetHigh, countLow, countHigh] =
      pageArgs(Number(message.offset) || 0, Number(message.count) || 0);
    const pointer = message.text
      ? Module._iamStoreReadTextPage(dataset, offsetLow, offsetHigh,
          countLow, countHigh, lengthPointer, statusPointer)
      : Module._iamStoreReadPage(dataset, offsetLow, offsetHigh,
          countLow, countHigh, lengthPointer, statusPointer);
    const status = Module.HEAP32[statusPointer >> 2];
    if (!pointer || status !== 0)
      return { type: 'pageError', id: message.id, status };
    const length = Module.HEAP32[lengthPointer >> 2];
    const bytes = Module.HEAPU8.slice(pointer, pointer + length);
    return {
      type: 'page', id: message.id, dataset: message.dataset,
      offset: message.offset, text: !!message.text, bytes,
    };
  } finally {
    Module._free(dataset);
    Module._free(lengthPointer);
    Module._free(statusPointer);
  }
}

const modulePromise = createIamStoreWorker(MODULE_OPTIONS);

self.onmessage = event => {
  const message = event.data || {};
  queue = queue.then(async () => {
    const Module = await modulePromise;
    if (message.type === 'open')
      self.postMessage(await openStore(Module, message));
    else if (message.type === 'page')
      self.postMessage(readPage(Module, message));
    else if (message.type === 'close') {
      Module._iamStoreClose();
      if (mounted) {
        try { Module.FS.unmount(mountPoint); } catch (_) {}
        mounted = false;
      }
      self.postMessage({ type: 'closed' });
    }
  }).catch(error => {
    self.postMessage({ type: 'error', message: String(error && error.message || error) });
  });
};
