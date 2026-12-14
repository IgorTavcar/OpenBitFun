// The packager embeds these AppScope resources in its DevEco project template.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const [mark, media] = process.argv.slice(2);
const size = 1024;
// The launcher masks the corners itself, so the layers stay flat: an opaque
// full-bleed background and the brand mark at its own proportions. Trimming the
// master's margin and stretching the result to the canvas flattens the mark's
// silhouette against the tile edges.
await Promise.all([
  sharp(mark).resize(size, size, { fit: 'contain' })
    .png().toFile(path.join(media, 'icon_foreground.png')),
  sharp({ create: { width: size, height: size, channels: 3, background: 'black' } })
    .png().toFile(path.join(media, 'icon_background.png')),
  writeFile(path.join(media, 'layered_icon.json'), JSON.stringify({
    'layered-image': { foreground: '$media:icon_foreground', background: '$media:icon_background' },
  }, null, 2) + '\n'),
]);
