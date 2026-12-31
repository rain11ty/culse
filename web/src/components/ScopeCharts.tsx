import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Modal, Seg, Select } from "./ui";
import { Icon } from "./Icon";
import { stamp, useSharedTime, type ChartCursor } from "./history-hooks";
import { metricRanges } from "../inspection";
import { charts, metrics, metricOptions, timeGrid, type Metric, type PlotSpec } from "../performance";
import { storageGet, storageSet } from "../theme";
import type { HistoryRange, NodeHistoryResponse } from "../types";
import { lang } from "../i18n";
import { common } from "../i18n/common";
import { detail } from "../i18n/detail";

export type ChartViewState =
  | { kind: "loading" }
  /** stale: the previous range, kept on screen while the chosen one loads */
  | { kind: "ready"; history: NodeHistoryResponse; stale?: boolean }
  | { kind: "failed"; message: string };

interface ScopeChartsProps {
  cursor: ChartCursor;
  eventAt: number | null;
  state: ChartViewState;
  node: string;
  range: HistoryRange;
  onChange: (r: HistoryRange) => void;
  onRetry: () => void;
}


const preference = "culse.performance.metric";
const limit = (x:number,max:number) => Math.max(0,Math.min(x,max));
const percent = (n:number) => n+"%";
const pos = (i:number,n:number) => percent(100*i/n);

interface PanelProps {
  spec: PlotSpec;
  data: ReturnType<typeof timeGrid>;
  active: number;
  put: (i:number) => void;
  fix: (i:number) => void;
  select: (i:number) => void;
  zoom: (el:HTMLButtonElement) => void;
  solo: number;
  locked: boolean;
  big?: boolean;
  metric: Metric;
  choose: (m:Metric) => void;
  range: HistoryRange;
  state: ChartViewState;
  retry: () => void;
}
function Panel({spec,data,active,put,fix,locked,solo,select,zoom,metric,choose,big=false,range,state,retry}:PanelProps){
 const {id,name,unit,list,axis,fmt,note}=spec;
 const n=data.rows.length,ts=data.first+active*data.step;
 const t=detail(), l=t.perf, options=metricOptions();
 const ticks=Array.from({length:5},(_,i)=>stamp(data.first+(data.end-data.first)*i/4,
    range==="1h"||range==="24h"?"time":"date"));
 const point=useRef<number|null>(null);
 const index=(e:MouseEvent)=>{
   const b=(e.currentTarget as HTMLElement).getBoundingClientRect();
   return limit(Math.floor((e.clientX-b.left)/b.width*n),n-1);
 };
 const at=active>=0?stamp(ts,range==="1y"?"date":"full"):"";
 function key(e:KeyboardEvent){
   const now=active>=0?active:n-1;
   const keys:Record<string,number>={ArrowLeft:now-1,ArrowRight:now+1,Home:0,End:n-1};
   const i=keys[e.key];
   if(i!=null){e.preventDefault();fix(limit(i,n-1));}
   if(e.key==="Enter"||e.key===" "){e.preventDefault();fix(locked?-1:now)}
 }
 const text=list.map(l=>l.label+fmt(active<0?l.summary:l.values[active])).join("，");
 const action=big?l.close:l.enlarge;
 return <section class="pf-panel" aria-label={name}>
   <div class="pf-row">
     {id===3?<div class="pf-pick" onKeyDown={e=>{
        if(e.key==="Escape"&&e.currentTarget.querySelector(".open"))e.preventDefault();
     }}>
       <Select label={l.pick+" · "+name} value={metric} options={options} onChange={choose}
        trigger={{class:"pf-trigger",content:<><span>{name}</span><Icon name="chevron" size={15}/></>}}/>
       {unit&&<small> · {unit}</small>}
     </div>:<h3>{name}{unit&&<small> · {unit}</small>}</h3>}
     <div class="pf-key">
       {list.map((l,j)=>{
         const v=active<0?l.summary:l.values[active];
         return <button key={l.label} type="button" aria-pressed={solo===j} class={solo>=0&&solo!==j?"muted":l.summary==null?"absent":""}
           disabled={list.length===1 || (l.summary==null && solo!==j)} title={list.length===1?note:(solo===j?t.perf.show:t.perf.only+" "+l.label)+(l.label==="Steal"?" · "+t.perf.cpuNote:"")} onClick={()=>select(solo===j?-1:j)}>
           <i style={{color:"var(--"+l.color+")"}} class={l.dashed?"dash":""}/>
           <span>{l.label}</span><b>{fmt(v)}</b>
         </button>;
       })}
     </div>
     <button class="t10-zoom pf-zoom" type="button" title={action+name} aria-label={action+name} aria-haspopup={big?undefined:"dialog"}
       onClick={e=>zoom(e.currentTarget)}><Icon name={big?"shrink":"enlarge"} size={16}/></button>
   </div>
   <div class={"pf-plot"+(state.kind==="ready"&&state.stale?" stale":"")} role="slider" tabIndex={0} aria-label={name} aria-valuemin={0} aria-valuemax={n-1}
      aria-valuenow={active<0?n-1:active} aria-valuetext={(at||l.interval)+" "+text+" "+unit}
      onPointerMove={e=>{if(!locked)put(index(e))}} onPointerLeave={()=>{if(!locked)put(-1)}}
      onPointerUp={e=>{point.current=index(e)}} onPointerCancel={()=>{point.current=null}}
      onClick={e=>{const i=point.current??index(e);point.current=null;fix(locked&&i===active?-1:i)}} onKeyDown={key}>
     {spec.empty && <div class="pf-empty">
       {state.kind==="failed"?<><span>{t.loadFailed(state.message)}</span><button class="btn sm" onClick={retry}>{common().retry}</button></>
         :state.kind==="loading"?t.loading:l.empty}
     </div>}
     {!spec.empty&&[0,1,2,3,4].map(k=><div class={"pf-y"+(k===0?" baseline":"")} style={{top:percent(94-k*22)}}>
       <span>{axis(k)}</span>
     </div>)}
     <svg viewBox="0 0 1000 100" preserveAspectRatio="none" class="pf-line" style={{width:percent(100-100/n)}} aria-hidden="true">
       {list.map((l,j)=>solo<0||solo===j?<path d={l.d} stroke={"var(--"+l.color+")"}
          opacity={l.peak&&solo===-1?.55:1} stroke-dasharray={l.dashed?"4 3":undefined}
          vector-effect="non-scaling-stroke" stroke-width={l.dashed?1.25:1.6} stroke-linejoin="round" stroke-linecap="round" fill="none"/>:null)}
     </svg>
     {list.map((line,j)=>solo<0||solo===j?line.dots.map(dot=>
       <i class="pf-single" style={{left:pos(dot.i,n),top:dot.v,background:"var(--"+line.color+")"}}/>):null)}
     <div class="pf-x">{ticks.map((s,j)=><span key={j} style={{left:percent(j*25)}}>{s}</span>)}</div>
     {active>=0&&<>
       <i class="pf-cross" style={{left:pos(active,n)}}/>
       {list.map((l,j)=>l.y[active]!=null&&(solo<0||solo===j)?<i class="pf-dot" style={{left:pos(active,n),top:l.y[active]??undefined,background:"var(--"+l.color+")"}}/>:null)}
       <span class="pf-stamp" style={{"--anchor":pos(active,n)}}>{locked&&<i/>}{at}</span>
     </>}
   </div>
   {big&&note&&<p class="pf-note">{note}</p>}
 </section>
}

export function ScopeCharts({state,cursor,onChange,node,range,eventAt,onRetry}:ScopeChartsProps){
 const t=detail(), language=lang();
 const history=state.kind==="ready"?state.history:null;
 const data=useMemo(()=>timeGrid(history ?? {node_id:"",now:0,range,metrics:[],pings:[],fine:true}),[history,range]);
 const [large,enlarge]=useState(-1),[pinned,pin]=useState(-1);
 const [solo,setSolo]=useState([-1,-1,-1,-1]);
 const focus=useRef<HTMLButtonElement>(null),time=useSharedTime(cursor,"metrics") ?? eventAt;
 const [metric,setMetric]=useState<Metric>(()=>{const saved=storageGet(preference);return metrics.find(m=>m===saved)??"psi"});
 const choose=(value:Metric)=>{
   storageSet(preference,value);
   setSolo(old=>[old[0],old[1],old[2],-1]);
   setMetric(value);
 };
 const specs=useMemo(()=>charts(data.rows,metric,solo),[data,metric,solo,language]);
 const at=time==null||time<data.first||time>=data.end?-1:limit(Math.floor((time-data.first)/data.step),data.rows.length-1);
 const put=(i:number)=>cursor.publish("metrics",i<0?null:data.first+i*data.step);
 const fix=(i:number)=>{pin(i<0?-1:data.first+i*data.step);put(i)};
 const close=()=>{
   enlarge(-1);if(pinned<0)put(-1);
   requestAnimationFrame(()=>focus.current?.focus({preventScroll:true}));
 };
 useEffect(()=>{fix(-1)},[range]);
 useEffect(()=>{if(pinned>=0&&pinned<data.first)fix(-1)},[data.first,pinned]);
 useEffect(()=>{
   if(pinned<0)return;
   const escape=(e:KeyboardEvent)=>{if(e.key==="Escape"&&!e.defaultPrevented&&large<0)fix(-1)};
   const outside=(e:PointerEvent)=>{if(e.target instanceof Element&&!e.target.closest(".pf-panel,.pf-dialog"))fix(-1)};
   document.addEventListener("keydown",escape);
   document.addEventListener("pointerdown",outside,true);
   return ()=>{document.removeEventListener("keydown",escape);document.removeEventListener("pointerdown",outside,true)};
 },[pinned,large]);
 const panel=(spec:PlotSpec,big=false)=><Panel key={spec.id} state={state} range={history?.range??range} retry={onRetry} spec={spec} data={data} active={at} locked={pinned>=0} put={put} fix={fix}
    solo={solo[spec.id]} select={j=>setSolo(prior=>prior.map((v,k)=>k===spec.id?j:v))} big={big} metric={metric} choose={choose}
    zoom={big?close:el=>{focus.current=el;enlarge(spec.id)}}/>;
 return <>
   <div class="charts pf-grid">{specs.map(s=>panel(s))}</div>
   {large>=0&&<Modal class="pf-dialog" labelledBy="pf-name" onCancel={close}>
     <div class="pf-top">
       <strong id="pf-name">{node} · {specs[large].name}</strong>
       <Seg label={t.rangeLabel} options={metricRanges.map(value=>({value,label:t.range[value]}))} value={range} onChange={onChange}/>
     </div>
     {panel(specs[large],true)}
   </Modal>}
 </>;
}
