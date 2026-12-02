"""Client-side decomposition and coordinator-side clustering of summaries."""
import argparse
import csv
import json
from pathlib import Path

import numpy as np
from dtaidistance import dtw
from sklearn.metrics import silhouette_score


def read_history(path):
    """Chronologically ordered, equally spaced hourly rows with a consumption column."""
    with Path(path).open(newline="") as source:
        values = np.array([float(row["consumption"]) for row in csv.DictReader(source)])
    if values.size == 0 or not np.isfinite(values).all():
        raise ValueError("Expected finite hourly consumption")
    return values


def summarize(values, stride=24, weeks=4):
    """Use a common trailing horizon; align the end hour across clients."""
    values = np.asarray(values, dtype=float)
    horizon = weeks * 168
    if weeks < 2 or stride < 2 or len(values) < horizon + 23 or not np.isfinite(values).all():
        raise ValueError("Need a complete multiweek history and a downsampling stride >= 2")
    values = values[-(horizon + 23):]
    trend = np.convolve(values, np.arange(24, 0, -1) / 300, mode="valid")
    residual = values[23:] - trend
    daily = residual.reshape(-1, 24).mean(axis=0)
    weekly = (residual - np.tile(daily, horizon // 24)).reshape(-1, 168).mean(axis=0)
    return {"trend": [float(trend[i:i + stride].mean()) for i in range(0, horizon, stride)],
            "daily": daily.tolist(), "weekly": weekly.tolist()}


def distances(summaries):
    arrays = [[np.ascontiguousarray(summary[k], dtype=np.double) for k in ("trend", "daily", "weekly")]
              for summary in summaries]
    matrix = np.zeros((len(arrays), len(arrays)))
    for i, components in enumerate(arrays):
        for j in range(i):
            d = [dtw.distance_fast(a, b) for a, b in zip(components, arrays[j])]
            matrix[i, j] = matrix[j, i] = np.linalg.norm(d)
    return matrix


def pam(matrix, k):
    # Deterministic BUILD then best-improving SWAP on the precomputed DTW matrix.
    n = len(matrix)
    medoids = [int(matrix.sum(axis=0).argmin())]
    def cost(indices):
        return float(matrix[:, indices].min(axis=1).sum())
    while len(medoids) < k:
        candidates = (i for i in range(n) if i not in medoids)
        medoids.append(min(candidates, key=lambda i: cost(medoids + [i])))
    while True:
        swaps = (medoids[:p] + [i] + medoids[p+1:] for p in range(k)
                 for i in range(n) if i not in medoids)
        best = min(swaps, key=cost, default=medoids)
        if cost(best) >= cost(medoids) - 1e-12:
            break
        medoids = best
    labels = matrix[:, medoids].argmin(axis=1)
    labels[medoids] = np.arange(k)
    return labels, cost(medoids)


def cluster(summaries, max_k=8):
    if not summaries or max_k < 1:
        raise ValueError("Expected at least one node and a positive max_k")
    ids = sorted(summaries)
    matrix = distances([summaries[i] for i in ids])
    scores, partitions = [], []
    for k in range(1, min(max_k, max(1, len(ids)-1)) + 1):
        labels, inertia = pam(matrix, k)
        silhouette = float(silhouette_score(matrix, labels, metric="precomputed")) if k > 1 else 0.
        scores.append({"k": k, "inertia": inertia, "silhouette": silhouette})
        partitions.append(labels)
    # Normalized distance below the chord of the inertia curve measures its elbow.
    span = scores[0]["inertia"] - scores[-1]["inertia"]
    for i, score in enumerate(scores):
        score["elbow"] = ((scores[0]["inertia"] - score["inertia"]) / span
                          - i / (len(scores)-1)) if span and len(scores) > 1 else 0.
    best = max(range(len(scores)), key=lambda i: (scores[i]["silhouette"], scores[i]["elbow"], -i))
    return {"assignments": dict(zip(ids, map(int, partitions[best]))), "metrics": scores}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    cmds = parser.add_subparsers(dest="cmd", required=True)
    local = cmds.add_parser("summarize")
    local.add_argument("history", type=Path)
    local.add_argument("output", type=Path)
    server = cmds.add_parser("cluster")
    server.add_argument("summaries", type=Path, help="Directory of node-id.json summaries")
    server.add_argument("output", type=Path)
    args = parser.parse_args()
    result = (summarize(read_history(args.history)) if args.cmd == "summarize" else
              cluster({p.stem: json.loads(p.read_text()) for p in args.summaries.glob("*.json")}))
    args.output.write_text(json.dumps(result))
