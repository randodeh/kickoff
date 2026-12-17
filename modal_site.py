"""Hosts the whole Moment Machine (Node server, big screen, phone page) on Modal.

    modal deploy modal_site.py

Secrets come from your local .env (Modal endpoint URLs, ClickHouse) via Secret.from_dotenv;
the .env file itself is never uploaded with the code. One container holds the live match and the
crowd in memory, so it is pinned to exactly one (min = max = 1) and takes many connections at once.
"""
import subprocess

import modal

app = modal.App("moment-machine-site")

image = (
    modal.Image.debian_slim()
    .apt_install("curl", "ca-certificates")
    .run_commands(
        "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -",
        "apt-get install -y nodejs",
    )
    .add_local_dir(
        ".",
        "/app",
        ignore=[".git", ".git/**", "node_modules/**", ".env", ".env.*", "**/__pycache__/**", ".venv/**", ".vscode/**", "*.py"],
    )
)


@app.function(
    image=image,
    secrets=[modal.Secret.from_dotenv()],
    min_containers=1,
    max_containers=1,
    region="eu",  # close to the venue and to ClickHouse in eu-west-2
    timeout=24 * 60 * 60,
)
@modal.concurrent(max_inputs=1000)
@modal.web_server(3000, startup_timeout=60)
def site():
    subprocess.Popen(["node", "/app/server.js"], cwd="/app", env={**__import__("os").environ, "PORT": "3000"})
