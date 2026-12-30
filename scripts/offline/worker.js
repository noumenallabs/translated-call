// Runs only inside the temporary benchmark extension.
importScripts('ort.wasm.min.js', 'fft.js', 'synth.js');

async function measure(level) {
  const root = await navigator.storage.getDirectory();
  async function read(name) {
    const handle = await root.getFileHandle(name);
    return (await handle.getFile()).arrayBuffer();
  }
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = new URL('.', location.href).href;
  // The harness supplies this byte array from the same ORT package as the JS.
  ort.env.wasm.wasmBinary = await read('ort-wasm-simd-threaded.wasm');
  const config = JSON.parse(new TextDecoder().decode(await read('config.json')));
  if (config.language !== 'ta' || config.sample_rate !== 24000) throw Error('Expected Tamil 24 kHz');
  const start = performance.now();
  const graphs = [];
  for (const name of ['text_encoder', 'flow_decoder', 'vocoder']) {
    graphs.push(
      await ort.InferenceSession.create(new Uint8Array(await read(name + '.onnx')), {
        executionProviders: ['wasm'],
        graphOptimizationLevel: level,
      }),
    );
  }
  const loadMs = Math.round(performance.now() - start);
  const samples = [];
  for (let i = 0; i < 8; i++) {
    const phrase = i % 2;
    const before = performance.now();
    const pcm = await synth(graphs, config, ['வணக்கம்.', 'இன்று வேண்டாம், நாளை வாருங்கள்.'][phrase]);
    const ms = performance.now() - before;
    const rms = Math.sqrt(pcm.reduce((s, x) => s + x * x, 0) / pcm.length);
    if (!(rms > 0.001) || pcm.length > 288000) throw Error('Invalid audio');
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', pcm));
    samples.push({ phrase, warm: i >= 2, ms, samples: pcm.length, rms, sha256: hash.toHex(), pcm });
  }
  return { level, loadMs, samples };
}
onmessage = (e) =>
  measure(e.data).then(
    (post) => postMessage(post),
    (e) => postMessage({ error: String(e) }),
  );
