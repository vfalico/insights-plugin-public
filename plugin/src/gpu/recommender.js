// recommender.js — TS-style port of T-201 gpu_selector.py (cheapest_that_works,
// best_value, lowest_latency, growth_ready, spot_optimized) + live bridge
// profileFromObserved() that overrides VRAM need with measured peak.
// Usable both in Node (require) and in browser via window.Recommender.
"use strict";

const BYTES_PER_PARAM = { fp32:4, fp16:2, bf16:2, int8:1, int4:0.5 };

function _vram_need(p) {
  if (typeof p.vram_need_override_gb === "number") return p.vram_need_override_gb;
  const bw = BYTES_PER_PARAM[p.precision || "fp16"] || 2;
  if (p.type && p.type.startsWith("llm_inference") && p.num_layers) {
    const weights = (p.model_params||0) * bw / 1e9;
    const kv_per_tok = (p.num_layers||0)*2*(p.n_kv_heads||0)*(p.head_dim||0)*2;
    const kv = (p.batch_size||1)*(p.sequence_length||2048)*kv_per_tok/1e9;
    return weights + kv + 0.15*weights + 1.0;
  }
  if (p.type === "llm_training_full") return (p.model_params||0)*16/1e9;
  if (p.type === "llm_finetune_qlora") return (p.model_params||0)*0.5/1e9;
  if (p.type === "llm_finetune_lora") return (p.model_params||0)*2/1e9;
  if (p.type === "diffusion") return 18.0;
  if (p.type === "cv_training") return 8.0 + (p.batch_size||1)*0.03;
  if (p.type === "cv_inference") return 4.0;
  return (p.model_params||0) * bw / 1e9 * 1.25;
}

function feasible(vm, p, headroom=0.15) {
  const need = _vram_need(p);
  const available = (p.type==="llm_training_full"||p.type==="llm_inference_throughput"
                    ||p.type==="llm_finetune_lora"||p.type==="llm_finetune_qlora")
                    ? vm.total_vram_gb*(1-headroom)
                    : vm.vram_per_gpu_gb*(1-headroom);
  if (available < need) return [false, `VRAM ${available.toFixed(0)}GB < need ${need.toFixed(0)}GB`];
  if (p.nvlink_required && !/nvlink/.test(vm.interconnect)) return [false,"NVLink required"];
  if (vm.num_gpus>1 && !p.multi_gpu_ok) return [false,"multi-GPU not allowed"];
  if (vm.vcpu / Math.max(vm.num_gpus,1) < (p.vcpu_per_gpu_min||4))
    return [false,`vCPU/GPU too low`];
  return [true,"OK"];
}

function estimate_throughput(p, vm) {
  const gs = vm.gpu_specs || {mem_bw_gbps:1000,fp16_tflops_dense:100};
  if (p.type && p.type.startsWith("llm_inference")) {
    const active = (p.model_params||0) * (BYTES_PER_PARAM[p.precision||"fp16"]||2);
    let toks = (gs.mem_bw_gbps*1e9) / Math.max(active,1);
    toks *= vm.num_gpus>1 ? vm.num_gpus*0.75 : 1.0;
    if (p.type==="llm_inference_throughput") toks *= Math.min(p.batch_size||1,64)*0.4;
    return toks;
  }
  if (p.type==="cv_inference") return gs.fp16_tflops_dense*200*vm.num_gpus;
  return gs.fp16_tflops_dense*vm.num_gpus*0.6;
}

function _price(vm, spot) {
  return (spot && vm.price_hr_spot) ? vm.price_hr_spot : vm.price_hr_ondemand;
}

function _rightsize_penalty(need, total) {
  if (total<=0) return 1.0;
  const u = need/total;
  if (u>=0.30) return 1.0;
  return Math.max(0.2, 0.2 + (u/0.30)*0.8);
}

function score_vm(vm, p, apply_rightsize=false) {
  const [ok,reason] = feasible(vm,p);
  const tput = ok ? estimate_throughput(p,vm) : 0;
  const price = _price(vm, p.spot_ok);
  const need = _vram_need(p);
  const raw_value = price>0 ? tput/price : 0;
  const penalty = apply_rightsize ? _rightsize_penalty(need, vm.total_vram_gb) : 1.0;
  return {
    sku:vm.sku, gpu:vm.gpu, num_gpus:vm.num_gpus,
    total_vram_gb:vm.total_vram_gb, vcpu:vm.vcpu, ram_gb:vm.ram_gb,
    price_hr:price, feasible:ok, reason,
    est_throughput:tput, raw_value,
    value_score:raw_value*penalty, rightsize_penalty:penalty,
    vram_utilization: vm.total_vram_gb? need/vm.total_vram_gb:0,
    interconnect:vm.interconnect
  };
}

function algo_cheapest(vms,p) {
  return vms.map(v=>score_vm(v,p)).filter(s=>s.feasible).sort((a,b)=>a.price_hr-b.price_hr).slice(0,3);
}
function algo_best_value(vms,p) {
  return vms.map(v=>score_vm(v,p,true)).filter(s=>s.feasible).sort((a,b)=>b.value_score-a.value_score).slice(0,3);
}
function algo_lowest_latency(vms,p) {
  const scored = vms.map(v=>score_vm(v,p)).filter(s=>s.feasible);
  const vmBy = Object.fromEntries(vms.map(v=>[v.sku,v]));
  return scored.sort((a,b)=>{
    const ga=vmBy[a.sku].gpu_specs, gb=vmBy[b.sku].gpu_specs;
    return -(ga.mem_bw_gbps+ga.fp16_tflops_dense*2) - (-(gb.mem_bw_gbps+gb.fp16_tflops_dense*2));
  }).slice(0,3);
}
function algo_growth(vms,p) {
  const ok = vms.map(v=>{
    const [f]=feasible(v,p,0.5);
    const s=score_vm(v,p,true); s.feasible_growth=f; return s;
  }).filter(s=>s.feasible_growth);
  ok.sort((a,b)=>{
    const an=/nvlink/.test(a.interconnect)?0:1, bn=/nvlink/.test(b.interconnect)?0:1;
    if (an!==bn) return an-bn;
    return b.value_score-a.value_score;
  });
  return ok.slice(0,3);
}
function algo_spot(vms,p) {
  const p2 = Object.assign({},p,{spot_ok:true});
  return vms.filter(v=>v.price_hr_spot).map(v=>score_vm(v,p2,true))
    .filter(s=>s.feasible).sort((a,b)=>b.value_score-a.value_score).slice(0,3);
}

const ALGORITHMS = {
  cheapest_that_works: algo_cheapest,
  best_value: algo_best_value,
  lowest_latency: algo_lowest_latency,
  growth_ready: algo_growth,
  spot_optimized: algo_spot,
};

function recommend(vms, profile, algorithm="best_value") {
  const top = ALGORITHMS[algorithm](vms, profile);
  const warn=[];
  if (top[0] && top[0].vram_utilization>0.85) warn.push("VRAM >85% — consider larger GPU");
  if (top[0] && top[0].vram_utilization<0.10) warn.push("VRAM <10% — smaller GPU cheaper");
  return { algorithm, workload:profile, vram_need_gb:_vram_need(profile), recommendations:top, warnings:warn };
}

// Live bridge: observed metrics → synthesized WorkloadProfile
function profileFromObserved(o, currentVcpu=24) {
  const vram_peak_gb = (o.vram_max_bytes||0)/1e9;
  const mem_bound = (o.compute_mem_ratio||1) < 0.5;
  const compute_bound = (o.compute_mem_ratio||1) > 2.0;
  return {
    type: mem_bound ? "llm_inference_throughput" : compute_bound ? "cv_training" : "custom",
    vram_need_override_gb: vram_peak_gb*1.20,
    precision:"fp16",
    multi_gpu_ok:true,
    nvlink_required: (o.num_gpus_needed||1)>=2 && mem_bound,
    vcpu_per_gpu_min: Math.max(4, Math.min(96, Math.ceil((o.cpu_util_max_pct||0)/20))),
    spot_ok:false,
    batch_size:1, sequence_length:2048, num_layers:0, n_kv_heads:0, head_dim:0,
    model_params:0,
  };
}

function recommendAll(skuDb, observed) {
  const prof = profileFromObserved(observed);
  const vms = skuDb.skus;
  return {
    observed, profile: prof,
    cheapest: recommend(vms, prof, "cheapest_that_works").recommendations[0] || null,
    value:    recommend(vms, prof, "best_value").recommendations[0] || null,
    perf:     recommend(vms, prof, "lowest_latency").recommendations[0] || null,
    growth:   recommend(vms, prof, "growth_ready").recommendations[0] || null,
    spot:     recommend(vms, prof, "spot_optimized").recommendations[0] || null,
    vram_need_gb: _vram_need(prof),
  };
}

if (typeof module!=="undefined") module.exports = { recommend, recommendAll, profileFromObserved, feasible, score_vm, _vram_need };
if (typeof window!=="undefined") window.Recommender = { recommend, recommendAll, profileFromObserved };
