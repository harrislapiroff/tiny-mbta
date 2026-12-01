"""Save the trees in the published map (public/map) → trees_kept.pkl, so a rebuild keeps them.

The script that first scattered the trees (woods, parks, street trees) is not in this repository; this carries
its output over. Run it before stage3.py, which replaces public/map."""
import gzip, json, os, pickle
import numpy as np
from process_common import PUBLIC

MAP = os.path.join(PUBLIC, 'map')
idx = json.load(open(os.path.join(MAP, 'index.json')))
X0, Y0 = idx['bounds'][:2]

class R:
    def __init__(s, b): s.b = b; s.o = 0
    def u(s):
        v = 0; sh = 0
        while True:
            c = s.b[s.o]; s.o += 1
            v |= (c & 127) << sh; sh += 7
            if not c & 128: return v
    def i(s):
        v = s.u()
        return -(v + 1) // 2 if v & 1 else v // 2
    def byte(s):
        s.o += 1
        return s.b[s.o - 1]
def ring(r):
    for _ in range(r.u()): r.i(); r.i()

trees = []
for name in sorted({b['r'] for b in idx['blocks']}):
    r = R(gzip.decompress(open(os.path.join(MAP, name + '.bin'), 'rb').read()))
    for _ in range(r.u()):
        ox, oy = X0 + r.u() * idx['bs'], Y0 + r.u() * idx['bs']
        for _ in range(r.u()):
            r.u()
            for _ in range(r.u()):
                for _ in range(r.u()): ring(r)
        for _ in range(r.u()):
            r.byte(); r.byte()
            n = r.u()
            for _ in range(n): r.i(); r.i()
            if r.byte(): r.o += n
        for _ in range(r.u()):
            r.u(); r.u(); r.byte(); r.byte()
            for _ in range(r.u()): ring(r)
        tx = ty = 0
        for _ in range(r.u()):
            tx += r.i(); ty += r.i()
            trees.append((ox + tx * 0.5, oy + ty * 0.5, r.byte() / 20, r.byte()))
T = np.array(trees)
pickle.dump(T, open('trees_kept.pkl', 'wb'))
print('trees', len(T))
