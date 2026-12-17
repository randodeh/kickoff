"""The Moment Machine on Modal.

Three pieces:
  llm      - open-weights LLM (vLLM, OpenAI-compatible) on a serverless GPU. Writes the live explanations.
  risk     - injury-risk model: scores every player on the pitch from live load data.
  what_if  - substitution simulator: each scenario runs in its own Modal Sandbox, in parallel.

Deploy:   modal deploy modal_app.py
Keep the GPU warm for the demo:   KEEP_WARM=1 modal deploy modal_app.py
Without a GPU (no payment method yet):   SKIP_GPU=1 modal deploy modal_app.py
Then copy the three URLs it prints into .env (see .env.example).
"""

import json
import os
import subprocess

import modal

APP_NAME = "moment-machine"
MODEL = "Qwen/Qwen2.5-14B-Instruct"  # set in code: the container re-imports this file
KEEP_WARM = int(os.environ.get("KEEP_WARM", "0"))
GPU = os.environ.get("MOMENT_GPU", "L40S")  # A10G also fits the 7B model

app = modal.App(APP_NAME)

# ---------------------------------------------------------------- LLM on GPU
vllm_image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install("vllm", "huggingface_hub")  # pin a version here if the latest build breaks
)
hf_cache = modal.Volume.from_name("hf-cache", create_if_missing=True)
vllm_cache = modal.Volume.from_name("vllm-cache", create_if_missing=True)


def llm():
    cmd = [
        "vllm", "serve", MODEL,
        "--served-model-name", "moment",
        "--host", "0.0.0.0", "--port", "8000",
        "--max-model-len", "16384",
        "--gpu-memory-utilization", "0.90",
    ]
    subprocess.Popen(cmd)


if os.environ.get("SKIP_GPU") != "1":  # SKIP_GPU=1 deploys only the CPU pieces
    llm = app.function(
        image=vllm_image,
        gpu=GPU,
        scaledown_window=20 * 60,
        timeout=20 * 60,
        min_containers=KEEP_WARM,
        volumes={"/root/.cache/huggingface": hf_cache, "/root/.cache/vllm": vllm_cache},
    )(modal.concurrent(max_inputs=16)(modal.web_server(port=8000, startup_timeout=15 * 60)(llm)))


# ---------------------------------------------------------------- injury-risk model
web_image = modal.Image.debian_slim(python_version="3.12").pip_install("fastapi[standard]")


def score_player(p: dict) -> dict:
    """Load-based injury-risk score, 0-100. Inputs come from the live match feed."""
    reasons = []
    if p.get("position") == "GK":
        return {**p, "risk": 5, "level": "low", "reasons": ["goalkeeper, low running load"]}
    st = float(p["stamina"])
    score = max(0.0, 75 - st) * 1.6
    if st < 55:
        reasons.append(f"stamina {round(st)}/100")
    match_rate, recent_rate = p.get("dist_per_min_match", 0), p.get("dist_per_min_last10", 0)
    if match_rate > 0 and recent_rate > 0:
        drop = 1 - recent_rate / match_rate
        if drop > 0.06:
            score += drop * 80
            reasons.append(f"running output down {round(drop * 100)}% in the last 10 min")
    duels = p.get("duels_last10", 0)
    if duels >= 8:
        score += (duels - 6) * 2
        reasons.append(f"{duels} duels in the last 10 min ({p.get('duels_lost_last10', 0)} lost)")
    if p.get("minutes_played", 0) > 70:
        score += 5
    score = round(min(100.0, score))
    level = "high" if score >= 45 else "medium" if score >= 25 else "low"
    return {**p, "risk": score, "level": level, "reasons": reasons}


@app.function(image=web_image)
@modal.fastapi_endpoint(method="POST")
def risk(payload: dict):
    scored = [score_player(p) for p in payload.get("players", [])]
    scored.sort(key=lambda x: -x["risk"])
    return {"players": scored}


# ---------------------------------------------------------------- what-if simulator in Sandboxes
SIM_CODE = r"""
import json, random, sys
cfg = json.loads(sys.argv[1])
random.seed(cfg.get("seed", 7))
h0, a0 = cfg["score"]
R = cfg["remaining_minutes"]
hr = cfg["home_rate"] * cfg["home_mult"]
ar = cfg["away_rate"] * cfg["away_mult"]
N = cfg.get("n", 20000)
w = d = l = 0
for _ in range(N):
    h, a = h0, a0
    for _m in range(R):
        if random.random() < hr: h += 1
        if random.random() < ar: a += 1
    if h > a: w += 1
    elif h == a: d += 1
    else: l += 1
print(json.dumps({"win": w / N, "draw": d / N, "loss": l / N, "sims": N}))
"""
sandbox_image = modal.Image.debian_slim(python_version="3.12")


@app.function(image=web_image, timeout=180)
@modal.fastapi_endpoint(method="POST")
def what_if(payload: dict):
    """payload: {score:[h,a], remaining_minutes, home_rate, away_rate, scenarios:[{name, home_mult, away_mult}]}"""
    sb_app = modal.App.lookup(APP_NAME, create_if_missing=True)
    runs = []
    for i, sc in enumerate(payload["scenarios"]):
        cfg = {
            "score": payload["score"], "remaining_minutes": payload["remaining_minutes"],
            "home_rate": payload["home_rate"], "away_rate": payload["away_rate"],
            "home_mult": sc["home_mult"], "away_mult": sc["away_mult"], "seed": 100 + i,
        }
        sb = modal.Sandbox.create(app=sb_app, image=sandbox_image, timeout=120)
        proc = sb.exec("python", "-c", SIM_CODE, json.dumps(cfg))
        runs.append((sc, sb, proc))
    results = []
    for sc, sb, proc in runs:
        out = proc.stdout.read()
        proc.wait()
        sb.terminate()
        try:
            results.append({**sc, **json.loads(out), "sandbox_id": sb.object_id})
        except Exception:
            results.append({**sc, "error": out[-300:] or proc.stderr.read()[-300:]})
    return {"results": results}
