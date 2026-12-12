"""Read qualified trial labels from an OptimStream observation-store snapshot.

Source contract: commit 7887b5fb2228f239dd9dc4ec4f23087c3769fd87, OptimStreamObservationStore.ts
(blob ca95122e04e10aa2cc123e497f983acfd4eb2c32). No new store, writes, or
recreated candidate-key algorithm. Each trial has one response vector; do not
replicate a clip-level measurement across individual video-feature tiles.
"""
import argparse
import hashlib
import json
import math
import re
import sqlite3
from pathlib import Path

SHA256 = re.compile(r'[a-f0-9]{64}')
PARAMETERS = ('encoder', 'gpuId', 'preset', 'quality', 'measuredBitDepth',
              'measuredRateControlMode', 'measuredEncoderControl')


def require_hash(value):
    if not isinstance(value, str) or not SHA256.fullmatch(value):
        raise ValueError('Require a lowercase SHA-256 identity')
    return value


def number(value, *, minimum=0., maximum=None, strict=False):
    if (type(value) not in (int, float) or not math.isfinite(value)
            or value < minimum or (strict and value == minimum)
            or (maximum is not None and value > maximum)):
        raise ValueError('Invalid measured trial value')
    return value


def extract(database, manifest, max_trials):
    if type(max_trials) is not int or max_trials < 1:
        raise ValueError('Require positive explicit trial budget')
    basis = manifest['metricBasis']
    if (not isinstance(basis, dict) or not all(isinstance(basis.get(k), str) and basis[k]
            for k in ('model', 'domain', 'qualityContract'))):
        raise ValueError('Require explicit measured metric basis')
    number(basis['vmafMaximum'], strict=True)
    groups = [manifest[k] for k in ('train', 'test')]
    if not all(groups):
        raise ValueError('Require independent train and test titles')
    identities, titles, sources = [], [], []
    for group in groups:
        identities.append({require_hash(s['observationIdentity']) for s in group})
        titles.append({s['titleId'] for s in group})
        sources.append({require_hash(s['sourceSha256']) for s in group})
        if len(identities[-1]) != len(group) or any(not isinstance(t, str) or not t for t in titles[-1]):
            raise ValueError('Duplicate observation identity or invalid title')
    if any(a & b for a, b in (identities, titles, sources)):
        raise ValueError('Observation, source, or title leakage between splits')
    result = {'scope': 'native trial responses, not a fitted NOFE predictor',
              'metricBasis': basis, 'train': [], 'test': []}
    count = 0
    conn = sqlite3.connect(Path(database).resolve().as_uri()+'?mode=ro', uri=True)
    try:
        conn.execute('PRAGMA query_only=ON')
        conn.execute('BEGIN')
        for split, group in zip(('train', 'test'), groups):
            for item in group:
                identity = item['observationIdentity']
                found = False
                for seq, key, payload in conn.execute(
                        'SELECT seq, candidate_key, payload FROM observations WHERE identity=? ORDER BY seq', (identity,)):
                    found = True
                    count += 1
                    if count > max_trials:
                        raise ValueError('Explicit trial budget exceeded')
                    row = json.loads(payload)
                    candidate = row['candidate']
                    source = row.get('warmSource') or {}
                    if source.get('sourceSha256') != item['sourceSha256']:
                        raise ValueError('Native source identity mismatch')
                    command = require_hash(row.get('commandFingerprint'))
                    if not isinstance(key, str) or not key or candidate.get('metricBasis') != basis:
                        raise ValueError('Candidate identity or metric basis mismatch')
                    if (candidate.get('incompleteMeasurement') is not False or candidate.get('qualityRejectedReason') is not None
                            or candidate.get('playbackBlockers')):
                        raise ValueError('Unqualified measured candidate')
                    if not all(isinstance(candidate.get(k), str) and candidate[k] for k in ('encoder','preset')):
                        raise ValueError('Missing encoder coordinates')
                    number(candidate['quality'], minimum=-math.inf)
                    duration = number(candidate['sampledDurationSeconds'], strict=True)
                    output_bytes = number(candidate['outputBytes'], strict=True)
                    result[split].append({'titleId': item['titleId'], 'sourceSha256': item['sourceSha256'],
                        'observationIdentity': identity, 'candidateKey': key, 'commandFingerprint': command,
                        'sequence': seq, 'recordSha256': hashlib.sha256(payload.encode('utf-8')).hexdigest(),
                        'parameters': {k: candidate[k] for k in PARAMETERS if k in candidate},
                        'targets': {'vmafMean': number(candidate['vmafMean'], maximum=100),
                                    'vmafP5': number(candidate['vmafP5'], maximum=100),
                                    'cambiMean': number(candidate['cambiMean']),
                                    'outputBytes': output_bytes, 'sampledDurationSeconds': duration,
                                    'outputBytesPerSecond': output_bytes/duration,
                                    'encodingDurationMs': number(candidate['encodingDurationMs'], strict=True),
                                    'probeWallMs': number(row['probeWallMs'], strict=True)}})
                if not found:
                    raise ValueError('Requested native observation identity absent')
    finally:
        conn.close()
    return result


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--database', type=Path, required=True, help='Existing OptimStream SQLite snapshot')
    p.add_argument('--manifest', type=Path, required=True)
    p.add_argument('--max-trials', type=int, required=True)
    p.add_argument('--output', type=Path, required=True)
    a = p.parse_args()
    result = extract(a.database, json.loads(a.manifest.read_text()), a.max_trials)
    with a.output.open('x') as f:
        json.dump(result, f, indent=2, allow_nan=False)
