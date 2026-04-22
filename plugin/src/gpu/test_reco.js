const rec = require("./recommender.js");
const db = require("./sku_db.json");

const cases = [
  {name:"A1-small",  vram:0.004,  cmr:1.0},
  {name:"A2-medium", vram:0.8,    cmr:1.0},
  {name:"A3-large", vram:20,     cmr:1.0},
  {name:"B1-spike",  vram:20,     cmr:1.0},
  {name:"B2-drop-max",vram:20,    cmr:1.0},
  {name:"C1-compute", vram:0.05,  cmr:5.0},
  {name:"C2-mem",     vram:40,    cmr:0.2},
  {name:"D1-low-rate", vram:2,    cmr:1.0, cpu:10},
  {name:"D2-burst",    vram:2,    cmr:1.0, cpu:30},
  {name:"E1-pcie-low", vram:2,    cmr:1.0, xfer:1000},
  {name:"E2-pcie-sat", vram:2,    cmr:1.0, xfer:10000},
  {name:"F1-cpu10",    vram:2,    cmr:1.0, cpu:10},
  {name:"F2-cpu95",    vram:2,    cmr:1.0, cpu:95},
  {name:"G1-idle",     vram:2,    cmr:1.0},
  {name:"G2-throttle", vram:2,    cmr:1.0},
  {name:"H1-fp32",     vram:2,    cmr:1.0},
  {name:"H2-fp16",     vram:2,    cmr:1.0},
  {name:"I1-1proc",    vram:8,    cmr:1.0, cpu:30},
  {name:"I2-4proc",    vram:16,   cmr:1.0, cpu:85},
  {name:"J1-24",       vram:24,   cmr:0.3},
  {name:"J2-48",       vram:48,   cmr:0.3},
  {name:"J3-80",       vram:80,   cmr:0.3},
];
for (const c of cases) {
  const obs = {
    vram_max_bytes: c.vram*1e9,
    sm_util_max_pct: 50,
    cpu_util_max_pct: c.cpu||50,
    kernel_rate_avg_hz: 500,
    mem_bw_implied_gbps: 10,
    compute_mem_ratio: c.cmr,
    num_gpus_needed: 1,
    cpu_gpu_xfer_mbps: c.xfer||0,
  };
  const r = rec.recommendAll(db, obs);
  console.log(c.name.padEnd(18),
    "need",r.vram_need_gb.toFixed(1).padStart(5),
    "cheapest",(r.cheapest?.sku||"NONE").padEnd(32),
    "value",(r.value?.sku||"NONE").padEnd(32),
    "perf",(r.perf?.sku||"NONE"));
}
