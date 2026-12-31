import type { HistoryMetricPoint as Point, NodeHistoryResponse } from "./types";
import { metricStep } from "./inspection";
import { RANGE_SPAN } from "./latency";
import { latencyPath, yAt, type LatencyAxis } from "./history";
import { detail } from "./i18n/detail";

export const metrics = ["psi","load","connections","iops","net","retrans"] as const;
export type Metric = typeof metrics[number];
export function metricOptions() {
  const { perf, charts, conns } = detail();
  return metrics.map(value => ({ value, label: value === "psi" ? charts.psi : value === "connections" ? conns : perf[value] }));
}

// Give every chart the same UTC bins, including gaps at both ends. Never join
// points on opposite sides of a missing sample or extend the last value.
export function timeGrid(h: NodeHistoryResponse) {
  const step = h.step && h.step > 0 ? h.step : metricStep(h.range);
  const end = h.now || (h.metrics.at(-1)?.ts ?? 0) + step;
  const anchor = h.metrics[0]?.ts ?? end;
  const first = anchor + Math.floor((end - RANGE_SPAN[h.range] - anchor) / step) * step;
  const count = Math.min(365, Math.max(1, Math.ceil((end-first)/step)));
  const rows: (Point | undefined)[] = Array(count).fill(undefined);
  for (const point of h.metrics) {
    const i = Math.floor((point.ts-first)/step);
    if (i >= 0 && i < count) rows[i] = point;
  }
  return { first, step, rows, end };
}

export function ceiling(peak: number) {
  const n = Math.max(peak, .4) / 4;
  const ten = 10 ** Math.floor(Math.log10(n));
  return 4 * ([1,1.25,1.5,2,2.5,3,4,5,6,8,10].find(k => k*ten >= n) ?? 10) * ten;
}

type Line = [string, "bar" | "ink-3" | "rx" | "tx", (p: Point) => number | null | undefined, boolean?];
interface Definition {
  name: string;
  unit?: string;
  digits?: number;
  bound?: number;
  pct?: boolean;
  note?: string;
  lines: Line[];
}
export function charts(rows: (Point | undefined)[], metric: Metric, solo: number[]) {
  const t = detail(), l = t.perf, s = t.series;
  function rates(disk: boolean): Definition {
    const read = (p: Point) => disk ? p.disk?.[0] : p.rx;
    const write = (p: Point) => disk ? p.disk?.[1] : p.tx;
    const mib = rows.some(p => p && Math.max(read(p) ?? 0, write(p) ?? 0) >= 1048576);
    const convert = (v?: number | null) => v == null ? null : v / (mib ? 1048576 : 1024);
    return { name:disk ? t.charts.disk : l.net, unit:mib ? "MiB/s" : "KiB/s", digits:mib ? 2 : 0,
      lines:[[disk ? l.read : s.down, "rx", p=>convert(read(p))], [disk ? l.write : s.up, "tx", p=>convert(write(p)), true]] };
  }
  const fourth: Record<Metric, Definition> = {
    psi:{name:t.charts.psi, pct:true, note:l.psiNote,
      lines:[["CPU","bar",p=>p.psi?.[0]],[s.mem,"rx",p=>p.psi?.[1]],["IO","tx",p=>p.psi?.[2],true]]},
    load:{name:l.load, digits:2, note:l.loadNote,
      lines:[["1m","bar",p=>p.load?.[0]],["5m","rx",p=>p.load?.[1]],["15m","tx",p=>p.load?.[2],true]]},
    connections:{name:t.conns, digits:0, lines:[["TCP","rx",p=>p.conns?.[0]],["UDP","tx",p=>p.conns?.[1],true]]},
    iops:{name:l.iops, note:l.iopsNote, lines:[[l.read,"rx",p=>p.iops?.[0]],[l.write,"tx",p=>p.iops?.[1],true]]},
    net:rates(false),
    retrans:{name:l.retrans, pct:true, digits:2, note:l.retransNote, lines:[[l.retry,"tx",p=>p.retrans]]}
  };
  const specs: Definition[] = [
    {name:"CPU", note:l.cpuNote, pct:true, bound:solo[0]===2 ? 0 : 100,
      lines:[[s.avg,"bar",p=>p.cpu],[s.peak,"ink-3",p=>p.cpu_max,true],["Steal","tx",p=>p.steal]]},
    {name:s.mem, pct:true, bound:100,
      lines:[[s.mem,"bar",p=>p.mem],["ZRAM","rx",p=>p.zram],["Swap","tx",p=>p.swap,true]]},
    rates(true), fourth[metric]
  ];
  return specs.map(({name,unit="",bound,pct,digits=1,lines,note},id)=>{
    const series=lines.map(([label,color,value,dashed],k)=>{
      const values=rows.map(p=>p ? value(p) ?? null : null);
      const valid=values.filter(v=>v !== null);
      const peak=id===0 && k===1;
      const max=valid.length ? Math.max(...valid) : 0;
      const summary=valid.length ? peak ? max : valid.reduce((a,b)=>a+b,0)/valid.length : null;
      return {label,color,values,dashed,peak,summary,max};
    });
    const visible=series.filter((_,i)=>solo[id]<0 || solo[id]===i);
    const largest=Math.max(...visible.map(l=>l.max));
    const cap=bound || Math.min(pct && !(id === 3 && metric === "retrans") ? 100 : Infinity, ceiling(largest));
    const scale: LatencyAxis=[0,cap/2,cap];
    const list=series.map(line=>{
      const d=latencyPath(line.values.map(ms=>({ms})),scale);
      const y=line.values.map(v=>v==null ? null : yAt(v,scale)+"%");
      const dots=y.flatMap((v,i)=>v && !y[i-1] && !y[i+1] ? [{i,v}] : []);
      return {...line,d,y,dots};
    });
    const fmt=(v:number|null)=>v==null ? "—" :
      (v > 0 && v < 0.05 && digits===1 ? v.toFixed(2) : v.toFixed(digits))+(pct?"%":"");
    const axis=(k:number)=>Number((cap*k/4).toFixed(3))+(pct?"%":"");
    return {id,name,unit,list,axis,fmt,note,empty:visible.every(l=>l.summary===null)};
  });
}
export type PlotSpec = ReturnType<typeof charts>[number];
