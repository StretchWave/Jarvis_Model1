from pathlib import Path
import tempfile, os, subprocess, shutil, time, json
from playwright.sync_api import sync_playwright

repo = Path.cwd()
packed = os.environ.get("JARVIS_TEST_PACKAGED") == "1"
root = repo / "release/windows/win-unpacked/resources/app" if packed else repo
exe = (
    repo / "release/windows/win-unpacked/JARVIS.exe"
    if packed
    else repo / "node_modules/electron/dist/electron.exe"
)
with tempfile.TemporaryDirectory() as t:
    env = {k: os.environ[k] for k in ["SystemRoot", "PATH", "ComSpec", "ProgramFiles"]}
    env.update(
        {
            k: t
            for k in ["USERPROFILE", "HOME", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"]
        }
    )
    env.update(JARVIS_PORT="0", JARVIS_FAST_PROVIDER="mock", ELECTRON_RUN_AS_NODE="1")
    proj = Path(t) / "fixture"
    proj.mkdir()
    (proj / "a.js").write_text("return 1;  ")
    driver = Path(t) / "start.mjs"
    driver.write_text(
        "global.fetch=async()=>{throw Error('blocked')};const {startService}=await import("
        + json.dumps((root / "src/service.ts").as_uri())
        + ");const {KokoroTTSProvider}=await import("
        + json.dumps((root / "src/voice/kokoro_tts.ts").as_uri())
        + ");const svc=await startService();"
        + "svc.core.voice.neuralProvider=new KokoroTTSProvider(svc.core.logger,"
        + json.dumps(str(Path.home() / ".jarvis/models/tts/kokoro"))
        + ");"
    )

    def client(action=""):
        return subprocess.run(
            [shutil.which("node"), str(root / "src/client.cjs"), action],
            cwd=t,
            env=env,
            text=True,
            capture_output=True,
            timeout=14,
        )

    p = subprocess.Popen(
        [str(exe), "--experimental-strip-types", str(driver)],
        cwd=t,
        env=env,
        creationflags=subprocess.CREATE_NO_WINDOW,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        for _ in range(100):
            if p.poll() != None:
                raise Exception("child launch failed")
            if list(Path(t).glob("Jarvis/runtime/*.json")):
                break
            time.sleep(0.15)
        result = client()
        assert result.returncode == 0, result.stderr
        url, code = result.stdout.split()[1], result.stdout.strip().split()[-1]
        with sync_playwright() as w:
            b = w.chromium.launch(channel="msedge", headless=True)
            page = b.new_page(reduced_motion="reduce")
            page.set_default_timeout(9500)
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("dialog", lambda d: d.accept())
            page.goto(url)
            page.locator("dialog input[type=password]").fill(code)
            page.locator("dialog button", has_text="Connect").click()
            page.wait_for_timeout(1000)
            pid = page.evaluate(
                """async path=>(await (await fetch('/api/projects',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path,name:'safe'})})).json()).project.id""",
                str(proj),
            )
            page.wait_for_function("()=>!!window.openMissionDesk")
            page.evaluate(
                """async pid=>{await fetch('/api/missions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({op:'create',id:crypto.randomUUID(),request:crypto.randomUUID(),policy:{projectId:pid},objective:'Verify the sample desktop project',revision:'unresolved',budget:0,criteria:[]})})}""",
                pid,
            )
            for w1, h1 in [
                (1920, 1080),
                (1366, 768),
                (1024, 720),
                (819, 576),
                (683, 480),
            ]:
                page.set_viewport_size(dict(width=w1, height=h1))
                for key in ["missions", "inbox", "agents", "phone", "report"]:
                    page.evaluate("key=>window.openMissionDesk(key)", key)
                    page.locator(".desk-heading").wait_for()
                    assert page.evaluate(
                        "()=>{const el=document.querySelector('.desk');return el.scrollWidth<=el.clientWidth+1&&document.querySelector('.dispatch-bar .danger').getBoundingClientRect().right<=innerWidth}"
                    ), (w1, key)
                print("PASS", w1, h1, flush=True)
            page.set_viewport_size(dict(width=1366, height=768))
            page.evaluate("window.openMissionDesk('missions')")
            page.get_by_role("button", name="Missions", exact=True).focus()
            page.keyboard.press("Enter")
            page.locator(".desk-heading").wait_for()
            page.keyboard.press("Tab")
            assert page.evaluate(
                "()=>getComputedStyle(document.activeElement).outlineStyle!=='none'"
            )
            page.route("**/api/usage", lambda r: r.fulfill(status=503, body="{}"))
            page.evaluate("window.openMissionDesk('agents')")
            page.get_by_text("Retry", exact=True).wait_for()
            page.unroute("**/api/usage")
            page.get_by_text("Retry", exact=True).click()
            page.locator(".desk-heading").wait_for()
            page.evaluate("window.openMissionDesk('missions')")
            page.get_by_role("button", name="Pause all", exact=True).click()
            page.get_by_role("button", name="Release hold", exact=True).wait_for()
            page.context.close()
            assert p.poll() is None
            reconnect = client()
            assert reconnect.returncode == 0 and reconnect.stdout.split()[1] == url
            page = b.new_page(reduced_motion="reduce")
            page.set_default_timeout(9500)
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("dialog", lambda d: d.accept())
            page.goto(url)
            page.locator("dialog input[type=password]").fill(reconnect.stdout.split()[-1])
            page.locator("dialog button", has_text="Connect").click()
            page.wait_for_function("()=>!!window.openMissionDesk")
            page.evaluate("window.openMissionDesk('missions')")
            page.get_by_text("Verify the sample desktop project", exact=True).first.wait_for()
            page.get_by_role("button", name="Release hold", exact=True).click()
            print("PASS client closure, fresh pairing, same mission and persisted hold")
            page.get_by_role("button", name="Open sandbox", exact=True).click()
            page.wait_for_function(
                "()=>document.querySelector('details.sandbox-panel')?.open"
            )
            print("PASS pause, release and sandbox", errors)
            page.locator("#closeActivityBtn").click()
            page.locator("#railChatBtn").click()
            import base64

            wav = base64.b64encode(
                (repo / "docs/phase8/bm_george-1.0.wav").read_bytes()
            ).decode()
            page.evaluate(
                """encoded=>{
      window.sample=Uint8Array.from(atob(encoded),x=>x.charCodeAt(0)).buffer;
      navigator.mediaDevices.getUserMedia=async()=>{
        const ctx=audioEngine.ctx,stream=ctx.createMediaStreamDestination();
        const src=ctx.createBufferSource();src.buffer=await ctx.decodeAudioData(window.sample.slice(0));
        src.connect(stream);src.start(ctx.currentTime+.15);window.fake=stream.stream;return fake
      }
   }""",
                wav,
            )
            page.locator("#micBtn").click()
            page.wait_for_function("()=>promptInput.value.length>0", timeout=19000)
            print("Local recognizer", page.evaluate("()=>promptInput.value"))
            assert page.evaluate(
                "()=>!capture&&fake.getTracks().every(t=>t.readyState==='ended')"
            )
            page.locator("#micBtn").click()
            page.locator("#muteMic").click()
            assert page.evaluate("()=>micMuted&&micBtn.disabled&&!capture")
            page.locator("#muteMic").click()
            assert page.evaluate(
                """async ()=>{const statuses=[];for(const data of [
                {text:'x',speed:0},{text:'x',voice:'unknown'},{text:'x'.repeat(9000)}
                ])statuses.push((await fetch('/api/voice/synthesize',{method:'POST',
                headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).status);
                return statuses}"""
            ) == [400,400,413]
            page.wait_for_function("()=>ttsClient.neuralAvailable")
            page.evaluate(
                r"""()=>{window.realReply=ttsClient.speakResponse(
                'All twelve tests passed, sir. The review copy is ready.\n\nThe original files are still untouched.')}"""
            )
            page.wait_for_function("()=>ttsClient.playback.gaps.length>0", timeout=45000)
            timings = page.evaluate("()=>ttsClient.playback")
            print("Local Kokoro", timings, flush=True)
            assert timings["provider"] == "bm_lewis" and max(timings["gaps"]) < 150
            assert page.evaluate(
                "()=>{ttsClient.stop();return !ttsClient.isSpeaking&&audioEngine.sources.size===0}"
            )
            page.evaluate(
                """()=>{ttsClient.neuralAvailable=true;ttsClient.fetchAudioBuffer=async()=>sample.slice(0);window.playing=ttsClient.speakResponse('The test has finished. '.repeat(20))}"""
            )
            page.wait_for_function("()=>audioEngine.sources.size>=2")
            print("Playback", page.evaluate("()=>ttsClient.playback"))
            assert page.evaluate(
                "()=>ttsClient.playback.gaps.length>0&&ttsClient.playback.gaps.every(v=>v<150)"
            )
            assert page.evaluate(
                "()=>{ttsClient.stop();return !ttsClient.isSpeaking&&audioEngine.sources.size===0}"
            )
            assert page.evaluate(
                "()=>spokenBrief('Done.\\nAPI key: secret\\nC:/project/app.js\\n'+String.fromCharCode(96).repeat(3)+'hidden').trim()==='Done.'"
            )
            page.evaluate("handleTranscript('New mission check the file',.9)")
            assert page.locator("#newOrchGoalInput").input_value() == "check the file"
            print(
                "PASS local synthetic microphone, hard mute, scheduled playback, interrupt, brief and new draft",
                errors,
            )
            assert not errors
            b.close()
        client("stop")
        p.wait(timeout=10)
    finally:
        if p.poll() == None:
            p.kill()
        out, err = p.communicate()
