"""Fetch and verify the Windows CPU speech package. No post-install scripts run."""

from pathlib import Path
import base64, hashlib, urllib.request, tarfile, tempfile, os, io, shutil

if os.name != "nt":
    raise SystemExit("Windows only")
dest = Path(__file__).resolve().parents[1] / "node_modules" / "jarvis-moonshine"
if dest.exists():
    raise SystemExit("Speech assets already installed")
if shutil.disk_usage(dest.parent).free < 11 * 1024**3:
    raise SystemExit("Disk space low")
with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
    runtime = Path(tmp) / "bundle"
    runtime.mkdir()
    for package, integrity in [
        (
            "sherpa-onnx-node",
            "VAwp1vsgjFH7k9OyLiAldKujzEGW7fUqXxBLgYfxIA4nQoJL5sHbpuMA+xfT0bo6XIIlOMPQUMTHaVR96++BhA==",
        ),
        (
            "sherpa-onnx-win-x64",
            "Lf1A2KpglbuiGpGDZYmZmsCmo52VzpKJD/3UU2ZGbva1vx2SdrOy6regSTJEJ5+qLS+eyJTYZ6O78gwWNFPR3g==",
        ),
        (
            "sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27",
            "9ec31b342d8fa3240c3b81b8f82e1cf7e3ac467c93ca5a999b741d5887164f8d",
        ),
    ]:
        model = "moonshine" in package
        url = (
            f"https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/{package}.tar.bz2"
            if model
            else f"https://registry.npmjs.org/{package}/-/{package}-2.0.4.tgz"
        )
        data = urllib.request.urlopen(url, timeout=45).read(35000000)
        observed = (
            hashlib.sha256(data).hexdigest()
            if model
            else base64.b64encode(hashlib.sha512(data).digest()).decode()
        )
        if observed != integrity:
            raise ValueError("Asset integrity mismatch")
        folder = runtime / ("models" if model else package)
        folder.mkdir()
        with tarfile.open(fileobj=io.BytesIO(data)) as archive:
            for item in archive:
                name = Path(item.name).name
                if not item.isfile() or not name.endswith(
                    (
                        ".ort",
                        "LICENSE",
                        ".onnx",
                        ".txt",
                        ".dll",
                        ".node",
                        ".js",
                        ".json",
                    )
                ):
                    continue
                if not name.isascii() or ":" in name or item.size > 40000000:
                    raise ValueError("Invalid entry")
                with (folder / name).open("xb") as f:
                    f.write(archive.extractfile(item).read())
        print(package, "verified")
    runtime.rename(dest)
