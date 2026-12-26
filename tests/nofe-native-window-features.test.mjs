import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { hashFile } from '../scripts/nofe-video-features.mjs';
import { extractNativeWindows } from '../scripts/nofe-native-window-features.mjs';

test('real FFmpeg frames match complete source evidence; reject changed timing and identity', async () => {
  const dir = mkdtempSync(join(tmpdir(),'nofe-native-'));
  try {
    const path = join(dir,'source.mkv');
    const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
    execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=32x32:rate=5:duration=2','-c:v','ffv1',path]);
    const sourceSha256 = await hashFile(path);
    const identityPreimage = JSON.stringify(['desktop-warm-source',{
      sourceSha256,compatibility:'a'.repeat(64),maximumVideoRate:10000},1,[.25,.75]]);
    const observationIdentity = createHash('sha256').update(identityPreimage).digest('hex');
    const windows = [0,1].map(startSeconds => {
      // Independent native inspectWindow command, with original geometry and no rawvideo output.
      const log = spawnSync(ffmpeg,['-hide_banner','-nostats','-v','info','-ss',String(startSeconds),'-i',path,
        '-map','0:v:0','-vf','trim=duration=1,setpts=PTS-STARTPTS,showinfo','-fps_mode','passthrough',
        '-t','1','-an','-sn','-dn','-f','null','-']);
      assert.equal(log.status,0);
      const text = log.stderr.toString();
      const [,num,den] = text.match(/config in time_base:\s*(\d+)\/(\d+)/);
      const timestamps = text.split(/\r?\n/).filter(l=>/showinfo/.test(l)&&/n:\s*\d+\s+pts:/.test(l))
        .map(l=>Number(l.match(/\bpts_time:\s*([^\s]+)/)[1]));
      return {window:{startSeconds,durationSeconds:1},source:{frames:timestamps.length,
        timestamps:timestamps.map(t=>t-timestamps[0]),timestampPrecisionSeconds:Number(num)/Number(den)}};
    });
    const receipt = {ffmpeg,path,sourceSha256,identityPreimage,observationIdentity,width:32,height:32,tile:8,
      maxBytes:1000000,maxFrames:10,durationMs:2000,windows};
    const data = await extractNativeWindows(receipt);
    assert.equal(data.windows.length,2);
    assert.deepEqual(data.windows.map(w=>w.points.length),[64,64]);
    const bad = structuredClone(receipt); bad.windows[0].source.timestamps[2] += .01;
    await assert.rejects(extractNativeWindows(bad),/timestamps/);
    await assert.rejects(extractNativeWindows({...receipt,observationIdentity:'b'.repeat(64)}),/preimage/);
    await assert.rejects(extractNativeWindows({...receipt,maxFrames:9}),/frame budget/);
    const shifted = structuredClone(receipt); shifted.windows[0].window.startSeconds = .2;
    await assert.rejects(extractNativeWindows(shifted),/native plan/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
