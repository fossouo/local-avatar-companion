"""Export a fixed neutral-identity subset of Google GNM 4.0 OpenXR."""
from pathlib import Path
import hashlib
import json
import numpy as np

ROOT = Path(__file__).resolve().parent
MODEL = ROOT / 'models/gnm_openxr_head.npz'
SHA = '92b12b276fa9612c529ff58ff68847691ba31ec3551f498f8f7e32a5dc544229'
CHANNELS = {
    'blink': ['eyes_closed_l', 'eyes_closed_r'],
    'smile': ['lip_corner_puller_l', 'lip_corner_puller_r'],
    'brow': ['inner_brow_raiser_l', 'inner_brow_raiser_r'],
    'jaw': ['jaw_drop'],
    'round': ['lip_pucker_l', 'lip_pucker_r'],
    'lower': ['lower_lip_depressor_l', 'lower_lip_depressor_r'],
}


def neutral_reference(d, coeff):
    # gnm/shape/gnm_common.py: vertex_positions_bind_pose (zero identity),
    # compute_pose_correctives_from_rotation_matrices and
    # apply_linear_blend_skinning_with_transforms (R=I, t=joint positions).
    bind = d['template_vertex_positions'] + (coeff @ d['expression_basis'].reshape(68, -1)).reshape(-1, 3)
    joints = d['template_joint_positions']
    rotations = np.tile(np.eye(3, dtype='f'), (len(joints), 1, 1))
    features = (rotations - np.eye(3, dtype='f')).ravel()
    local = bind + (features @ d['pose_correctives_regressor']).reshape(-1, 3)
    offsets = joints - (rotations @ joints[..., None])[..., 0]
    weights = d['skinning_weights']
    r = np.einsum('jv,jmn->vmn', weights, rotations)
    return (r @ local[..., None])[..., 0] + weights.T @ offsets


def export(output=ROOT / 'web'):
    with MODEL.open('rb') as src:
        digest = hashlib.file_digest(src, 'sha256').hexdigest()
    if digest != SHA:
        raise ValueError('Unexpected GNM file')
    with np.load(MODEL, allow_pickle=False) as d:
        p = d['template_vertex_positions']
        tri = d['triangles']
        assert p.shape == (17821, 3) and np.isfinite(p).all()
        assert tri.shape == (35324, 3) and 0 <= tri.min() <= tri.max() < len(p)
        names = list(d['expression_names'])
        basis = d['expression_basis']
        masks = np.array([[name in group for name in names] for group in CHANNELS.values()], dtype='f')
        assert masks.sum() == sum(map(len, CHANNELS.values()))
        deltas = np.stack([basis[m > 0].sum(0) for m in masks])
        assert np.isfinite(deltas).all() and (abs(deltas).max((1, 2)) > .001).all()
        error = 0.
        for w in [np.zeros(6, 'f'), np.array([.92,.17,.22,.46,.12,.19], 'f')]:
            predicted = p + np.einsum('i,ijk->jk', w, deltas)
            ref = neutral_reference(d, w @ masks)
            error = max(error, float(abs(predicted - ref).max()))
            np.testing.assert_allclose(predicted, ref, atol=1e-7, rtol=0)
        groups = dict(zip(d['vertex_group_names'], d['vertex_groups']))
        # Preserve every face. The viewer omits the outer transparent corneal shell.
        labels = ['skin', 'mouth_sock', 'tongue', 'gums', 'teeth', 'upper_lip',
                  'lower_lip', 'scleras', 'irises', 'pupils', 'eye_exteriors']
        ids = np.zeros(len(tri), int)
        for i, label in enumerate(labels):
            ids[groups[label][tri].mean(1) >= .5] = i
        counts = dict(zip(labels, np.bincount(ids).tolist()))
        binary = p.astype('<f4').tobytes() + deltas.astype('<f4').tobytes()
        binary += tri[np.argsort(ids, kind='stable')].astype('<u2').tobytes()
        info = dict(vertices=len(p), triangles=len(tri), channels=CHANNELS,
                    groups=counts, bytes=len(binary), sha256=hashlib.sha256(binary).hexdigest(),
                    max_neutral_pose_error_m=error, source_sha256=SHA)
        (output / 'head.bin').write_bytes(binary)
        (output / 'head.json').write_text(json.dumps(info, indent=2)+'\n')
        print(json.dumps(info))


if __name__ == '__main__':
    export()
