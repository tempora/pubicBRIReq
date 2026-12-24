    /**
     * ============================================================================
     * 1. REFERENCE TARGET BOUNDS (ZERO PRELOADED IEMS OR PRESET TEMPLATES)
     * ============================================================================
     */

    // Shaded tolerance band drawn around the selected speaker target on the
    // graph: target +/- TARGET_BOUNDS_DB (dB).
    const TARGET_BOUNDS_DB = 2.5;

    // Single-Line Speaker & Spatial Audio Preference Target Curves (1 kHz = 0.0 dB anchor)
    const SPEAKER_TARGETS = {
      raw_notilt: {
        id: "raw_notilt",
        label: "Raw — No Tilt (Flat, 0 dB/oct)",
        evalAt: () => 0.0
      },
      tilt1db: {
        id: "tilt1db",
        label: "Simple -1 dB/oct Tilt",
        evalAt: (f) => -1.0 * Math.log2(Math.max(1e-3, f) / 1000.0)
      },
      toole: {
        id: "toole",
        label: "Floyd Toole Speaker Target",
        points: [
          { f: 20, db: 2.5 },
          { f: 40, db: 2.3 },
          { f: 80, db: 1.8 },
          { f: 150, db: 1.2 },
          { f: 300, db: 0.7 },
          { f: 600, db: 0.3 },
          { f: 1000, db: 0.0 },
          { f: 2000, db: -0.5 },
          { f: 4000, db: -1.1 },
          { f: 8000, db: -1.8 },
          { f: 12000, db: -2.4 },
          { f: 16000, db: -3.0 },
          { f: 20000, db: -3.5 }
        ]
      },
      harman: {
        id: "harman",
        label: "Harman Speaker Target",
        points: [
          { f: 20, db: 6.4 },
          { f: 40, db: 6.3 },
          { f: 60, db: 5.8 },
          { f: 80, db: 4.8 },
          { f: 105, db: 3.4 },
          { f: 150, db: 1.8 },
          { f: 250, db: 0.6 },
          { f: 500, db: 0.2 },
          { f: 1000, db: 0.0 },
          { f: 2000, db: -0.3 },
          { f: 3000, db: -0.8 },
          { f: 5000, db: -1.5 },
          { f: 8000, db: -2.1 },
          { f: 12000, db: -2.6 },
          { f: 16000, db: -3.0 },
          { f: 20000, db: -3.3 }
        ]
      },
      olive_all: {
        id: "olive_all",
        label: "Olive et al. — All Listeners (11)",
        points: [
          { f: 20, db: -0.5 },
          { f: 25, db: 5.1 },
          { f: 35, db: 5.7 },
          { f: 50, db: 5.6 },
          { f: 80, db: 3.8 },
          { f: 100, db: 3.2 },
          { f: 125, db: 2.6 },
          { f: 170, db: 0.3 },
          { f: 250, db: 0.0 },
          { f: 500, db: 0.0 },
          { f: 800, db: -0.3 },
          { f: 1000, db: 0.0 },
          { f: 1250, db: 0.1 },
          { f: 1700, db: -0.6 },
          { f: 2000, db: -1.2 },
          { f: 3000, db: -1.4 },
          { f: 5000, db: -1.9 },
          { f: 8000, db: -3.0 },
          { f: 12000, db: -2.1 },
          { f: 16000, db: -3.7 },
          { f: 20000, db: -5.1 }
        ]
      },
      olive_trained: {
        id: "olive_trained",
        label: "Olive et al. — Trained Listeners (7)",
        points: [
          { f: 20, db: 0.3 },
          { f: 25, db: 4.1 },
          { f: 35, db: 4.4 },
          { f: 50, db: 4.4 },
          { f: 80, db: 3.3 },
          { f: 100, db: 2.8 },
          { f: 125, db: 2.4 },
          { f: 170, db: 1.5 },
          { f: 250, db: 1.3 },
          { f: 500, db: 0.8 },
          { f: 800, db: 0.3 },
          { f: 1000, db: 0.0 },
          { f: 1500, db: -0.4 },
          { f: 2000, db: -1.3 },
          { f: 3000, db: -1.7 },
          { f: 5000, db: -2.9 },
          { f: 8000, db: -4.5 },
          { f: 12000, db: -4.0 },
          { f: 16000, db: -5.6 },
          { f: 20000, db: -7.2 }
        ]
      },
      olive_untrained: {
        id: "olive_untrained",
        label: "Olive et al. — Untrained Listeners (4)",
        points: [
          { f: 20, db: -1.1 },
          { f: 25, db: 8.1 },
          { f: 30, db: 9.1 },
          { f: 40, db: 9.4 },
          { f: 50, db: 9.3 },
          { f: 65, db: 8.1 },
          { f: 80, db: 6.1 },
          { f: 100, db: 4.9 },
          { f: 125, db: 3.7 },
          { f: 170, db: -0.3 },
          { f: 250, db: -1.1 },
          { f: 400, db: -1.3 },
          { f: 600, db: -0.9 },
          { f: 800, db: -0.6 },
          { f: 1000, db: 0.0 },
          { f: 1250, db: 0.2 },
          { f: 1700, db: 0.0 },
          { f: 2000, db: -0.1 },
          { f: 3000, db: 0.2 },
          { f: 5000, db: 0.4 },
          { f: 8000, db: 0.0 },
          { f: 12000, db: 1.5 },
          { f: 16000, db: 0.4 },
          { f: 20000, db: -0.6 }
        ]
      },
      toole_fig13a: {
        id: "toole_fig13a",
        label: "Toole Fig. 13(a) — Predicted Room Curve",
        points: [
          { f: 20, db: 2.8 },
          { f: 50, db: 2.7 },
          { f: 100, db: 2.3 },
          { f: 200, db: 1.5 },
          { f: 500, db: 0.8 },
          { f: 1000, db: 0.0 },
          { f: 2000, db: -0.5 },
          { f: 5000, db: -0.8 },
          { f: 10000, db: -1.1 },
          { f: 20000, db: -1.1 }
        ]
      }
    };

    function getActiveSpeakerTargetEvaluator() {
      const id = state?.speakerTargetId || "olive_all";
      const spec = SPEAKER_TARGETS[id] || SPEAKER_TARGETS.olive_all;
      if (spec.evalAt) return spec.evalAt;
      if (!spec._cachedEval) spec._cachedEval = createLogPchipInterpolator(spec.points);
      return spec._cachedEval;
    }

    function getActiveSpeakerTargetLabel() {
      const id = state?.speakerTargetId || "olive_all";
      return (SPEAKER_TARGETS[id] || SPEAKER_TARGETS.olive_all).label;
    }

    const UNITY_PASS_THROUGH_BASELINE = [
      { f: 20, db: 0.0 },
      { f: 100, db: 0.0 },
      { f: 1000, db: 0.0 },
      { f: 10000, db: 0.0 },
      { f: 20000, db: 0.0 }
    ];

    // Standard ISO center frequencies for initializing new 15-band PEQ slots (bands 0..14)
    const DEFAULT_15_BAND_FREQS = [
      25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000
    ];

    const NON_GAIN_FILTER_TYPES = new Set(["lp", "hp", "bp", "no", "notch", "ap"]);

    /**
     * ============================================================================
     * 2. APPLICATION STATE (STRICTLY EMPTY AT STARTUP)
     * ============================================================================
     */
    const GRID_SIZE = 1024;
    const freqGrid = new Float64Array(GRID_SIZE);
    for (let i = 0; i < GRID_SIZE; i++) {
      freqGrid[i] = 20.0 * Math.pow(1000.0, i / (GRID_SIZE - 1));
    }

    const state = {
      sampleRate: 48000,
      // Slot 1: Compensated headphone FR (Empty -> 0.0 dB unity)
      iemPointsL: [...UNITY_PASS_THROUGH_BASELINE],
      iemPointsR: [...UNITY_PASS_THROUGH_BASELINE],
      iemLoaded: false,
      iemLabel: "None loaded",
      speakerTargetId: "olive_all",
      anchorMode: "independent", // "independent" (Match L/R default) | "linked" | "raw"
      offsetTrimDb: 0.0,
      // Slot 2: EffeTune Preset (Empty -> null)
      preset: null,
      presetFileName: "",
      // Slot 3: 4-Channel BRIR WAV (Empty -> false)
      brirLoaded: false,
      brirFileName: "",
      brirNumChannels: 0,
      brirLengthSamples: 0,
      brirFftSize: 0,
      brirRawChannels: null,
      brirGridSpectra: null,
      brirPreparedFromPreset: false,
      brirTelemetry: null,
      brirTimeWindow: "full",
      brirNorm1k: true,
      brirNormLinear: 1.0,
      dwPercent: 100,
      brirSumMode: "power",
      channelOrder: "LL_LR_RL_RR",
      // Experimental virtual-7.1 upmix (js/upmix71.js): post-DSP output stage folding
      // 7 virtual speakers binaurally; mutually exclusive with the BRIR wet
      // path while enabled. Defaults mirror the reference E-APO layout.
      upmix71: {
        enabled: false,
        source: "hrir", // "hrir" (anechoic preview) | "brir" (synthesized room set, js/upmix71-synth.js)
        brirSetMeta: null, // { key, fs, taps, spaceId, listenerName, generatedAt }
        // Upstream ASH/E-APO audio-channel modes (e_apo_config_creation):
        // "2.0" | "upmix71" (2.0->7.1) | "upmix51" (2.0->5.1 enhancement) |
        // "true51" | "true71" | "downmix71". `layout` kept as derived compat.
        mode: "upmix71",
        layout: "7.1", // derived: 2.0->"2.0", *51->"5.1", else "7.1"
        profile: "enhanced", // "enhanced" (center-symmetrize + dezipper) | "exact" (upstream E-APO)
        centerSymmetrize: true, // enhanced-profile center pair symmetrization
        method: "B", // "B" duplication+separation | "A" duplication only
        sideDelaySamples: 0,
        rearDelaySamples: 10,
        autoPreamp: true,
        autoPreampMode: "all", // "all" (10-19k) | "low" (10-120 Hz) | "mid" (800-1200 Hz)
        preampDb: -5.8,
        frontDirectDb: 0, // attenuation of the measured direct arrival on FL/FR/C (dB, <=0)
        centerDirectDb: 0, // extra attenuation of only the real center's measured direct arrival (dB, <=0; Enhanced only)
        decorrelateTail: true, // Enhanced profile: allpass diffusion of late tail (prep-time)
        efficientCore: false, // run the 512-partition WASM variant (+512 spl latency, fewer MACs)
        collapsePaths: true, // stereo modes: collapse 8 speakers to 2 basis convolutions (Enhanced)
        calibDelays: [0, 0, 0, 0, 0, 0, 0, 0], // per-speaker fractional onset-alignment trims (samples)
        // Upstream ASH E-APO defaults (constants.py e_apo_*); azimuths signed
        // (negative = left), converted to ASH grid numbering in js/upmix71.js.
        channels: {
          FL:  { gainDb: 0.0, muted: false, azimuthDeg: -30, elevationDeg: 0 },
          FR:  { gainDb: 0.0, muted: false, azimuthDeg: 30, elevationDeg: 0 },
          C:   { gainDb: 0.0, muted: false, azimuthDeg: 0, elevationDeg: 0 },
          LFE: { gainDb: 0.0, muted: true, azimuthDeg: 0, elevationDeg: 0 },
          SL:  { gainDb: 0.0, muted: false, azimuthDeg: -90, elevationDeg: 0 },
          SR:  { gainDb: 0.0, muted: false, azimuthDeg: 90, elevationDeg: 0 },
          RL:  { gainDb: 0.0, muted: false, azimuthDeg: -135, elevationDeg: 0 },
          RR:  { gainDb: 0.0, muted: false, azimuthDeg: 135, elevationDeg: 0 }
        }
      },
      smoothOctaves: 1 / 12,
      smoothDomain: "power",
      // Slot 4: Equalizer APO Overlay (Empty -> no filters)
      apoOverlay: {
        enabled: true,
        preampDb: 0.0,
        filters: [],
        fileName: ""
      },
      activeWorkbenchTab: "effetune",
      treeCollapsedSections: new Set(),
      treeExpandedPeqs: new Set(),
      // Graph Viewport Scale & Pan
      yMin: -30,
      yMax: 30,
      fMin: 20,
      fMax: 20000,
      liveFftGrid: new Float64Array(GRID_SIZE).fill(-120),
      liveFftActive: false,
      visibleCurves: {
        leftFinal: true,
        rightFinal: true,
        netEqCurve: false,
        preEqChain: false,
        baseIem: true,
        speakerTarget: true,
        targetBounds: true,
        brirPaths: false,
        surroundDf: true,
        liveFft: true
      },
      computed: null,
      hoverIdx: -1
    };

    const eqDragState = {
      active: false,
      isNew: false,
      stageIdx: -1,
      bandIdx: -1,
      startX: 0,
      startY: 0,
      startDb: 0,
      startGain: 0,
      moved: false,
      qChanged: false,
      shelfType: null, // "ls" | "hs", set at drag start; applied while Shift is held
      snapshot: null
    };
    let hoveredEqHandle = null;

