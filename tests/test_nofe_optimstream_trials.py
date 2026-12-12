import copy
import json
import sqlite3

import pytest

from scripts.nofe_optimstream_trials import extract


def test_native_snapshot_read_only_and_trial_identity(tmp_path):
    path = tmp_path/'observations.sqlite3'
    basis = {'model':'vmaf_v1.0','domain':'sdr','qualityContract':'test','vmafMaximum':100}
    manifest = {'metricBasis':basis,
                'train':[{'titleId':'a','observationIdentity':'1'*64,'sourceSha256':'a'*64}],
                'test':[{'titleId':'b','observationIdentity':'2'*64,'sourceSha256':'b'*64}]}
    with sqlite3.connect(path) as conn:
        conn.execute('CREATE TABLE observations (seq INTEGER PRIMARY KEY, identity TEXT NOT NULL, candidate_key TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(identity,candidate_key))')
        for item in manifest['train']+manifest['test']:
            candidate = {'encoder':'hevc_nvenc','preset':'p7','quality':20,'metricBasis':basis,
                         'sampledDurationSeconds':5.,'outputBytes':1000,'vmafMean':96.,'vmafP5':92.,
                         'cambiMean':.2,'encodingDurationMs':300.,'incompleteMeasurement':False}
            row = {'candidate':candidate,'probeWallMs':400.,'commandFingerprint':'c'*64,
                   'warmSource':{'sourceSha256':item['sourceSha256']}}
            conn.execute('INSERT INTO observations(identity,candidate_key,payload) VALUES (?,?,?)',
                         (item['observationIdentity'],'["native","candidate",20]',json.dumps(row)))
    before = path.read_bytes()
    result = extract(path,manifest,2)
    assert result['test'][0]['candidateKey'] == '["native","candidate",20]'
    assert result['test'][0]['targets']['outputBytesPerSecond'] == 200
    assert path.read_bytes() == before
    with pytest.raises(ValueError,match='budget'):
        extract(path,manifest,1)
    bad=copy.deepcopy(manifest); bad['test'][0]['titleId']='a'
    with pytest.raises(ValueError,match='leakage'):
        extract(path,bad,2)
    bad=copy.deepcopy(manifest); bad['test'][0]['sourceSha256']='d'*64
    with pytest.raises(ValueError,match='identity mismatch'):
        extract(path,bad,2)
    assert path.read_bytes() == before
