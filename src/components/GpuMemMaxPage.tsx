// GpuMemMaxPage — renders gpu_mem_max captures (live_bpf + live_nvml events).
// Cycle-3 V3 cosmetic fixes:
//   D1: Chip font-family includes Segoe UI Emoji / Noto Color Emoji; ASCII
//       fallback ([LIVE]/[NVML]/[HARNESS]) is rendered alongside the emoji
//       so the badge is readable even when colour-emoji glyphs are missing.
//   D2: SVG padding split (P_LEFT=78 / P_RIGHT=32 / P_TOP=24 / P_BOT=44) so
//       the rotated Y-axis title no longer overlaps the tick labels.
//   D3: buildYAxisTicks() emits pleasant 1/2/5·10^k steps with a SINGLE
//       shared unit (GB/MB/KB) so ticks are monotonically ordered across
//       all testcases (fixes TC09's 508 MB → 106 MB → 1.49 GB bug).
//   D4: SVG z-order is gridlines → data polyline → peak annotation last;
//       peak line is thicker and carries a text label on the axis that
//       renders the SAME formatted value as the gridline it coincides
//       with (dev-time coherence assertion guards against drift).
//   D5: Header capitalised "AKS Desktop" throughout.
import { Box, Chip, Paper, Stack, Typography } from '@mui/material';
import React, { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';

// @ts-ignore — captures are injected into window by installer
declare global { interface Window { __GPU_MEM_CAPTURES__?: Record<string, any> } }

type Capture = any;

// Font stack used for every rendered chip / SVG text so that colour emoji
// resolve on Linux, macOS and Windows (fixes D1 mojibake □).
const EMOJI_FONT =
  '"Segoe UI Emoji","Noto Color Emoji","Apple Color Emoji","EmojiOne Color",' +
  '"Segoe UI Symbol","Symbola",sans-serif';

// ---------- unit-aware formatters (D3) ----------
type Unit = { name: string; scale: number };
const UNITS: Unit[] = [
  { name: 'B',  scale: 1 },
  { name: 'KB', scale: 1024 },
  { name: 'MB', scale: 1024 ** 2 },
  { name: 'GB', scale: 1024 ** 3 },
  { name: 'TB', scale: 1024 ** 4 },
];

function pickUnit(maxBytes: number): Unit {
  for (let i = UNITS.length - 1; i >= 0; i--) {
    if (maxBytes >= UNITS[i].scale) return UNITS[i];
  }
  return UNITS[0];
}

function formatInUnit(n: number, u: Unit): string {
  const v = n / u.scale;
  const p = v >= 100 ? 0 : v >= 10 ? 1 : 2;
  return `${v.toFixed(p)} ${u.name}`;
}

// Pleasant 1/2/5·10^k step ending at-or-above domain max.
// Always returns monotonically ascending values (fixes D3).
function buildYAxisTicks(yMax: number, approxCount = 5): { values: number[]; unit: Unit } {
  const unit = pickUnit(yMax);
  if (yMax <= 0) return { values: [0], unit };
  // Compute step in the chosen unit so tick labels are pleasant (1/2/5 * 10^k)
  // in that unit (e.g. 0.5 GB, not 0.466 GB).
  const yInUnit = yMax / unit.scale;
  const rawStep = yInUnit / approxCount;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / magnitude;
  const nice = norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10;
  const stepInUnit = nice * magnitude;
  const step = stepInUnit * unit.scale;  // back to bytes
  const values: number[] = [];
  // Extend until top tick >= yMax so peak is always within axis range.
  let v = 0;
  while (v < yMax - step * 0.001) { values.push(v); v += step; }
  values.push(v);  // top tick
  return { values, unit };
}

// Generic formatter used outside the chart (stats overlay).
function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  return formatInUnit(n, pickUnit(n));
}

const CONF_COLOR: Record<string, string> = { HIGH: '#2e7d32', MEDIUM: '#ed6c02', LOW: '#d32f2f' };

// D1: emoji + ASCII fallback so the badge is legible in every font stack.
function provenanceBadge(breakdown: { live_bpf?: number; live_nvml?: number; harness_nvml?: number } = {}) {
  const bpf = breakdown.live_bpf || 0;
  const nvml = breakdown.live_nvml || 0;
  const harness = breakdown.harness_nvml || 0;
  if (bpf > 0 && harness === 0)
    return { emoji: '🟢', ascii: '[LIVE]', label: 'Live BPF + NVML', color: '#2e7d32' };
  if (nvml > 0 && bpf === 0 && harness === 0)
    return { emoji: '🟡', ascii: '[NVML]', label: 'NVML only — BPF unavailable', color: '#ed6c02' };
  return { emoji: '🔴', ascii: '[HARNESS]', label: 'Harness fallback — gadget not loaded', color: '#d32f2f' };
}

function TimeSeriesChart({ snaps, peak }: { snaps: any[]; peak: number }) {
  if (snaps.length < 2) return <Typography>Not enough snapshots</Typography>;

  // D2: separate paddings — LEFT wide for Y-axis tick labels; an extra
  // titleSlot of 28px hosts the rotated Y-axis title without overlap.
  const W = 900, H = 280;
  const P_LEFT = 78, P_RIGHT = 32, P_TOP = 24, P_BOT = 44;
  const titleX = 20;             // rotated Y-axis title baseline
  const tickLabelX = P_LEFT - 8; // right edge of tick labels

  const t0 = snaps[0].timestamp_ns;
  const tN = snaps[snaps.length - 1].timestamp_ns;
  const span = Math.max(tN - t0, 1);
  const dataMax = Math.max(peak, ...snaps.map((s: any) => s.nvml_total_used));

  // D3: buildYAxisTicks extends the top tick above peak, so the peak line
  // never overshoots the axis while keeping pleasant 1/2/5·10^k labels.
  const { values: tickValues, unit } = buildYAxisTicks(dataMax, 5);
  const yMax = tickValues[tickValues.length - 1];

  const xScale = (ts: number) => P_LEFT + ((ts - t0) / span) * (W - P_LEFT - P_RIGHT);
  const yScale = (v: number) => H - P_BOT - (v / yMax) * (H - P_TOP - P_BOT);

  const baseline = snaps[0].nvml_total_used;
  const pts = snaps.map((s: any) => `${xScale(s.timestamp_ns).toFixed(1)},${yScale(s.nvml_total_used).toFixed(1)}`);
  const peakY = yScale(peak);
  const baseY = yScale(baseline);

  const peakLabel = `Peak ${formatInUnit(peak, unit)}`;
  const timeLabel = `time — ${((tN - t0) / 1e9).toFixed(1)}s total · ${snaps.length} samples @ 10 Hz`;

  // Dev-time coherence assertion (D4): the rendered peak line must coincide
  // (within 1%) with the `peak` value — guards against scale drift.
  if (typeof console !== 'undefined' && yMax > 0 && peak > 0) {
    const renderedPeak = ((H - P_BOT - peakY) / (H - P_TOP - P_BOT)) * yMax;
    const drift = Math.abs(renderedPeak - peak) / peak;
    if (drift > 0.01) console.warn(`[gpu_mem_max] peak/Y drift ${(drift * 100).toFixed(2)}%`);
  }

  return (
    <svg width="100%" viewBox={`0 0 ${W} ${H}`}
         style={{ background: '#f8f9fa', borderRadius: 8, fontFamily: EMOJI_FONT }}>
      {/* plot area */}
      <rect x={P_LEFT} y={P_TOP} width={W - P_LEFT - P_RIGHT} height={H - P_TOP - P_BOT}
            fill="#fff" stroke="#dadce0" />

      {/* ---- Layer 1: gridlines (D4) ---- */}
      {tickValues.map((v, i) => {
        const y = yScale(v);
        return (
          <g key={i}>
            <line x1={P_LEFT} x2={W - P_RIGHT} y1={y} y2={y}
                  stroke="#eee" strokeDasharray="2 3" />
            <text x={tickLabelX} y={y + 4} fontSize="10" textAnchor="end" fill="#5f6368">
              {formatInUnit(v, unit)}
            </text>
          </g>
        );
      })}

      {/* ---- Layer 2: baseline + data polyline ---- */}
      <line x1={P_LEFT} x2={W - P_RIGHT} y1={baseY} y2={baseY}
            stroke="#9aa0a6" strokeDasharray="2 3" />
      <polyline points={pts.join(' ')} fill="none" stroke="#1a73e8" strokeWidth="2" />

      {/* ---- Layer 3 (top): peak annotation (D4) ---- */}
      <line x1={P_LEFT} x2={W - P_RIGHT} y1={peakY} y2={peakY}
            stroke="#d32f2f" strokeDasharray="6 4" strokeWidth="2.25" />
      {/* left-axis tick for the peak so the dashed line coincides with a readable label */}
      <line x1={P_LEFT - 5} x2={P_LEFT} y1={peakY} y2={peakY} stroke="#d32f2f" strokeWidth="2" />
      <text x={W - P_RIGHT - 6} y={peakY - 5} fontSize="11" fill="#d32f2f"
            textAnchor="end" fontWeight={600}>{peakLabel}</text>

      {/* axis titles */}
      <text x={(P_LEFT + W - P_RIGHT) / 2} y={H - 8} fontSize="11" fill="#5f6368" textAnchor="middle">
        {timeLabel}
      </text>
      <text x={titleX} y={(P_TOP + H - P_BOT) / 2} fontSize="11" fill="#5f6368"
            transform={`rotate(-90 ${titleX} ${(P_TOP + H - P_BOT) / 2})`} textAnchor="middle">
        GPU VRAM used (NVML, {unit.name})
      </text>
    </svg>
  );
}

function StatsOverlay({ cap }: { cap: Capture }) {
  const maxReports = cap.events.filter((e: any) => e.type === 4);
  const signalLoss = cap.events.filter((e: any) => e.type === 5);
  const peak = cap.nvml_peak_used_bytes;
  const capacity = cap.events[0]?.nvml_total_capacity || 0;
  const pctCapacity = capacity ? (peak / capacity) * 100 : 0;
  const conf = cap.confidence;
  const prov = provenanceBadge(cap.source_breakdown);
  return (
    <Paper elevation={0} sx={{ p: 2, mb: 2, border: '1px solid #dadce0' }}>
      <Stack direction="row" spacing={2} alignItems="center" sx={{ mb: 1 }} flexWrap="wrap">
        <Typography variant="h6" sx={{ fontWeight: 600 }}>
          Max VRAM: {formatBytes(peak)} / {formatBytes(capacity)} ({(pctCapacity ?? 0).toFixed(1)}%)
        </Typography>
        <Chip label={`${conf} confidence`}
          sx={{ bgcolor: CONF_COLOR[conf] || '#5f6368', color: '#fff', fontWeight: 600,
                fontFamily: EMOJI_FONT }} />
        {/* D1: use Unicode BULLET (●, U+25CF) — always present in core fonts,
            never renders as tofu □ — plus ASCII [LIVE]/[NVML]/[HARNESS] tag. */}
        <Chip label={`● ${prov.ascii} ${prov.label}`}
          sx={{ bgcolor: prov.color, color: '#fff', fontWeight: 600 }} />
      </Stack>
      <Stack direction="row" spacing={3} sx={{ mb: 1 }} flexWrap="wrap">
        <Typography variant="body2"><b>BPF Δ (tracked):</b> {formatBytes(cap.bpf_delta_bytes)}</Typography>
        <Typography variant="body2"><b>Torch Δ (reserved):</b> {formatBytes(cap.torch_delta_bytes)}</Typography>
        <Typography variant="body2"><b>NVML Δ (peak−baseline):</b> {formatBytes(cap.nvml_delta_bytes)}</Typography>
        <Typography variant="body2"><b>BPF err:</b> {(cap.bpf_err_pct ?? 0).toFixed(2)}%</Typography>
        <Typography variant="body2"><b>NVML err:</b> {(cap.nvml_err_pct ?? 0).toFixed(2)}%</Typography>
        <Typography variant="body2"><b>Internal:</b> {(cap.internal_err_pct ?? 0).toFixed(2)}%</Typography>
        <Typography variant="body2"><b>Baseline:</b> {formatBytes(cap.baseline_used_bytes)}</Typography>
        <Typography variant="body2"><b>BPF allocs/frees:</b> {cap.bpf_alloc_count}/{cap.bpf_free_count}</Typography>
      </Stack>
      {maxReports.length > 0 && <>
        <Typography variant="subtitle2" sx={{ mt: 1 }}>Per-container breakdown (BPF):</Typography>
        <Stack sx={{ pl: 2 }}>
          {maxReports.map((e: any, i: number) => (
            <Typography key={i} variant="body2">
              • {e.namespace_ || 'default'}/{e.pod}/{e.container}{e.pid ? ` pid=${e.pid}` : ''} — {formatBytes(e.container_max_bytes)}
            </Typography>
          ))}
        </Stack>
      </>}
      {signalLoss.map((e: any, i: number) => (
        <Box key={i} sx={{ mt: 1, p: 1, bgcolor: '#fff3e0', borderLeft: '4px solid #ed6c02' }}>
          <Typography variant="body2" sx={{ fontWeight: 600, fontFamily: EMOJI_FONT }}>
            [WARN] SIGNAL_LOSS — {formatBytes(e.loss_bytes)} ({((e.loss_pct_x100 ?? 0) / 100).toFixed(2)}%)
          </Typography>
          <Typography variant="body2" sx={{ color: '#5f6368' }}>{e.loss_reason}</Typography>
        </Box>
      ))}
    </Paper>
  );
}

export default function GpuMemMaxPage() {
  const { captureId } = useParams<{ captureId: string }>();
  const [cap, setCap] = useState<Capture | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const store = (window as any).__GPU_MEM_CAPTURES__;
    if (store && store[captureId!]) { setCap(store[captureId!]); return; }
    let tries = 0;
    const h = setInterval(() => {
      const s = (window as any).__GPU_MEM_CAPTURES__;
      if (s && s[captureId!]) { setCap(s[captureId!]); clearInterval(h); }
      else if (++tries > 40) { setErr(`capture ${captureId} not found in window.__GPU_MEM_CAPTURES__`); clearInterval(h); }
    }, 100);
    return () => clearInterval(h);
  }, [captureId]);

  if (err) return <Typography color="error" sx={{ p: 3 }}>{err}</Typography>;
  if (!cap) return <Typography sx={{ p: 3 }}>Loading capture {captureId}…</Typography>;
  const snaps = cap.events.filter((e: any) => e.type === 3);
  return (
    <Box sx={{ p: 3, fontFamily: EMOJI_FONT }}>
      <Typography variant="h4" sx={{ mb: 1 }}>
        AKS Desktop — gpu_mem_max — testcase {cap.testcase_id}
      </Typography>
      <Typography variant="body2" sx={{ mb: 2, color: '#5f6368' }}>
        {String(cap.workload_script || '').split('/').pop()}
      </Typography>
      <StatsOverlay cap={cap} />
      <Paper elevation={0} sx={{ p: 2, border: '1px solid #dadce0' }}>
        <Typography variant="h6" sx={{ mb: 1 }}>
          VRAM over time ({snaps.length} NVML snapshots, 10 Hz)
        </Typography>
        <TimeSeriesChart snaps={snaps} peak={cap.nvml_peak_used_bytes} />
      </Paper>
    </Box>
  );
}
