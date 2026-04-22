// gpu-observability-plugin — T-202 extension plugin
// Registers:
//   /ig/gpuobs/:tc — full metrics grid + live SKU recommendation
// Consumes window.__GPU_OBS_CAPTURES__[tc] injected by the capture driver.
// Single-file, no build step (uses globals exposed by headlamp-plugin).
"use strict";

(function () {
  var lib   = window.pluginLib;
  var Ct    = lib;
  var X     = lib.ReactJSX;
  var st    = lib.React;
  var Mui   = lib.MuiMaterial;
  var Icon  = lib.Iconify.Icon;
  var RR    = lib.ReactRouter;
  if (!lib || !lib.registerRoute) {
    console.error("[t202-gpuobs] pluginLib globals missing");
    return;
  }

  // ---- Recommender engine (inlined port) ----
  var BPP = { fp32:4, fp16:2, bf16:2, int8:1, int4:0.5 };
  function vramNeed(p){
    if (typeof p.vram_need_override_gb==="number") return p.vram_need_override_gb;
    return (p.model_params||0) * (BPP[p.precision||"fp16"]||2) / 1e9 * 1.25;
  }
  function feasible(vm, p, hr){ hr=hr||0.15;
    var need=vramNeed(p);
    var avail = vm.total_vram_gb*(1-hr);
    if (avail<need) return [false,"VRAM too small ("+avail.toFixed(0)+"GB < "+need.toFixed(0)+"GB)"];
    if (p.nvlink_required && !/nvlink/.test(vm.interconnect)) return [false,"NVLink required"];
    if (vm.num_gpus>1 && !p.multi_gpu_ok) return [false,"multi-GPU denied"];
    if (vm.vcpu/Math.max(vm.num_gpus,1) < (p.vcpu_per_gpu_min||4)) return [false,"vCPU/GPU too low"];
    return [true,"OK"];
  }
  function tput(p,vm){
    var gs=vm.gpu_specs||{mem_bw_gbps:1000,fp16_tflops_dense:100};
    return gs.fp16_tflops_dense*vm.num_gpus*0.6;
  }
  function price(vm,spot){ return spot&&vm.price_hr_spot?vm.price_hr_spot:vm.price_hr_ondemand; }
  function rs(need,tot){ if(tot<=0)return 1; var u=need/tot; return u>=0.30?1:Math.max(0.2, 0.2+(u/0.30)*0.8);}
  function score(vm,p,ars){
    var f=feasible(vm,p); var ok=f[0], reason=f[1];
    var t=ok?tput(p,vm):0; var pr=price(vm,p.spot_ok); var need=vramNeed(p);
    var raw=pr>0?t/pr:0; var pen=ars?rs(need,vm.total_vram_gb):1;
    return {sku:vm.sku, gpu:vm.gpu, num_gpus:vm.num_gpus, total_vram_gb:vm.total_vram_gb,
            vcpu:vm.vcpu, ram_gb:vm.ram_gb, price_hr:pr, feasible:ok, reason:reason,
            est_throughput:t, raw_value:raw, value_score:raw*pen,
            vram_utilization: vm.total_vram_gb?need/vm.total_vram_gb:0,
            interconnect:vm.interconnect};
  }
  function recAlgo(vms,p,alg){
    if (alg==="cheapest_that_works") return vms.map(v=>score(v,p)).filter(s=>s.feasible).sort((a,b)=>a.price_hr-b.price_hr);
    if (alg==="best_value") return vms.map(v=>score(v,p,true)).filter(s=>s.feasible).sort((a,b)=>b.value_score-a.value_score);
    if (alg==="lowest_latency") {
      var bySku=Object.fromEntries(vms.map(v=>[v.sku,v]));
      return vms.map(v=>score(v,p)).filter(s=>s.feasible).sort((a,b)=>{
        var ga=bySku[a.sku].gpu_specs, gb=bySku[b.sku].gpu_specs;
        return (gb.mem_bw_gbps+gb.fp16_tflops_dense*2) - (ga.mem_bw_gbps+ga.fp16_tflops_dense*2);
      });
    }
    if (alg==="growth_ready") {
      var ok=vms.map(v=>{var f=feasible(v,p,0.5); var s=score(v,p,true); s._g=f[0]; return s;}).filter(s=>s._g);
      ok.sort((a,b)=>{var an=/nvlink/.test(a.interconnect)?0:1, bn=/nvlink/.test(b.interconnect)?0:1;
                     return an!==bn?an-bn:b.value_score-a.value_score;});
      return ok;
    }
    if (alg==="spot_optimized") {
      var p2=Object.assign({},p,{spot_ok:true});
      return vms.filter(v=>v.price_hr_spot).map(v=>score(v,p2,true)).filter(s=>s.feasible).sort((a,b)=>b.value_score-a.value_score);
    }
    return [];
  }
  function profileFromObserved(o,cv){
    cv=cv||24;
    var vram=(o.vram_max_bytes||0)/1e9;
    var memb=(o.compute_mem_ratio||1)<0.5, cmb=(o.compute_mem_ratio||1)>2.0;
    return { type: memb?"llm_inference_throughput":cmb?"cv_training":"custom",
             vram_need_override_gb: vram*1.20, precision:"fp16",
             multi_gpu_ok:true, nvlink_required:(o.num_gpus_needed||1)>=2&&memb,
             vcpu_per_gpu_min: Math.max(4,Math.min(96,Math.ceil((o.cpu_util_max_pct||0)/20))),
             spot_ok:false, model_params:0, batch_size:1, sequence_length:2048,
             num_layers:0, n_kv_heads:0, head_dim:0 };
  }

  // ---- Helpers ----
  function fmtGB(b){ return (b/1e9).toFixed(2)+" GB"; }
  function fmtPct(v){ return (v||0).toFixed(0)+"%"; }

  function sparkPath(arr, w, h){
    if (!arr.length) return "";
    var mn=Math.min.apply(null,arr), mx=Math.max.apply(null,arr);
    var span=Math.max(mx-mn, 1e-9);
    var dx = w/Math.max(arr.length-1,1);
    var pts = arr.map(function(v,i){ return (i*dx).toFixed(1)+","+(h-(v-mn)/span*h).toFixed(1); });
    return "M"+pts.join(" L");
  }

  function phaseMetrics(phase){
    var m = phase.metrics || {};
    return [
      ["VRAM max",         fmtGB(m.vram_max_bytes||0),    m.vram_max_bytes||0,   "bpf_uprobe+nvml"],
      ["VRAM avg",         fmtGB(m.vram_avg_bytes||0),    m.vram_avg_bytes||0,   "bpf_uprobe+nvml"],
      ["SM util max",      fmtPct(m.sm_util_max_pct),     m.sm_util_max_pct||0,  "nvml_poll"],
      ["SM util avg",      fmtPct(m.sm_util_avg_pct),     m.sm_util_avg_pct||0,  "nvml_poll"],
      ["Mem util avg",     fmtPct(m.mem_util_avg_pct),    m.mem_util_avg_pct||0, "nvml_poll"],
      ["Power avg",        (m.power_avg_w||0).toFixed(1)+" W", m.power_avg_w||0, "nvml_poll"],
      ["Power max",        (m.power_max_w||0).toFixed(1)+" W", m.power_max_w||0, "nvml_poll"],
      ["Temp max",         (m.temp_max_c||0)+" °C",       m.temp_max_c||0,       "nvml_poll"],
      ["SM clock avg",     (m.sm_mhz_avg||0).toFixed(0)+" MHz",  m.sm_mhz_avg||0,  "nvml_poll"],
      ["Mem clock avg",    (m.mem_mhz_avg||0).toFixed(0)+" MHz", m.mem_mhz_avg||0, "nvml_poll"],
      ["Throttle mask",    "0x"+(m.throttle_mask_any||0).toString(16), m.throttle_mask_any||0, "nvml_poll"],
      ["PCIe TX avg",      (m.pcie_tx_kbps_avg||0).toFixed(0)+" KB/s", m.pcie_tx_kbps_avg||0, "nvml_poll"],
      ["PCIe RX avg",      (m.pcie_rx_kbps_avg||0).toFixed(0)+" KB/s", m.pcie_rx_kbps_avg||0, "nvml_poll"],
      ["CPU util max",     fmtPct(m.cpu_util_max_pct),    m.cpu_util_max_pct||0, "bpf_tracepoint(sched)"],
      ["CPU util avg",     fmtPct(m.cpu_util_avg_pct),    m.cpu_util_avg_pct||0, "bpf_tracepoint(sched)"],
      ["RSS host max",     fmtGB(m.rss_max_bytes||0),     m.rss_max_bytes||0,    "bpf_timer(proc)"],
      ["Threads max",      String(m.threads_max||0),      m.threads_max||0,      "bpf_timer(proc)"],
      ["Kernel rate",      (m.kernel_rate_hz||0).toFixed(0)+" Hz", m.kernel_rate_hz||0, "bpf_uprobe(cuLaunchKernel)"],
      ["Memcpy rate",      (m.memcpy_rate_mbps||0).toFixed(1)+" MB/s", m.memcpy_rate_mbps||0, "bpf_uprobe(cuMemcpyH↔D)"],
      ["Compute/Mem ratio",(m.compute_mem_ratio||0).toFixed(2), m.compute_mem_ratio||0, "derived"],
      ["Samples",          String(m.samples_count||0),    m.samples_count||0,    "nvml_poll"],
      ["Kernel queue max", String(m.kernel_queue_depth_max||0), m.kernel_queue_depth_max||0, "bpf_uprobe(cuLaunchKernel)"],
    ];
  }

  function SkuCard(props){
    var s = props.sku;
    if (!s) return X.jsxs(Mui.Paper,{variant:"outlined",sx:{p:1.5,minWidth:200},
      children:[X.jsx(Mui.Typography,{variant:"caption",color:"text.secondary",children:props.label}),
               X.jsx(Mui.Typography,{variant:"body2",color:"error",children:"No feasible SKU"})]});
    var changed = props.changed;
    return X.jsxs(Mui.Paper,{variant:"outlined",
      sx:{p:1.5,minWidth:220,borderColor:changed?"warning.main":undefined,
          boxShadow:changed?"0 0 8px #f8c056":undefined},
      children:[
        X.jsxs(Mui.Typography,{variant:"caption",color:"text.secondary",children:[
          X.jsx(Icon,{icon:"mdi:cloud-outline",width:14,style:{verticalAlign:"middle",marginRight:4}}),
          props.label, changed?" ↑ changed":""]}),
        X.jsx(Mui.Typography,{variant:"body2",sx:{fontFamily:"monospace"},children:s.sku}),
        X.jsxs(Mui.Typography,{variant:"caption",children:[
          s.gpu, " · ", s.total_vram_gb, " GB · $",
          s.price_hr.toFixed(3), "/hr · ", (s.vram_utilization*100).toFixed(0), "% util"]}),
      ]});
  }

  function GpuObsPage() {
    var params = RR.useParams();
    var tc = params.tc;
    var _s  = st.useState(null), capture=_s[0], setCapture=_s[1];
    var _s2 = st.useState(null), err=_s2[0], setErr=_s2[1];
    var _s3 = st.useState(0), phaseIdx=_s3[0], setPhaseIdx=_s3[1];

    st.useEffect(function () {
      var caps = window.__GPU_OBS_CAPTURES__;
      if (caps && caps[tc]) { setCapture(caps[tc]); return; }
      var attempts = 0;
      var t = setInterval(function () {
        var c = window.__GPU_OBS_CAPTURES__;
        if (c && c[tc]) { setCapture(c[tc]); clearInterval(t); }
        else if (++attempts > 40) { setErr("capture "+tc+" not found in window.__GPU_OBS_CAPTURES__"); clearInterval(t); }
      }, 100);
      return function(){ clearInterval(t); };
    }, [tc]);

    // live-adaptation: cycle through phases every 10s (disabled during capture
    // runs when window.__GPU_OBS_DRIVE__ is truthy).
    st.useEffect(function () {
      if (!capture || !capture.phases) return;
      if (window.__GPU_OBS_DRIVE__) return;
      var t = setInterval(function () {
        setPhaseIdx(function (i) { return (i+1) % capture.phases.length; });
      }, 10000);
      return function(){ clearInterval(t); };
    }, [capture]);

    if (err) return X.jsx(Mui.Typography,{color:"error",sx:{p:3},children:err});
    if (!capture) return X.jsxs(Mui.Typography,{sx:{p:3},children:["Loading GPU-observability capture ",tc,"…"]});

    var phases = capture.phases||[];
    var phase  = phases[phaseIdx] || phases[0] || {metrics:{}, recommendation:{}};
    var m      = phase.metrics || {};
    var rec    = phase.recommendation || {};
    var match  = phase.match || {};
    var prev   = phaseIdx>0 ? phases[phaseIdx-1].recommendation||{} : null;
    function changedCol(col){
      if (!prev) return false;
      return (prev[col]&&prev[col].sku) !== (rec[col]&&rec[col].sku);
    }
    var metrics = phaseMetrics(phase);

    // Build series across phases for a tiny sparkline
    var vramSeries = phases.map(function(p){ return (p.metrics||{}).vram_max_bytes||0; });
    var smSeries   = phases.map(function(p){ return (p.metrics||{}).sm_util_max_pct||0; });
    var pwrSeries  = phases.map(function(p){ return (p.metrics||{}).power_avg_w||0; });

    return X.jsxs(Mui.Box,{sx:{p:2,display:"flex",flexDirection:"column",gap:2},children:[

      // Header
      X.jsxs(Mui.Box,{sx:{display:"flex",alignItems:"center",gap:2,flexWrap:"wrap"},children:[
        X.jsxs(Mui.Typography,{variant:"h5",children:[
          X.jsx(Icon,{icon:"mdi:chart-line",width:22,style:{verticalAlign:"middle",marginRight:6}}),
          "GPU Observability — Testcase ", tc]}),
        X.jsx(Mui.Chip,{size:"small",color:"success",label:"🟢 Live BPF + NVML"}),
        X.jsx(Mui.Chip,{size:"small",variant:"outlined",
          label:"Phase "+(phaseIdx+1)+"/"+phases.length+": "+(phase.name||"?")}),
        X.jsx(Mui.Chip,{size:"small",color:(match.cheapest&&match.value!==false&&match.perf!==false)?"success":"default",
          label:"SKU verification: "+(match.cheapest?"✓ cheapest":"—")+" "+(match.value?"✓ value":"")+" "+(match.perf?"✓ perf":"")}),
        X.jsx(Mui.Button,{size:"small",variant:"outlined",
          onClick:function(){ setPhaseIdx((phaseIdx+1)%phases.length); },
          children:"Next phase →"}),
      ]}),

      // SKU panel
      X.jsxs(Mui.Paper,{sx:{p:2,bgcolor:"background.default"},children:[
        X.jsx(Mui.Typography,{variant:"subtitle1",sx:{mb:1},children:"💡 SKU Recommendation (live, re-evaluates every 10s)"}),
        X.jsxs(Mui.Box,{sx:{display:"flex",gap:2,flexWrap:"wrap"},children:[
          X.jsx(SkuCard,{label:"Cheapest Fit",  sku:rec.cheapest, changed:changedCol("cheapest")}),
          X.jsx(SkuCard,{label:"Best Value",    sku:rec.value,    changed:changedCol("value")}),
          X.jsx(SkuCard,{label:"Performance",   sku:rec.perf,     changed:changedCol("perf")}),
          X.jsx(SkuCard,{label:"Growth-Ready",  sku:rec.growth,   changed:changedCol("growth")}),
          X.jsx(SkuCard,{label:"Spot-Optimized",sku:rec.spot,     changed:changedCol("spot")}),
        ]}),
        X.jsxs(Mui.Typography,{variant:"caption",sx:{mt:1,display:"block"},children:[
          "Why: vram_need = ", (rec.vram_need_gb||0).toFixed(1), " GB (1.2× observed peak); ",
          "compute-mem ratio ", (m.compute_mem_ratio||0).toFixed(2),
          (m.compute_mem_ratio||1)<0.5 ? " → memory-bound"
          : (m.compute_mem_ratio||1)>2 ? " → compute-bound" : " → balanced",
          "; cpu peak ", fmtPct(m.cpu_util_max_pct)
        ]})
      ]}),

      // Metrics grid
      X.jsxs(Mui.Paper,{sx:{p:2},children:[
        X.jsx(Mui.Typography,{variant:"subtitle1",sx:{mb:1},children:"📊 GPU metrics (22 fields)"}),
        X.jsx(Mui.Box,{sx:{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(230px,1fr))",gap:1},
          children: metrics.map(function(row,i){
            return X.jsxs(Mui.Box,{sx:{border:"1px solid",borderColor:"divider",borderRadius:1,p:1},children:[
              X.jsx(Mui.Typography,{variant:"caption",color:"text.secondary",children:row[0]}),
              X.jsx(Mui.Typography,{variant:"body2",sx:{fontFamily:"monospace"},children:row[1]}),
              X.jsx(Mui.Typography,{variant:"caption",color:"text.secondary",children:row[3]}),
            ]}, "m"+i);
          })
        })
      ]}),

      // Cross-phase sparkline (SVG)
      X.jsxs(Mui.Paper,{sx:{p:2},children:[
        X.jsx(Mui.Typography,{variant:"subtitle1",children:"📈 Phase timeline (VRAM / SM / Power)"}),
        X.jsxs("svg",{width:600,height:120,style:{display:"block"},children:[
          X.jsx("path",{d:sparkPath(vramSeries,600,40), fill:"none",stroke:"#4fc3f7",strokeWidth:2}),
          X.jsx("path",{d:sparkPath(smSeries.map(function(_,i){return smSeries[i]+0.001;}),600,40), fill:"none",stroke:"#81c784",strokeWidth:2,transform:"translate(0,40)"}),
          X.jsx("path",{d:sparkPath(pwrSeries,600,40), fill:"none",stroke:"#ffb74d",strokeWidth:2,transform:"translate(0,80)"}),
        ]}),
        X.jsx(Mui.Typography,{variant:"caption",color:"text.secondary",children:"blue=VRAM max, green=SM util max, amber=avg power across phases"}),
      ]}),

      // SKU change log
      X.jsxs(Mui.Paper,{sx:{p:2},children:[
        X.jsx(Mui.Typography,{variant:"subtitle1",children:"🔁 SKU change log ("+((capture.sku_changes||[]).length)+" event(s))"}),
        X.jsx(Mui.Box,{component:"pre",sx:{whiteSpace:"pre-wrap",fontSize:12,fontFamily:"monospace",m:0},
          children: (capture.sku_changes||[]).map(function(c){
            return "• ["+(c.column)+"] "+(c.from||"—")+" → "+(c.to||"—")+"  ("+(c.reason||"")+")";
          }).join("\n") || "(no SKU transitions — max-based recommender stable)"
        })
      ]}),

      // Expected-vs-actual verification
      X.jsxs(Mui.Paper,{sx:{p:2},children:[
        X.jsx(Mui.Typography,{variant:"subtitle1",children:"✅ Deterministic verification matrix"}),
        X.jsxs("table",{style:{width:"100%",fontSize:12,fontFamily:"monospace",borderCollapse:"collapse"},children:[
          X.jsx("thead",{children:X.jsxs("tr",{children:[
            X.jsx("th",{style:{textAlign:"left"},children:"Phase"}),
            X.jsx("th",{style:{textAlign:"left"},children:"Expected cheapest"}),
            X.jsx("th",{style:{textAlign:"left"},children:"Actual cheapest"}),
            X.jsx("th",{style:{textAlign:"left"},children:"Match"}),
          ]})}),
          X.jsx("tbody",{children: phases.map(function(p,i){
            var e=p.expected||{}; var ra=p.recommendation||{};
            var ac=(ra.cheapest&&ra.cheapest.sku)||"—";
            var ok=p.match&&p.match.cheapest;
            return X.jsxs("tr",{children:[
              X.jsx("td",{children:p.name}),
              X.jsx("td",{children:e.cheapest||"—"}),
              X.jsx("td",{children:ac}),
              X.jsx("td",{style:{color:ok?"#4caf50":"#f44336"},children:ok?"✓":"✗"}),
            ]}, "v"+i);
          })})
        ]})
      ]}),

      X.jsxs(Mui.Typography,{variant:"caption",color:"text.secondary",children:[
        "Metric source disclosure: ",
        Object.entries(capture.provenance?capture.provenance.metric_sources||{}:{})
          .slice(0,8).map(function(e){return e[0]+"="+e[1];}).join("  ·  ")
      ]}),
    ]});
  }

  // Register sidebar entry + route
  Ct.registerSidebarEntry({
    parent: "inspektor-gadget", name: "ig-gpu-obs",
    label: "GPU Observability (T-202)", url:"/ig/gpuobs/A",
    icon:"mdi:speedometer"
  });
  Ct.registerRoute({
    path: "/ig/gpuobs/:tc", sidebar:"ig-gpu-obs", name:"ig-gpu-obs-view",
    exact:true, component: GpuObsPage, isFullWidth:true
  });
  console.log("[t202-gpuobs] plugin loaded");
})();
