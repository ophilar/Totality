/** Offline bounded reference feature extraction; no media-library writes. */
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function tileFeatures(frame, previous, width, height, tile) {
  const points = [];
  for (let top = 0; top < height; top += tile) {
    for (let left = 0; left < width; left += tile) {
      let sum = 0, square = 0, dx = 0, dy = 0, motion = 0;
      for (let y = top; y < top + tile; y++) {
        for (let x = left; x < left + tile; x++) {
          const index = y * width + x;
          const value = frame[index] / 255;
          sum += value;
          square += value * value;
          motion += Math.abs(frame[index] - previous[index]) / 255;
          if (x > left) dx += Math.abs(frame[index] - frame[index - 1]) / 255;
          if (y > top) dy += Math.abs(frame[index] - frame[index - width]) / 255;
        }
      }
      const n = tile * tile;
      points.push({x: (left + tile / 2) / width, y: (top + tile / 2) / height,
        features: [sum / n, Math.sqrt(Math.max(0, square / n - (sum / n) ** 2)),
          dx / (tile * (tile - 1)), dy / (tile * (tile - 1)), motion / n]});
    }
  }
  return points;
}

export async function extract(manifest) {
  const {ffmpeg, width, height, tile, fps, frames, maxBytes, train, test} = manifest;
  if (typeof ffmpeg !== 'string' || !ffmpeg ||
      ![width, height, tile, frames, maxBytes].every(Number.isSafeInteger) ||
      tile < 2 || width < tile || height < tile || width % tile || height % tile || frames < 2 ||
      !(Number.isFinite(fps) && fps > 0) || !(width * height * frames <= maxBytes) ||
      !train?.length || !test?.length) throw new Error('Invalid explicit extraction budget or split');
  const seenTitles = new Set(train.map(c => c.titleId));
  if (test.some(c => seenTitles.has(c.titleId))) throw new Error('Title leakage');
  const seenHashes = new Set();
  async function group(clips) {
    const result = [];
    for (const {titleId, clipId, path, startSec} of clips) {
      if (!titleId || !clipId || typeof path !== 'string' || !Number.isFinite(startSec) || startSec < 0) {
        throw new Error('Invalid clip identity or start');
      }
      const sourceSha256 = await hashFile(path);
      if (seenHashes.has(sourceSha256)) throw new Error('Repeated source bytes; supply one clip per source');
      seenHashes.add(sourceSha256);
      const raw = execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-ss', String(startSec), '-i', path,
        '-map', '0:v:0', '-an', '-sn', '-vf', `fps=${fps},scale=${width}:${height}:flags=area,format=gray`,
        '-frames:v', String(frames), '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'],
        {maxBuffer: maxBytes});
      const frameSize = width * height;
      if (raw.length !== frameSize * frames) throw new Error('Insufficient complete decoded frames');
      if (await hashFile(path) !== sourceSha256) throw new Error('Source changed during decoding');
      const points = [];
      for (let i = 1; i < frames; i++) {
        for (const point of tileFeatures(raw.subarray(i * frameSize, (i + 1) * frameSize),
          raw.subarray((i - 1) * frameSize, i * frameSize), width, height, tile)) {
          points.push({...point, timeSec: i / fps});
        }
      }
      if (points.length < 4) throw new Error('Fewer than four feature samples');
      result.push({titleId, clipId, sourceSha256, startSec, points});
    }
    return result;
  }
  return {train: await group(train), test: await group(test),
    featureNames: ['luma_mean', 'luma_std', 'horizontal_gradient', 'vertical_gradient', 'frame_difference'],
    extraction: {width, height, tile, fps, frames, ffmpegVersion: execFileSync(ffmpeg, ['-version'], {encoding:'utf8'}).split('\n')[0]},
    scope: 'reference grayscale downsampled source features; no encode-quality labels'};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , input, output] = process.argv;
  if (!input || !output) throw new Error('Provide manifest.json and features.json');
  writeFileSync(output, JSON.stringify(await extract(JSON.parse(readFileSync(input, 'utf8')))), {flag:'wx'});
}
