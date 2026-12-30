// A single pre-normalized native-script phrase. No general text frontend.
async function synth(graphs, c, text) {
  const [enc, dec, voc] = graphs,
    s = c.synthesis,
    voice = c.voices.female;
  const tokens = [0];
  for (const ch of text.normalize('NFC')) {
    const n = c.vocab.symbols.indexOf('c:' + ch);
    if (n < 0) throw Error('unknown symbol ' + ch);
    tokens.push(n, 0);
  }
  const i = (xs, dims = [1]) => new ort.Tensor('int64', BigInt64Array.from(xs, BigInt), dims);
  const f = (xs, dims) => new ort.Tensor('float32', xs, dims);
  const { mu_x, logw, cond } = await enc.run({
    tokens: i(tokens, [1, tokens.length]),
    token_lengths: i([tokens.length]),
    speaker: i([c.ids.speakers[voice]]),
    language: i([c.ids.language]),
    style: i([c.ids.styles[s.style]]),
  });
  let sum = 0;
  const ends = logw.data.map((x) => (sum += Math.fround(Math.ceil(Math.exp(x)) * s.length_scale[voice])));
  const len = Math.floor(Math.fround(sum)),
    pad = len + (len % 2),
    channels = mu_x.dims[1],
    shape = [1, channels, pad];
  const expanded = new Float32Array(channels * pad),
    noise = new Float32Array(expanded.length);
  let seed = 42;
  const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) + 1) / 4294967297;
  for (let j = 0, k = 0; j < len; j++) {
    while (ends[k] <= j) k++;
    for (let a = 0; a < channels; a++) expanded[a * pad + j] = mu_x.data[a * tokens.length + k];
  }
  for (let j = 0; j < noise.length; j++)
    noise[j] = Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand()) * s.temperature;
  const mask = f(new Float32Array(pad).fill(1, 0, len), [1, 1, pad]),
    mu = f(expanded, shape);
  for (let j = 0; j < s.n_timesteps; j++) {
    const v = (
      await dec.run({ x: f(noise, shape), mask, mu, cond, t: f(Float32Array.of(j / s.n_timesteps), [1]) })
    )[dec.outputNames[0]].data;
    for (let k = 0; k < noise.length; k++) noise[k] += v[k] / s.n_timesteps;
  }
  const mel = Float32Array.from(
    { length: channels * len },
    (_, k) => noise[Math.floor(k / len) * pad + (k % len)] * c.mel_stats[1] + c.mel_stats[0],
  );
  const spec = await voc.run({ mel: f(mel, [1, channels, len]) });
  const [real, imag] = voc.outputNames.map((name) => spec[name]),
    frames = real.dims[2],
    { n_fft: n, hop_length: h, padding } = c.vocoder.head;
  const fft = new FFTImpl(n),
    input = fft.createComplexArray(),
    out = fft.createComplexArray(),
    w = Float64Array.from({ length: n }, (_, j) => 0.5 - 0.5 * Math.cos((2 * Math.PI * j) / n));
  const y = new Float32Array(n + h * (frames - 1)),
    norm = new Float64Array(y.length);
  for (let j = 0; j < frames; j++) {
    for (let k = 0; k <= n / 2; k++) {
      input[2 * k] = real.data[k * frames + j];
      input[2 * k + 1] = imag.data[k * frames + j];
    }
    fft.completeSpectrum(input);
    fft.inverseTransform(out, input);
    for (let k = 0; k < n; k++) {
      y[j * h + k] += out[2 * k] * w[k];
      norm[j * h + k] += w[k] * w[k];
    }
  }
  const trim = padding === 'center' ? n / 2 : (n - h) / 2;
  return y.slice(trim, -trim).map((v, k) => Math.max(-1, Math.min(1, v / norm[k + trim])));
}
