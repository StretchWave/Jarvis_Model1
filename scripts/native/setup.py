"""Provision a dedicated WSL2 runtime. Never import or upgrade another distribution."""
import base64, hashlib, io, os, subprocess, tarfile, tempfile
from pathlib import Path

DISTRO = "Jarvis-Worker-v1"
WSL = Path(os.environ["SystemRoot"]) / "System32/wsl.exe"
HOME = Path(os.environ["LOCALAPPDATA"]) / "Jarvis" / DISTRO
URL = "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86_64/alpine-minirootfs-3.23.8-x86_64.tar.gz"
SHA256 = "56e2810205c17a5dff78cdd7b2c2af4ccdef16f18d765d5bb0f527438b136676"
def run(*args, **kwargs):
    subprocess.run([WSL,"-d",DISTRO,"-u","root","--cd","/","--exec",*args],check=True,**kwargs)

def install():
    with tempfile.TemporaryDirectory() as tmp:
        archive = Path(tmp)/"alpine.tar.gz"
        subprocess.run(["curl.exe","-fsSL","--proto","=https",URL,"-o",archive],check=True)
        if hashlib.sha256(archive.read_bytes()).hexdigest()!=SHA256:
            raise ValueError("Unexpected Alpine digest")
        image=Path(tmp)/"root.tar"
        with tarfile.open(archive) as src,tarfile.open(image,"w") as dst:
            for entry in src:
                dst.addfile(entry,src.extractfile(entry) if entry.isfile() else None)
            data=b"[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n[boot]\nsystemd=false\n[network]\ngenerateHosts=false\n"
            conf=tarfile.TarInfo("etc/wsl.conf")
            conf.size=len(data)
            dst.addfile(conf,io.BytesIO(data))
        HOME.mkdir(parents=True,exist_ok=False)
        subprocess.run([WSL,"--import",DISTRO,HOME,image,"--version","2"],check=True)

CLIS = {
    "codex": ("@openai/codex/-/codex-0.180.0-linux-x64.tgz","J4NDVus5omTCK+onN+a8KFUcXmP2ddc3FB/FPikrGQfIU5eJyMZ/5gu5bvp49+9pbbvx2YwO6VDMqmT+arcyQg=="),
    "opencode": ("opencode-linux-x64-musl/-/opencode-linux-x64-musl-1.19.6.tgz","8hpOy4jogGewFDKDIyh4sLiDKsMKYmP0s6Y5xh2EgVgAkIjvj9sftxw2s9u6Ah4xKoUZ9nbu1Zbf4K03jL4qmg==")
}
def tools():
    for name,(url,digest) in CLIS.items():
        with tempfile.TemporaryDirectory() as tmp:
            pkg=Path(tmp)/"cli.tgz"
            subprocess.run(["curl.exe","-fsSL","--proto","=https","https://registry.npmjs.org/"+url,"-o",pkg],check=True)
            with pkg.open("rb") as f:
                if hashlib.file_digest(f,"sha512").digest()!=base64.b64decode(digest):
                    raise ValueError("Unexpected CLI digest")
            with tarfile.open(pkg) as tar:
                for member in tar:
                    if member.isfile() and member.name.endswith("/"+name):
                        binary=Path(tmp)/name
                        import shutil
                        with binary.open("wb") as out:
                            shutil.copyfileobj(tar.extractfile(member),out)
                        with binary.open("rb") as f:
                            run("/bin/sh","-ec","mkdir -p /opt/cli; cat > /opt/cli/"+name+"; chmod 755 /opt/cli/"+name,stdin=f)
                        print(name,member.size,flush=True)
                        break
                else: raise ValueError("Missing executable")

if __name__=="__main__":
    if not HOME.exists():
        install()
    run("/bin/sh","-ec","uname -a; test ! -e /mnt/c/Windows; cat /sys/fs/cgroup/cgroup.controllers; apk add --no-cache python3 bubblewrap libseccomp iproute2-minimal libstdc++ ca-certificates")
    tools()
