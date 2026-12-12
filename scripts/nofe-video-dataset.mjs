/**
 * Convert measured, pre-encoding video feature fields to the shared NOFE format.
 * Input: {train:[{titleId,clipId,points:[{timeSec,x,y,features,target?}]}],test:[...]}.
 * Target is an independently measured encode outcome (e.g. VMAF or bytes);
 * never include post-encode quantities in the source features.
 * Usage: node scripts/nofe-video-dataset.mjs input.json output.json
 * The experimental evaluator cannot replace VMAF/frame-difference acceptance.
 */
import { readFileSync, writeFileSync } from 'node:fs';

function convert(group) {
  const seen = new Set();
  return group.map(({titleId,clipId,sourceSha256,startSec,points}) => {
    if (!titleId || !clipId || !Array.isArray(points) || points.length < 4) {
      throw new Error('Require identified clip and at least four points');
    }
    const id=JSON.stringify([titleId,clipId]);
    if (seen.has(id)) throw new Error('Duplicate clip');
    seen.add(id);
    const x=points.map(p=>[p.timeSec,p.x,p.y]);
    const y=points.map(p=>p.features);
    const hasTarget=points.every(p=>Array.isArray(p.target));
    if (!hasTarget && points.some(p=>p.target!==undefined)) throw new Error('Mixed target presence');
    const arrays=[...x,...y,...(hasTarget?points.map(p=>p.target):[])];
    if (arrays.some(v=>!Array.isArray(v)||!v.length||v.some(a=>!Number.isFinite(a)))) {
      throw new Error('Invalid field values');
    }
    if (sourceSha256 !== undefined && !/^[a-f0-9]{64}$/.test(sourceSha256)) throw new Error('Invalid source SHA-256');
    return {x,y,titleId,clipId,...(sourceSha256?{sourceSha256}:{}),...(startSec!==undefined?{startSec}:{}),...(hasTarget?{target:points.map(p=>p.target)}:{})};
  });
}

const [, , input, output]=process.argv;
if (!input || !output) throw new Error('Provide input.json output.json');
const {train,test,featureNames,extraction}=JSON.parse(readFileSync(input,'utf8'));
if (!train?.length || !test?.length) throw new Error('Require held-out titles');
const trainTitles=new Set(train.map(c=>c.titleId));
if (test.some(c=>trainTitles.has(c.titleId))) throw new Error('Title leakage between train and test');
const sourceIds = new Set(train.map(c=>c.sourceSha256).filter(Boolean));
if (test.some(c=>c.sourceSha256 && sourceIds.has(c.sourceSha256))) throw new Error('Source bytes overlap between splits');
writeFileSync(output,JSON.stringify({causal:false,train:convert(train),test:convert(test),featureNames,extraction,
  scope:'measured source feature fields; offline quality regression only'}),{flag:'wx'});
