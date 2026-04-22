// run_reco.js — read {skuDb,phases:[{name,metrics,expected}]} on stdin,
// emit {phases:[{name,rec,match}]}.
const fs=require("fs"), path=require("path");
const rec=require("./recommender.js");
let buf=""; process.stdin.on("data",c=>buf+=c); process.stdin.on("end",()=>{
  const input=JSON.parse(buf);
  const db=input.skuDb;
  const out={phases:[]};
  for (const p of input.phases) {
    const m=p.metrics||{};
    const observed={
      vram_max_bytes: m.vram_max_bytes||0,
      sm_util_max_pct: m.sm_util_max_pct||0,
      cpu_util_max_pct: m.cpu_util_max_pct||0,
      kernel_rate_avg_hz: m.kernel_rate_hz||0,
      mem_bw_implied_gbps: (m.pcie_tx_kbps_avg||0)/1e6*8,
      cpu_gpu_xfer_mbps: m.memcpy_rate_mbps||0,
      compute_mem_ratio: m.compute_mem_ratio||1.0,
      num_gpus_needed: 1,
    };
    const r=rec.recommendAll(db, observed);
    const match={};
    if (p.expected) {
      for (const col of ["cheapest","value","perf"]) {
        if (p.expected[col]) {
          match[col] = (r[col]?.sku === p.expected[col]);
        }
      }
    }
    out.phases.push({name:p.name, rec:{
      cheapest:r.cheapest, value:r.value, perf:r.perf, growth:r.growth, spot:r.spot,
      vram_need_gb: r.vram_need_gb, profile:r.profile, observed,
    }, match});
  }
  process.stdout.write(JSON.stringify(out));
});
