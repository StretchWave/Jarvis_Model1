import subprocess, json, os, base64, wave, io
from pathlib import Path

root = Path(__file__).resolve().parents[1]
model = Path.home() / ".jarvis/models/tts/kokoro"
destination = root / "docs/phase8"
destination.mkdir(exist_ok=True)
env = {
    k: os.environ[k]
    for k in ("SystemRoot", "TEMP", "TMP", "PATH", "USERPROFILE", "LOCALAPPDATA")
    if k in os.environ
}
env.update(OMP_NUM_THREADS="2", OPENBLAS_NUM_THREADS="1")
proc = subprocess.Popen(
    [
        str(model / "venv/Scripts/python.exe"),
        str(root / "scripts/kokoro_worker.py"),
        str(model),
    ],
    env=env,
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    text=True,
    creationflags=subprocess.CREATE_NO_WINDOW,
)
try:
    ready = json.loads(proc.stdout.readline())
    assert ready["type"] == "ready"
    samples = [
        "All twelve tests passed, sir. The review copy is ready.",
        "Two agents share one quota. I paused the next edit to protect the review budget. We can resume in fifteen minutes, or you can choose another model.",
        "The A P I returned code four twenty nine. Three of the twelve checks are pending. No files were changed.",
    ]
    records = []
    for i, line in enumerate(samples):
        for speed in [0.95, 1.0]:
            voices = ["bm_george", "bm_lewis"]
            if (i + int(speed == 1)) % 2:
                voices.reverse()
            for voice in voices:
                request = dict(
                    id=str(len(records)), text=line, speed=speed, voice=voice
                )
                print(json.dumps(request), file=proc.stdin, flush=True)
                result = json.loads(proc.stdout.readline())
                assert result["success"]
                audio = base64.b64decode(result["audioBase64"])
                with wave.open(io.BytesIO(audio)) as f:
                    assert f.getframerate() == 24000 and f.getnframes() > 24000
                if i == 0:
                    (destination / f"{voice}-{speed}.wav").write_bytes(audio)
                records.append(
                    dict(
                        **request,
                        model=ready["model"],
                        ms=round(result["latencyMs"]),
                        seconds=round(result["durationSec"], 2),
                    )
                )
                print(voice, speed, records[-1]["ms"], flush=True)
    (destination / "timings.json").write_text(
        json.dumps(records, indent=2) + "\n", encoding="utf8"
    )
finally:
    proc.stdin.close()
    try:
        proc.wait(timeout=6)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
