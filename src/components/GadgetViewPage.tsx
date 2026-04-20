import { Icon } from '@iconify/react';
import { GadgetWrapper } from '@inspektor-gadget/ig-desktop/frontend';
import { SvelteWrapper } from '@inspektor-gadget/ig-desktop/frontend/react';
import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { Box, Chip, IconButton, Stack, Tooltip, Typography } from '@mui/material';
import React, { useEffect, useRef, useState } from 'react';
import { requestWithTimeout } from '../utils/api-request';
import { useHistory, useParams } from 'react-router-dom';
import DeploymentBanner from './DeploymentBanner';
import IGPluginProvider from './IGPluginProvider';

// Format a byte count with a unit suffix (B / KB / MB / GB / TB).
//
// profile_cuda's per-event `count` field is the per-stack sum of
// cuMemAlloc / cudaMalloc allocation sizes (bytes). The upstream
// d3-flame-graph / virtual-table renders it as "N samples" — this
// helper re-expresses the same number in byte units so the headline
// summary and hover tooltips carry the correct semantics for a
// memory-allocation profile.
function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / Math.pow(1024, i);
  const fixed = v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2);
  return `${fixed} ${units[i]}`;
}

interface MemorySummary {
  total: number;
  hoverBytes: number;
  hoverLabel: string;
  stacks: number;
}

// Memory bytes visualization for profile_cuda flamegraphs.
//
// The IG Desktop GadgetWrapper renders the flamegraph inside a
// Svelte-managed subtree that we cannot fork without rebuilding the
// upstream frontend library. Instead we observe the whole document body:
//
//   1. Scan for a flamegraph SVG that contains cudaMalloc / cuMemAlloc /
//      CUDACachingAllocator / libcudart text. If found, treat the
//      upstream "N samples" label as a byte count.
//   2. Extract total bytes from either the floating hover tooltip
//      (`.fixed.z-50.pointer-events-none`) or the virtual-table summary
//      cell (`.text-gray-500[class*="text-[11px]"]`), and track the
//      running maximum seen.
//   3. Re-label the "N samples (P%)" strings in both the hover tooltip
//      and summary cell to "N bytes (P%) · formatBytes(N)" so the
//      rendered UI carries the correct unit.
//   4. Emit a React state update with the computed summary so the
//      header Chip re-renders with "Memory: X allocated · N stacks".
//
// Uses a global document-level MutationObserver + 1s polling fallback
// because the flamegraph is rendered inside a Svelte subtree whose
// React ref lifecycle does not align with our container's useEffect.
function useMemoryBytesAnnotation(): MemorySummary | null {
  const [summary, setSummary] = useState<MemorySummary | null>(null);
  useEffect(() => {
    const root = document.body;
    let maxBytes = 0;
    let lastHover = 0;
    let lastHoverLabel = '';
    let lastStacks = 0;

    const findFlameSvg = (): SVGElement | null => {
      const svgs = Array.from(document.querySelectorAll('svg'));
      for (const s of svgs) {
        const txt = s.textContent || '';
        if (
          txt.includes('cudaMalloc') ||
          txt.includes('cuMemAlloc') ||
          txt.includes('CUDACachingAllocator') ||
          txt.includes('libcudart')
        ) {
          return s as SVGElement;
        }
      }
      return null;
    };

    const extractSamples = (text: string) => {
      const m = text.match(/([0-9][0-9,]+)\s*samples\s*(\([0-9.]+%\))?/);
      if (!m) return null;
      const v = parseInt(m[1].replace(/,/g, ''), 10);
      return Number.isFinite(v) ? { v, pct: m[2] || '', match: m[0] } : null;
    };

    const recompute = () => {
      const fg = findFlameSvg();
      if (!fg) return;

      // Distinct stack frames rendered in the flamegraph svg.
      const labels = new Set<string>();
      fg.querySelectorAll('text').forEach(t => {
        const s = (t.textContent || '').trim();
        if (s && s.length < 400) labels.add(s);
      });
      lastStacks = labels.size;

      // Floating hover tooltip + summary cell.
      const candidates = Array.from(
        document.querySelectorAll(
          'div.fixed.z-50, div[class*="z-50"], .text-gray-500, [class*="text-[11px]"]'
        )
      );
      candidates.forEach(t => {
        const txt = t.textContent || '';
        const parsed = extractSamples(txt);
        if (!parsed) return;
        if (parsed.v > maxBytes) maxBytes = parsed.v;
        if (t.className && String(t.className).includes('fixed')) {
          lastHover = parsed.v;
          const label = txt.replace(/\s+/g, ' ').split(' ustack_raw.symbols')[0].trim();
          if (label) lastHoverLabel = label.slice(0, 80);
        }
        if (!txt.includes(' bytes ')) {
          const replaced = `${parsed.v.toLocaleString('en-US')} bytes ${parsed.pct} · ${formatBytes(parsed.v)}`;
          t.textContent = txt.replace(parsed.match, replaced);
        }
      });
      if (maxBytes > 0) {
        setSummary(prev => {
          if (
            prev &&
            prev.total === maxBytes &&
            prev.hoverBytes === lastHover &&
            prev.stacks === lastStacks &&
            prev.hoverLabel === lastHoverLabel
          ) {
            return prev;
          }
          return {
            total: maxBytes,
            hoverBytes: lastHover,
            hoverLabel: lastHoverLabel,
            stacks: lastStacks,
          };
        });
      }
    };

    const obs = new MutationObserver(recompute);
    obs.observe(root, { childList: true, subtree: true, characterData: true });
    const interval = window.setInterval(recompute, 1000);
    recompute();
    return () => {
      obs.disconnect();
      window.clearInterval(interval);
    };
  }, []);
  return summary;
}

export default function GadgetViewPage() {
  const { instanceID } = useParams<{ instanceID: string }>();
  const cluster = K8s.useCluster();
  const history = useHistory();
  const clusterName = cluster || '';
  const memSummary = useMemoryBytesAnnotation();

  const attachedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!clusterName || !instanceID) return;
    if (attachedRef.current === instanceID) return;
    attachedRef.current = instanceID;
    let cancelled = false;
    (async () => {
      for (let i = 0; i < 40 && !cancelled; i++) {
        await new Promise(r => setTimeout(r, 250));
        try {
          await requestWithTimeout({
            cmd: 'attachInstance',
            data: { instanceName: instanceID, clusterName },
          });
          return;
        } catch (err: any) {
          if (/not.*connected|not.*initialized/i.test(String(err))) continue;
          console.warn('[GadgetViewPage] attachInstance failed:', err);
          return;
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clusterName, instanceID]);

  const memChip = memSummary ? (
    <Tooltip
      title={
        memSummary.hoverLabel
          ? `Hover: ${memSummary.hoverLabel} = ${formatBytes(memSummary.hoverBytes)} (${memSummary.hoverBytes.toLocaleString('en-US')} bytes)`
          : 'Total bytes allocated through cuMemAlloc / cudaMalloc during this profile_cuda capture'
      }
    >
      <Chip
        size="small"
        color="primary"
        icon={<Icon icon="mdi:memory" width={16} />}
        label={`Memory: ${formatBytes(memSummary.total)} allocated · ${memSummary.stacks} stacks`}
        sx={{ ml: 1 }}
        data-testid="profile-cuda-memory-summary"
      />
    </Tooltip>
  ) : null;

  return (
    <>
      <Box sx={{ px: 2, pt: 1, flexShrink: 0 }}>
        <DeploymentBanner clusterName={clusterName} />
      </Box>
      <IGPluginProvider clusterName={clusterName}>
        <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              gap: 1,
              px: 2,
              py: 1,
              borderBottom: 1,
              borderColor: 'divider',
              flexShrink: 0,
            }}
          >
            <Tooltip title="Back to Gadget Runner">
              <IconButton size="small" onClick={() => history.push(`/c/${clusterName}/ig`)}>
                <Icon icon="mdi:arrow-left" />
              </IconButton>
            </Tooltip>
            <Icon icon="mdi:bug-outline" width={20} />
            <Typography variant="subtitle1" fontWeight={600}>
              Gadget Instance: {instanceID}
            </Typography>
            <Stack direction="row" spacing={1} sx={{ ml: 'auto' }}>
              {memChip}
            </Stack>
          </Box>
          <Box sx={{ flex: 1, minHeight: 0, position: 'relative' }}>
            <Box sx={{ position: 'absolute', inset: 0 }}>
              <SvelteWrapper component={GadgetWrapper} instanceID={instanceID} />
            </Box>
          </Box>
        </Box>
      </IGPluginProvider>
    </>
  );
}
