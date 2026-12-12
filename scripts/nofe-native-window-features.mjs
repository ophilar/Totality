/** Offline validation against full native SampleWindow/SampleTimingEvidence receipts.
 * Historical summary logs are insufficient: the caller must export the full native
 * source-preparation evidence. No frame-rate resampling or label inference.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { hashFile, tileFeatures } from './nofe-video-features.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function verifyDesktopIdentity(receipt) {
  const {sourceSha256, observationIdentity, identityPreimage, durationMs, windows} = receipt;
  if (!isHash(sourceSha256) || !isHash(observationIdentity) ||
      typeof identityPreimage !== 'string' || sha256(identityPreimage) !== observationIdentity) {
    throw new Error('Native observation identity preimage mismatch');
  }
  const [kind, warmSource, duration, positions, ...extra] = JSON.parse(identityPreimage);
  if (kind !== 'desktop-warm-source' || extra.length || warmSource?.sourceSha256 !== sourceSha256 ||
      !isHash(warmSource.compatibility) || !(Number.isFinite(warmSource.maximumVideoRate) && warmSource.maximumVideoRate > 0) ||
      !(Number.isFinite(duration) && duration > 0) || !Array.isArray(positions) || !positions.length ||
      positions.some(p => !Number.isFinite(p) || p < 0 || p > 1) ||
      !(Number.isFinite(durationMs) && durationMs > 0) || !Array.isArray(windows) || windows.length !== positions.length) {
    throw new Error('Invalid native desktop sampling identity');
  }
  // Verify, rather than choose, the resolved windows against the pinned native
  // planMeasuredSampleWindows contract (MeasuredOptimizationService.ts, c064762f).
  const seconds = durationMs/1000;
  const length = Math.min(duration, seconds/positions.length);
  for (const [index, position] of positions.entries()) {
    const expectedStart = Math.max(0, Math.min(seconds-length, seconds*position-length/2));
    const window = windows[index].window;
    if (window.startSeconds !== expectedStart || window.durationSeconds !== length) {
      throw new Error('Resolved sample window does not match native plan');
    }
  }
}

export async function extractNativeWindows(receipt) {
  verifyDesktopIdentity(receipt);
  const {ffmpeg, path, sourceSha256, observationIdentity, width, height, tile, maxBytes, maxFrames, windows} = receipt;
  if (typeof ffmpeg !== 'string' || !ffmpeg || typeof path !== 'string' || !path ||
      ![width,height,tile,maxBytes,maxFrames].every(n => Number.isSafeInteger(n) && n > 0) ||
      tile < 2 || width % tile || height % tile || width < tile || height < tile ||
      !Number.isSafeInteger(width*height*maxFrames) || width*height*maxFrames > maxBytes) {
    throw new Error('Invalid explicit native extraction budget');
  }
  if (await hashFile(path) !== sourceSha256) throw new Error('Source bytes do not match native receipt');
  const result = [];
  let framesTotal = 0;
  for (const {window, source} of windows) {
    const {startSeconds, durationSeconds} = window;
    const {frames, timestamps, timestampPrecisionSeconds} = source;
    if (!(Number.isFinite(startSeconds) && startSeconds >= 0 && Number.isFinite(durationSeconds) && durationSeconds > 0) ||
        !Number.isSafeInteger(frames) || frames < 2 || !Array.isArray(timestamps) || timestamps.length !== frames ||
        timestamps[0] !== 0 || timestamps.some((t,i) => !Number.isFinite(t) || (i > 0 && t <= timestamps[i-1])) ||
        !(Number.isFinite(timestampPrecisionSeconds) && timestampPrecisionSeconds > 0)) {
      throw new Error('Full native frame timing evidence required');
    }
    framesTotal += frames;
    if (framesTotal > maxFrames) throw new Error('Native frame budget exceeded');
    const decode = spawnSync(ffmpeg, ['-nostdin','-hide_banner','-nostats','-v','info',
      '-ss',String(startSeconds),'-i',path,'-map','0:v:0','-vf',
      `trim=duration=${durationSeconds},setpts=PTS-STARTPTS,showinfo,scale=${width}:${height}:flags=area,format=gray`,
      '-fps_mode','passthrough','-t',String(durationSeconds),'-an','-sn','-dn',
      '-f','rawvideo','-pix_fmt','gray','pipe:1'], {maxBuffer:maxBytes});
    if (decode.error) throw decode.error;
    if (decode.status !== 0) throw new Error(`Native window decode failed: ${decode.stderr.toString('utf8').slice(-1024)}`);
    const log = decode.stderr.toString('utf8');
    const timeBase = log.match(/config in time_base:\s*(\d+)\/(\d+)/);
    const decodedTimes = log.split(/\r?\n/).filter(line => /showinfo/.test(line) && /n:\s*\d+\s+pts:/.test(line))
      .map(line => Number(line.match(/\bpts_time:\s*([^\s]+)/)?.[1]));
    const precision = timeBase ? Number(timeBase[1])/Number(timeBase[2]) : NaN;
    const frameSize = width*height;
    if (precision !== timestampPrecisionSeconds || decodedTimes.length !== frames || decode.stdout.length !== frameSize*frames ||
        decodedTimes.some((t,i) => !Number.isFinite(t) || t-decodedTimes[0] !== timestamps[i])) {
      throw new Error('Decoded frame count or timestamps do not match native evidence');
    }
    const points = [];
    for (let i=1; i<frames; i++) {
      for (const point of tileFeatures(decode.stdout.subarray(i*frameSize,(i+1)*frameSize),
        decode.stdout.subarray((i-1)*frameSize,i*frameSize),width,height,tile)) {
        points.push({...point,timeSec:timestamps[i]});
      }
    }
    result.push({window,sourceTimingSha256:sha256(JSON.stringify(source)),points});
  }
  if (await hashFile(path) !== sourceSha256) throw new Error('Source changed during extraction');
  return {sourceSha256,observationIdentity,windows:result,
    featureNames:['luma_mean','luma_std','horizontal_gradient','vertical_gradient','frame_difference'],
    scope:'Source-frame timing verified against supplied native receipts; grayscale features only, no candidate labels'};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , input, output] = process.argv;
  if (!input || !output) throw new Error('Provide native receipt JSON and output JSON');
  writeFileSync(output,JSON.stringify(await extractNativeWindows(JSON.parse(readFileSync(input,'utf8')))),{flag:'wx'});
}
