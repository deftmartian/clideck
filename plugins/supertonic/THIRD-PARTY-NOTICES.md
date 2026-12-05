# Third-party notices

Supertonic browser helper code:

- Copyright (c) 2025 Supertone Inc.
- Source revision: `7e2804f96016a7028cb1ed627353c61c1e9dd281`
- License: MIT (`LICENSE-SUPERTONIC`)

Supertonic 3 model:

- Copyright (c) 2026 Supertone Inc.
- Model revision: `3cadd1ee6394adea1bd021217a0e650ede09a323`
- License: OpenRAIL-M
- Model and license: https://huggingface.co/Supertone/supertonic-3

ONNX Runtime Web 1.22.0 (Copyright (c) Microsoft Corporation, MIT, `public/vendor/onnxruntime-web/LICENSE`) is vendored unmodified from the npm tarball `onnxruntime-web-1.22.0.tgz` (the three runtime files; the tarball has no licence file, so `LICENSE` is the MIT text from the `microsoft/onnxruntime` repository at tag `v1.22.0`) (sha256 `e293551f9d36d003e293d0f2937fee7b3dfdcef76d71d1449b55e2d4157c7aea`) and loaded from the plugin itself, never from a CDN. Files in `public/vendor/onnxruntime-web/` (from the package's `dist/`), SHA-256:

- `ort.webgpu.min.mjs`: `e131e81c9324807e1e6f9103e8f8e936112827dcc9993cde9407a333b1f07ae0`
- `ort-wasm-simd-threaded.jsep.mjs`: `1cbcba8f2c769c1eecbab66a1b1e55ef11704515bf4306373e3db3c37cf6dcd8`
- `ort-wasm-simd-threaded.jsep.wasm`: `b45970d0632383a057c27ca5b660b216f8e00c17cf8db9f6207b5e4abc839368`

`test/supertonic-plugin.test.js` checks these hashes.

Model files are downloaded from the pinned Hugging Face revision above and checked against SHA-256 values in `client.js` (`MODEL_SHA256`) before use and again when read back from the browser cache:

- `tts.json`: `42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09`
- `unicode_indexer.json`: `9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f`
- `duration_predictor.onnx`: `c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db`
- `text_encoder.onnx`: `c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff`
- `vector_estimator.onnx`: `883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c`
- `vocoder.onnx`: `085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba`

