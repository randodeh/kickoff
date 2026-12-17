"""One-off: generate a portrait for every (fictional) player on a Modal GPU with FLUX.1-schnell.

Run:  modal run modal_faces.py      -> writes public/faces/<player id>.jpg
"""

import io
import json
import pathlib

import modal

app = modal.App("moment-machine-faces")
image = modal.Image.debian_slim(python_version="3.12").pip_install(
    "torch", "diffusers", "transformers", "accelerate", "sentencepiece", "protobuf", "pillow"
)
hf_cache = modal.Volume.from_name("hf-cache", create_if_missing=True)


@app.cls(image=image, gpu="L40S", volumes={"/root/.cache/huggingface": hf_cache}, timeout=1800)
class Faces:
    @modal.enter()
    def load(self):
        import torch
        from diffusers import FluxPipeline

        self.pipe = FluxPipeline.from_pretrained("black-forest-labs/FLUX.1-schnell", torch_dtype=torch.bfloat16).to("cuda")

    @modal.method()
    def make(self, jobs):
        import torch

        out = {}
        for pid, prompt, seed in jobs:
            img = self.pipe(
                prompt, num_inference_steps=4, guidance_scale=0.0, height=768, width=640,
                generator=torch.Generator("cuda").manual_seed(seed),
            ).images[0]
            img = img.resize((300, 360))
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=86)
            out[pid] = buf.getvalue()
        return out


LOOKS = [
    "short black curly hair", "a buzz cut", "swept blond hair", "a dark beard", "braided hair",
    "red hair and freckles", "a shaved head", "long dark hair tied back", "stubble and short brown hair",
    "wavy brown hair", "a high-top fade", "short grey-flecked hair",
]
KITS = {"home": "a plain white football shirt with black trim", "away": "a plain deep orange football shirt"}


@app.local_entrypoint()
def main():
    data = json.loads(pathlib.Path("data/match.json").read_text(encoding="utf-8"))
    jobs = []
    for i, p in enumerate(data["players"]):
        prompt = (
            f"esports broadcast portrait of a professional footballer with {LOOKS[(i * 5) % len(LOOKS)]}, "
            f"head and shoulders, arms crossed, wearing {KITS[p['team']]}, dramatic purple and gold rim lighting, "
            "dark purple studio background, photorealistic, sharp focus, no text, no logos"
        )
        jobs.append((p["id"], prompt, 2026 + i * 7))
    res = Faces().make.remote(jobs)
    d = pathlib.Path("public/faces")
    d.mkdir(parents=True, exist_ok=True)
    for pid, b in res.items():
        (d / f"{pid}.jpg").write_bytes(b)
    print(f"wrote {len(res)} portraits to {d}")
