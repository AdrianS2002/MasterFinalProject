import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { Component, EventEmitter, Input, Output, OnChanges, OnDestroy } from '@angular/core';
import { Chart, ChartData, registerables } from 'chart.js';
import { NgChartsModule } from 'ng2-charts';
import { catchError, EMPTY, exhaustMap, map, of, Subscription, switchMap, timer } from 'rxjs';

interface Round { round:number; cost:string; gas:number; totalGas:number|null }
interface Member { node:string; worker:string; verifier:string|null; verified:boolean; modelGroup:string|null }
interface Cluster { address:string; submitted:number; completed:number; members:Member[] }
interface Order { id:string; slot:number; side:string; status:string; green:boolean; price:number; quantity:number; remaining:number }
interface Fill { slot:number; side:string; price:number; quantity:number; transaction:string; green:boolean }
interface Snapshot {
  accepted?:number[]|null; submitted?:boolean; cleared?:boolean; deviations?:(number|null)[]|null; imbalanceCost?:number|null;
  finalized?:boolean; iteration?:number; max?:number; blockTag?:number; clusters?:Cluster[]; rounds?:Round[]; initialCost?:string;
  layout?:{mode:string;gasCeiling:number;estimatedClosingGas:number}; plan?:number[]; baseline?:number[]; weights?:number[];
  worker?:string; verifier?:string; evidence?:{proofHash:string;forecastHash:string;transaction:string;verifier:string;forecast:number[]|null};
  deployed?:boolean; orders?:Order[]; fills?:Fill[]; created_at?:string; catalog?:string[]|null;
  detail?:{mode:string;provider:string;model:string;zkMode:string;interval?:number;once?:boolean};
}
interface Figure { title:string; kind:'bar'|'line'; data:ChartData<'bar'|'line',(number|null)[],string> }

@Component({
  selector:'app-dashboard',standalone:true,imports:[CommonModule,FormsModule,NgChartsModule],
  templateUrl:'./dashboard.component.html',styleUrl:'./dashboard.component.css'
})
export class DashboardComponent implements OnChanges,OnDestroy {
  @Input({required:true}) path='';
  @Output() nodeBaseline = new EventEmitter<{worker:string;baseline:number[]}>();
  view:Snapshot|null=null;
  figures:Figure[]=[];
  error=''; loaded=false;
  readonly hours=Array.from({length:24},(_,i)=>i);
  hour=0;
  get levels(){
    const levels=new Map<string,{side:string;price:number;green:boolean;kwh:number}>();
    for(const o of this.view?.orders || []){
      if(o.slot!==this.hour || !o.remaining)continue;
      const key=[o.side,o.price,o.green].join('/');
      const level=levels.get(key) || {side:o.side,price:o.price,green:o.green,kwh:0};
      level.kwh+=o.remaining;levels.set(key,level);
    }
    return [...levels.values()].sort((a,b)=>a.side.localeCompare(b.side) || (a.side==='Ask'?a.price-b.price:b.price-a.price));
  }
  readonly options={responsive:true,maintainAspectRatio:false,animation:false as const};
  private request?:Subscription;
  private base='http://localhost:3000/blockchain-api/trading/';
  private credentials={withCredentials:true};
  constructor(private http:HttpClient){Chart.register(...registerables);}
  ngOnChanges(){
    this.request?.unsubscribe(); this.view=null; this.figures=[]; this.error=''; this.loaded=false;
    this.request=timer(0,10000).pipe(exhaustMap(()=>{
      const endpoint=this.path.startsWith('own-')
        ? this.http.get<{id:number}[]>(this.base+'nodes',this.credentials).pipe(map(rows=>rows.length?'nodes/'+rows[0].id+(this.path==='own-schedule'?'/schedule':'/balancing'):null))
        : of(this.path);
      return endpoint.pipe(switchMap(url=>url?this.http.get<Snapshot|null>(this.base+url,this.credentials):of(null)),
        catchError(e=>{this.error=e.error?.error || 'Data unavailable. Retrying.'; return EMPTY;}));
    })).subscribe(view=>{this.view=view;this.loaded=true;this.error='';this.figures=this.charts(view);
      if(view?.worker && view.baseline)this.nodeBaseline.emit({worker:view.worker,baseline:view.baseline});});
  }
  ngOnDestroy(){this.request?.unsubscribe();}
  get recency(){
    if(!this.view?.created_at)return '';
    if(this.view.detail?.once)return 'Single-cycle run';
    const elapsed=Date.now()-Date.parse(this.view.created_at);
    return elapsed<Math.max(120,2*(this.view.detail?.interval || 60))*1000?'Recent cycle report':'Last report is stale';
  }
  private charts(v:Snapshot|null):Figure[]{
    if(!v)return [];
    const output:Figure[]=[];
    const hours=Array.from({length:24},(_,i)=>String(i));
    const add=(title:string,kind:'bar'|'line',labels:string[],series:[string,(number|null)[]][])=>{
      output.push({title,kind,data:{labels,datasets:series.map(([label,data],i)=>({label,data,
        borderColor:['#1b886b','#4664a7','#a9602a'][i],backgroundColor:['#1b886bb0','#4664a7b0','#a9602ab0'][i]}))}});
    };
    if(v.baseline){
      const series:[string,number[]][]=[['Baseline',v.baseline]];
      if(v.plan?.length)series.push([v.worker?'Node personal best':'Global reference',v.plan]);
      if(v.evidence?.forecast)series.push(['Verified forecast',v.evidence.forecast]);
      add('Hourly schedule (kWh)','line',hours,series);
    }
    if(this.path==='own-da' && v.accepted)add('Day-ahead allocation (kWh)','bar',hours,[['Accepted schedule',v.accepted]]);
    if(v.weights)add('Contribution to the weighted grid schedule','bar',hours,[['Hourly flexibility weight',v.weights]]);
    if(this.path==='own-id' && v.deviations)add('Deviation from day-ahead schedule (kWh)','bar',
      v.deviations.map((_,i)=>Math.floor(i/4)+':'+String(i%4*15).padStart(2,'0')),[['Recorded deviation',v.deviations]]);
    if(v.rounds?.length){
      const labels=v.rounds.map(r=>String(r.round));
      add('PSO convergence by round','line',labels,[['Best objective cost',v.rounds.map(r=>Number(r.cost))]]);
      const gas:[string,number[]][]=[['Closing transaction',v.rounds.map(r=>r.gas)]];
      if(v.rounds.every(r=>r.totalGas!==null))gas.push(['All round transactions',v.rounds.map(r=>r.totalGas!)]);
      add('Measured gas by round','bar',labels,gas);
    }
    if(this.path==='manager/book' && v.deployed){
      const depth=(side:string)=>hours.map((_,h)=>v.orders!.filter(o=>o.slot===h && o.side===side).reduce((s,o)=>s+o.remaining,0));
      add('Hourly book and fills (kWh)','bar',hours,[['Bids',depth('Bid')],['Asks',depth('Ask')],
        ['Matched',hours.map((_,h)=>v.fills!.filter(f=>f.slot===h).reduce((s,f)=>s+f.quantity,0))]]);
    }
    return output;
  }
}
