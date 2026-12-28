# Animal model credits

The game serves these files locally. The information button in the game also gives credit and links to the sources.

| File | Source and license | Adaptation |
| --- | --- | --- |
| rhinoBram.glb | [Rhino, Grab3D](https://grab3d.com/models/animals/rhino/) · [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | Simplified the light model to 34,468 triangles. Added joint weights, gait, charge and mouth tracking. |
| rhinoLyra.glb | [Arabian Horse by vinish.dev](https://vinish.dev/free-3d-models/horses) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Compressed as described below, with the unused Walk, Graze and Rear clips removed. The game adds a spiral horn, spell glow, blended motion and scale and orientation adjustments. |
| rhinoKito.glb | [Reticulated Giraffe, Mint](https://mint.gg/free-3d-models/reticulated-giraffe) · [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | Runtime skeleton, skin weights, gait, dorsal coat variation and scale adjustments. |
| rhinoDragon.glb | [Green Dragon, Mint](https://mint.gg/free-3d-models/green-dragon) · [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | Runtime wing, leg and tail deformation and scale adjustments. |

## Compression

The page CSP blocks WebAssembly, so the files use nothing that needs a decoder (no meshopt or Draco).
They were made from the files at commit `721d2dba` with glTF-Transform 4.5.1:

- `quantize`: positions 14 bits, normals 8, texture coordinates 14, colors 16, weights 8. Lyra's repeating
  texture coordinates stay floats, rounded to 1/8192.
- Separate vertex layout, which gzip compresses better. nginx gzips `.glb`.
- Textures at their original resolution as WebP (quality 88, effort 6, smart subsampling), or the original JPEG
  where WebP saved less than 10%.

`rhinoModels.test.js` checks each file's size budget and that it needs no decoder.
