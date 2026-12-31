"""Exercise the unpacked Windows launcher in a disposable profile."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

repo = Path.cwd()
folder = repo / "release/windows/win-unpacked"
exe = folder / "JARVIS.exe"
client = folder / "resources/app/src/client.cjs"
assert exe.is_file() and client.is_file()
with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as temp:
    root = Path(temp)
    profile = root / ".jarvis_data"
    profile.mkdir()
    (profile / "jarvis.db").touch()  # Choose this working directory in packaged mode.
    env = {k: os.environ[k] for k in ("SystemRoot", "PATH", "ComSpec", "ProgramFiles")}
    for key in ("USERPROFILE", "HOME", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"):
        env[key] = temp
    env.update(JARVIS_PORT="0", JARVIS_FAST_PROVIDER="mock")
    node = shutil.which("node")

    def local(action=""):
        return subprocess.run(
            [node, str(client), action], cwd=root, env=env, capture_output=True, timeout=12
        )

    def launch():
        return subprocess.Popen(
            [str(exe), "--user-data-dir=" + str(root / "desktop"), "--disable-background-networking",
             "--no-first-run"], cwd=root, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )

    def close_client(proc):
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=8)

    app = launch()
    try:
        for _ in range(120):
            assert app.poll() is None
            if list((root / "Jarvis/runtime").glob("*.json")):
                break
            time.sleep(0.2)
        first = local()
        assert first.returncode == 0, "No isolated service published"
        url = first.stdout.split()[1]
        time.sleep(4)
        assert app.poll() is None
        close_client(app)
        assert local().stdout.split()[1] == url
        print("PASS packaged launcher and service survival after abrupt client exit")
        app = launch()
        time.sleep(5)
        assert app.poll() is None
        assert local().stdout.split()[1] == url
        assert len(list((root / "Jarvis/runtime").glob("*.json"))) == 1
        print("PASS reopened desktop with a single service endpoint")
    finally:
        close_client(app)
        stopped = local("stop")
        for _ in range(60):
            if not list((root / "Jarvis/runtime").glob("*.json")):
                break
            time.sleep(0.2)
        assert stopped.returncode == 0 and local().returncode != 0, "Check the test service"
        print("PASS explicit authenticated shutdown")
