importScripts('./IaxPdfModelWorker.js');

let runtime;

self.onmessage = async ({ data: { generation, bytes, filters, memory64 } }) => {
  const integer = memory64 ? BigInt : Number;
  let wasm;
  let input;
  let parameters;
  try {
    wasm = await (runtime ??= createIaxPdfModelWorker());
    const copy = (buffer) => {
      if (!buffer.byteLength) return integer(0);
      const pointer = wasm._malloc(integer(buffer.byteLength));
      if (!pointer) throw new Error('The PDF model worker ran out of memory.');
      wasm.HEAPU8.set(new Uint8Array(buffer), Number(pointer));
      return pointer;
    };
    input = copy(bytes);
    parameters = copy(filters);
    if (!wasm._iamPdfWorkerDecode(input, integer(bytes.byteLength),
                                  parameters, integer(filters.byteLength))) {
      self.postMessage({ generation, error: wasm.UTF8ToString(Number(wasm._iamPdfWorkerError())) });
      return;
    }
    const offset = Number(wasm._iamPdfWorkerScene());
    const count = Number(wasm._iamPdfWorkerSceneSize());
    const scene = wasm.HEAPU8.slice(offset, offset + count).buffer;
    self.postMessage({ generation, scene }, [scene]);
  } catch (error) {
    self.postMessage({ generation, error: error.message || String(error) });
  } finally {
    if (wasm) {
      if (parameters) wasm._free(parameters);
      if (input) wasm._free(input);
      wasm._iamPdfWorkerClearResult();
    }
  }
};
