# Makes the FAISS files of this folder with faiss-cpu 1.16.1. expected.json holds what FAISS itself finds.
import json
import faiss
import numpy as np

DIM, N, K = 8, 120, 5
rng = np.random.default_rng(7)
x = rng.normal(size=(N, DIM)).astype("float32")
ids = np.arange(N, dtype="int64") * 10 + 1000
q = x[42:43] + 0.01


def ivf(factory, metric=faiss.METRIC_L2):
    index = faiss.index_factory(DIM, factory, metric)
    index.train(x)
    index.add_with_ids(x, ids)
    if factory.startswith("IVF"):
        index.nprobe = 4
    return index


def add(index, with_ids=False):
    index.add_with_ids(x, ids) if with_ids else index.add(x)
    return index


indexes = {
    "flat_l2": add(faiss.IndexFlatL2(DIM)),
    "flat_ip": add(faiss.IndexFlatIP(DIM)),
    "hnsw": add(faiss.IndexHNSWFlat(DIM, 8)),
    "idmap": add(faiss.IndexIDMap2(faiss.IndexFlatL2(DIM)), True),
    "ivf_flat": ivf("IVF4,Flat"),
    "ivf_pq": ivf("IVF4,PQ4x4"),
    "ivf_sq": ivf("IVF4,SQ8"),
    "idmap_sq": ivf("IDMap,SQ8"),
    "idmap_hnsw": add(faiss.IndexIDMap(faiss.IndexHNSWFlat(DIM, 8, faiss.METRIC_INNER_PRODUCT)), True),
}
expected = {"query": q[0].tolist(), "vectors": {"0": x[0].tolist(), "119": x[119].tolist()}}
for name, index in indexes.items():
    faiss.write_index(index, f"{name}.faiss")
    distances, labels = index.search(q, K)
    expected[name] = {"ids": labels[0].tolist(), "distances": distances[0].tolist()}
json.dump(expected, open("expected.json", "w"), indent=1)
