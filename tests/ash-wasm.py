#!/usr/bin/env python3
"""ASH WASM-core gates (native/ash-core via js/ash-worker.js worker glue):

For each golden config: synthesize with the ash-core WASM workers (the
only engine — there is no JS fallback) and diff the BRIR against the
upstream golden WAV (gate rel. RMS <= -80 dB, except G10 parametric
whose LM fit deviates from scipy upstream by design, and G1u which
needs a direct CORS-free SOFA fetch). Also gates the worker LUFS
against its known value and the capture-pair chain against the
true-stereo channels from the same synth. Usage:
python3 tests/ash-wasm.py [G1,G3,...]
"""
import json, os, subprocess, sys, time
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8140
URL = f"http://127.0.0.1:{PORT}/index.html"
EXP = json.load(open(os.path.join(ROOT, "golden/expectations.json")))

SUBMAP = {"A": "resp_a", "B": "resp_b", "C": "resp_c", "D": "resp_d", "E": "resp_e",
          "F": "resp_f", "G": "resp_g", "H": "resp_h", "I": "resp_i", "J": "resp_j",
          "K": "resp_k", "L": "resp_l", "M": "resp_m", "N": "resp_n", "O": "resp_o", "P": "resp_p"}
ELFMAP = {"None": "none", "ISO100-50": "iso100_50"}
EXPECTED_LUFS = -10.179362057828056

SYNTH_JS = r"""
async (cfg) => {
  const set=(id,v)=>{const el=document.getElementById(id); if(!el) throw new Error('missing '+id); el.value=v; el.dispatchEvent(new Event('change',{bubbles:true})); el.dispatchEvent(new Event('input',{bubbles:true}));};
  const setText=(id,text)=>{const el=document.getElementById(id); const opt=[...el.options].find(o=>o.textContent.trim()===text); if(!opt) throw new Error('no option '+text+' in '+id); el.value=opt.value; el.dispatchEvent(new Event('change',{bubbles:true})); el.dispatchEvent(new Event('input',{bubbles:true}));};
  set('ashSpaceSelect', cfg.spaceId);
  set('ashListenerTypeSelect','dummy');
  await new Promise(r=>setTimeout(r,150));
  set('ashDatasetSelect','SADIE');
  await new Promise(r=>setTimeout(r,150));
  set('ashListenerSelect','0');
  setText('ashRoomTargetSelect', cfg.roomTargetText);
  set('ashDriverEarSelect', cfg.driverEar);
  set('ashLoudnessSelect', cfg.elf);
  set('ashLfExtSelect', cfg.sub);
  set('ashSampleRateSelect', String(cfg.exportFs));
  set('advSpatialRes', String(cfg.spatialRes));
  await new Promise(r=>setTimeout(r,100));
  set('advCalibMethod', cfg.calibMethod);
  document.getElementById('advGeneralFirLen').value=String(cfg.firLen);
  const xo=document.getElementById('ashLfXoverSlider'); xo.value=String(cfg.xo); xo.dispatchEvent(new Event('input',{bubbles:true}));
  const dg=document.getElementById('ashDirectGainSlider'); dg.value=String(cfg.directGainDb); dg.dispatchEvent(new Event('input',{bubbles:true}));
  document.getElementById('advZeroPhaseLfExt').checked = cfg.fbFiltering != null ? !!cfg.fbFiltering : true;
  document.getElementById('ashHpRolloffCheck').checked = cfg.hpRolloff != null ? !!cfg.hpRolloff : false;
  if (!cfg.fl) {
    set('ashFlAzimSelect','30'); set('ashFlElevSelect','0');
    document.getElementById('ashFlGainInput').value='0';
    set('ashFrAzimSelect','330'); set('ashFrElevSelect','0');
    document.getElementById('ashFrGainInput').value='0';
  }
  if (cfg.fl) {
    set('ashFlAzimSelect', String(cfg.fl.az)); set('ashFlElevSelect', String(cfg.fl.elev));
    document.getElementById('ashFlGainInput').value=String(cfg.fl.gain_db);
    set('ashFrAzimSelect', String(cfg.fr.az)); set('ashFrElevSelect', String(cfg.fr.elev));
    document.getElementById('ashFrGainInput').value=String(cfg.fr.gain_db);
  }
  const t=performance.now();
  await synthesizeAsh4chBrir();
  const dt=(performance.now()-t)/1000;
  const chs=state.brirRawChannels||[];
  const peaks=chs.map(ch=>{let m=0; for(let i=0;i<ch.length;i++){const a=Math.abs(ch[i]); if(a>m)m=a;} return m;});
  // golden compare
  let golden=null;
  if (cfg.goldenFile && chs.length===4 && chs[0].length>0) {
    const buf=await (await fetch('golden/'+cfg.goldenFile)).arrayBuffer();
    const dv=new DataView(buf); const u8=new Uint8Array(buf);
    let off=12, dataOff=0, dataSize=0;
    while (off+8<=dv.byteLength) {
      const id=String.fromCharCode(u8[off],u8[off+1],u8[off+2],u8[off+3]);
      const sz=dv.getUint32(off+4,true);
      if (id==='data') { dataOff=off+8; dataSize=sz; break; }
      off+=8+sz;
    }
    const frames=Math.floor(dataSize/12);
    let se=0, sr=0, md=0;
    const nCmp=Math.min(frames, chs[0].length);
    for (let i=0;i<nCmp;i++) for (let c=0;c<4;c++) {
      const p=dataOff+(i*4+c)*3;
      let v=u8[p]|(u8[p+1]<<8)|(u8[p+2]<<16); if (v&0x800000) v-=0x1000000;
      const g=v/8388607.0; const d=chs[c][i]-g;
      se+=d*d; sr+=g*g; md=Math.max(md,Math.abs(d));
    }
    golden={frames, relDb:10*Math.log10(Math.max(se,1e-30)/Math.max(sr,1e-30)), maxAbs:md, lenMatch: frames===chs[0].length};
  }
  if (typeof flushBrirAnalysis === 'function') flushBrirAnalysis();
  let specSum=null;
  try {
    const ll=state.brirGridSpectra && state.brirGridSpectra.LL;
    if (ll && ll.magSq) { let s=0; for (let i=0;i<ll.magSq.length;i++) s+=ll.magSq[i]; specSum=s; }
  } catch(_) {}
  return {sec:dt, frames:chs[0]?chs[0].length:0, peaks, scale:state.brirExportScale, crop:state.brirCropSamples,
          peakGlobal:state.brirMaxAmpEst, golden, telemetry:state.brirTelemetry, specSum};
}
"""

LUFS_JS = r"""
async () => {
  const fs=44100, n=fs*3;
  const buf=new OfflineAudioContext(2,n,fs).createBuffer(2,n,fs);
  let s=12345; const rnd=()=>{s=(s*1103515245+12345)&0x7fffffff; return s/0x40000000-1;};
  const L=buf.getChannelData(0), R=buf.getChannelData(1);
  for(let i=0;i<n;i++){ L[i]=rnd()*0.4*Math.exp(-i/(n*0.7)); R[i]=rnd()*0.3; }
  prewarmAshWorkers();
  await new Promise(r=>setTimeout(r,800));
  const wk=await computeIntegratedLufsInWorker([L,R], fs);
  return {wk};
}
"""

CAPTURE_JS = r"""
async (cfg) => {
  const set=(id,v)=>{const el=document.getElementById(id); el.value=v; el.dispatchEvent(new Event('change',{bubbles:true})); el.dispatchEvent(new Event('input',{bubbles:true}));};
  set('ashSpaceSelect','AS-043');
  set('ashListenerTypeSelect','dummy');
  await new Promise(r=>setTimeout(r,150));
  set('ashDatasetSelect','SADIE');
  await new Promise(r=>setTimeout(r,150));
  set('ashListenerSelect','0');
  set('ashRoomTargetSelect','flat');
  set('ashDriverEarSelect','oe');
  set('ashLoudnessSelect','none');
  set('ashLfExtSelect','resp_i');
  set('ashSampleRateSelect',String(cfg.exportFs));
  set('advSpatialRes','0');
  set('advCalibMethod','Min. Phase FIR - Enhanced');
  document.getElementById('advGeneralFirLen').value='4096';
  document.getElementById('advZeroPhaseLfExt').checked=true;
  document.getElementById('ashHpRolloffCheck').checked=false;
  const xo=document.getElementById('ashLfXoverSlider'); xo.value='105'; xo.dispatchEvent(new Event('input',{bubbles:true}));
  const dg=document.getElementById('ashDirectGainSlider'); dg.value='3'; dg.dispatchEvent(new Event('input',{bubbles:true}));
  const dirs=[{azimDeg:30,elevDeg:0},{azimDeg:90,elevDeg:15},{azimDeg:200,elevDeg:-30}];
  const gains=[0,-3,2];
  const cap=await synthesizeAsh4chBrir({captureDirs:dirs, capturePairGainsDb:gains});
  if(!cap || !cap.pairs) return {error:'capture returned null'};
  // Pair 0 (az30/el0, 0 dB pair gain) must equal the true-stereo FL pair
  // from the same synth (identical chain; TS FL gain defaults to 0 dB).
  let se=0, sr=0, md=0;
  for(let e=0;e<2;e++){
    const a=cap.pairs[0][e], b=state.brirRawChannels[e]; const n=Math.min(a.length,b.length);
    for(let i=0;i<n;i++){ const dd=a[i]-b[i]; se+=dd*dd; sr+=b[i]*b[i]; md=Math.max(md,Math.abs(dd)); }
  }
  const peakOf=(ch)=>{let m=0; for(let i=0;i<ch.length;i++) m=Math.max(m,Math.abs(ch[i])); return m;};
  return {relDb:10*Math.log10(Math.max(se,1e-30)/Math.max(sr,1e-30)), maxAbs:md,
          taps:cap.taps, tapsExpected:state.brirRawChannels[0].length,
          pair1Peak:Math.max(peakOf(cap.pairs[1][0]),peakOf(cap.pairs[1][1])),
          pair2Peak:Math.max(peakOf(cap.pairs[2][0]),peakOf(cap.pairs[2][1]))};
}
"""

def cfg_for(key, exp):
    space_id = exp["space"].split(" ")[0]
    sub_letter = exp["sub"].replace("LFR-", "")[0] if exp["sub"].startswith("LFR-") else "I"
    df = exp["df_mode"]
    calib = {"Enhanced": "Min. Phase FIR - Enhanced", "Simple": "Min. Phase FIR - Simple",
             "Parametric": "Parametric EQ"}[df]
    return {
        "spaceId": space_id,
        "roomTargetText": exp["room_target"],
        "driverEar": exp["hp_comp"].lower(),
        "elf": ELFMAP.get(exp["elf"], exp["elf"].lower()),
        "sub": SUBMAP.get(sub_letter, "none"),
        "xo": exp["crossover_f"],
        "exportFs": exp["export_fs"],
        "spatialRes": exp.get("spatial_res", 0),
        "calibMethod": calib,
        "firLen": exp["fir_len"],
        "directGainDb": exp["direct_gain_db"],
        "fbFiltering": exp.get("fb_filtering", None),
        "hpRolloff": exp.get("hp_rolloff_comp", None),
        "fl": exp.get("fl"), "fr": exp.get("fr"),
        "goldenFile": exp["file"],
    }

def main():
    wanted = sys.argv[1].split(",") if len(sys.argv) > 1 else ["G1_AS043", "G3_AS148_anechoic", "G5_AS003_long", "G6_AS006_simple", "G8_AS043_high", "G9_AS043_48k", "G12_AS015_5sector"]
    server = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
                              cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.0)
    fails = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=[
                "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
                "--autoplay-policy=no-user-gesture-required"])
            page = browser.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(URL, wait_until="domcontentloaded")
            page.wait_for_timeout(5000)
            page.evaluate("document.querySelector('.intro-x')?.click()")
            page.wait_for_timeout(300)
            for key in wanted:
                # Fresh page per config: synth controls/state carry over.
                page.goto(URL, wait_until="domcontentloaded")
                page.wait_for_timeout(5000)
                page.evaluate("document.querySelector('.intro-x')?.click()")
                page.wait_for_timeout(300)
                if errors:
                    fails.append(f"pageerrors(lead-in {key}): {errors[:3]}")
                    errors.clear()
                exp = EXP[key]
                rW = page.evaluate(SYNTH_JS, cfg_for(key, exp))
                gW = rW.get("golden")
                telW = rW.get("telemetry") or {}
                print(f"== {key} frames exp={exp['frames']} wasm={rW['frames']} crop={rW['crop']}")
                print(f"   time wasm={rW['sec']:.2f}s | peakGlobal wasm={rW['peakGlobal']:.6f} exp={exp['max_amp']:.6f}")
                if gW:
                    print(f"   golden wasm relRMS {gW['relDb']:.1f} dB maxAbs {gW['maxAbs']:.2e} lenMatch={gW['lenMatch']}")
                print(f"   telemetry itd={telW.get('itdMs')} c50L={telW.get('c50L')} specSum={rW.get('specSum')}")
                sys.stdout.flush()
                if not rW["frames"]:
                    fails.append(f"{key}: synthesis produced no BRIR")
                elif key != "G10_AS043_parametric" and gW and gW["relDb"] > -80:
                    fails.append(f"{key}: wasm-vs-golden relRMS {gW['relDb']:.1f} dB > -80")
                if rW["frames"] and rW["frames"] != exp["frames"]:
                    fails.append(f"{key}: wasm frames {rW['frames']} != exp {exp['frames']}")
                if gW and not gW["lenMatch"]:
                    fails.append(f"{key}: golden length mismatch")
            # LUFS worker gate (ash-core vs known value for the seeded signal)
            lu = page.evaluate(LUFS_JS)
            print(f"== LUFS wasm={lu['wk']} expected={EXPECTED_LUFS}")
            if lu["wk"] is None or abs(lu["wk"] - EXPECTED_LUFS) > 0.05:
                fails.append(f"LUFS wasm {lu['wk']} vs expected {EXPECTED_LUFS}")
            # Capture-pair gate (js/ash-synthesis.js captureDirs via worker, both rates)
            for exportFs in (44100, 48000):
                cap = page.evaluate(CAPTURE_JS, {"exportFs": exportFs})
                print(f"== capture @{exportFs}Hz {json.dumps(cap)}")
                if (cap.get("error") or cap["relDb"] > -80 or cap["taps"] != cap["tapsExpected"]
                        or not (cap["pair1Peak"] > 0.01) or cap["pair2Peak"] != 0):
                    fails.append(f"capture @{exportFs}: {cap}")
            browser.close()
            if errors:
                fails.append(f"pageerrors: {errors[:3]}")
    finally:
        server.terminate()
    if fails:
        print("FAILURES:")
        for f in fails:
            print(" -", f)
        sys.exit(1)
    print("all ash-wasm gates passed")

if __name__ == "__main__":
    main()
