import { CommonModule } from '@angular/common';
import { Component, Input, OnChanges } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

const actions = {
  openBidding: ['Open bidding','Renewable forecast (24 kWh values)','Demand forecast (24 kWh values)'],
  clearMarket: ['Clear day-ahead market'],
  submitBid: ['Submit hourly bid','Quantities (24 kWh values)','Limit prices (24 EUR/kWh values)'],
  updateRenewableForecast: ['Update intraday forecast','Renewable forecast (96 kWh values)'],
  setPenalties: ['Set imbalance rates','Over-consumption (EUR/kWh)','Under-consumption (EUR/kWh)'],
  updateInterval: ['Record interval','15-minute interval (0–95)','MCP (EUR/kWh)','Aggregate adjustment (kWh)','Node addresses','Node deviations (kWh)'],
  cancel: ['Cancel open order','Order ID']
};
type Action=keyof typeof actions;
type Wallet={request:(req:{method:string;params?:unknown[]})=>Promise<unknown>};
@Component({selector:'app-market-actions',standalone:true,imports:[FormsModule,CommonModule],
  template:`<details *ngIf="choices.length"><summary>Market operations</summary>
  <form (ngSubmit)="submit()"><label>Operation <select name="action" [(ngModel)]="action" (change)="reset()">
  <option *ngFor="let k of choices" [value]="k">{{actions[k][0]}}</option></select></label>
  <label *ngFor="let field of actions[action].slice(1); index as i">{{field}}
  <input [name]="'arg'+i" [(ngModel)]="values[i]" [placeholder]="field.includes('values')?'Comma-separated values':''"></label>
  <button type="submit" [disabled]="busy">Review in wallet</button><p role="status">{{status}}</p></form></details>`,
  styles:[`details{margin:1rem 0;padding:1rem;background:#fff;color:#19352e;border:1px solid #91aba1;border-radius:8px}summary{cursor:pointer}form,label{display:grid;gap:.45rem}form{max-width:38rem;padding-top:1rem}button{justify-self:start}`]
})
export class MarketActionsComponent implements OnChanges{
  @Input() tab=''; @Input() manager=false; @Input() pointId?:number;
  choices:Action[]=[]; action:Action='clearMarket'; actions=actions; values:string[]=[]; busy=false;status='';
  constructor(private http:HttpClient){}
  ngOnChanges(){
    if(this.tab==='id')this.choices=this.manager?['updateRenewableForecast','updateInterval','setPenalties']:[];
    else if(this.tab==='da')this.choices=this.manager?['openBidding','clearMarket']:['submitBid'];
    else this.choices=this.pointId?['cancel']:[];
    this.action=this.choices[0] || 'clearMarket';this.reset();
  }
  reset(){this.values=[];this.status='';}
  private args(){
    return actions[this.action].slice(1).map((field,i)=>{
      const raw=(this.values[i]||'').trim();
      if(this.action==='cancel'){
        if(!/^[1-9]\d*$/.test(raw))throw Error('Enter a positive order ID.');
        return raw;
      }
      if(field==='Node addresses')return raw?raw.split(',').map(s=>s.trim()):[];
      if(field.startsWith('15-minute')){
        if(!/^\d+$/.test(raw)||Number(raw)>95)throw Error('Choose an interval from 0 to 95.');
        return Number(raw);
      }
      const scaled=(text:string)=>{
        if(!/^-?\d+(\.\d{1,2})?$/.test(text.trim()))throw Error('Enter numbers with at most two decimal places.');
        const cents=Math.round(Number(text)*100);
        if(!Number.isSafeInteger(cents))throw Error('Value exceeds the supported range.');
        return cents;
      };
      if(field.includes('values')||field.startsWith('Node deviations'))return raw?raw.split(',').map(scaled):[];
      return scaled(raw);
    });
  }
  async submit(){
    this.busy=true;this.status='';
    try{
      const wallet=(window as Window & {ethereum?:Wallet}).ethereum;
      if(!wallet)throw Error('Connect a browser wallet to the simulation chain.');
      const base='http://localhost:3000/blockchain-api/trading';
      const opts={withCredentials:true};
      let pointId=this.pointId;
      if(this.action==='submitBid'){
        const points=await firstValueFrom(this.http.get<{id:number}[]>(base+'/nodes',opts));
        if(points.length!==1)throw Error('An assigned consumption point is required.');
        pointId=points[0].id;
      }
      const tx=await firstValueFrom(this.http.post<{from:string;to:string;data:string;chainId:number}>(base+'/prepare',
        {pointId,action:this.action,args:this.args()},opts));
      const accounts=await wallet.request({method:'eth_requestAccounts'}) as string[];
      if(Number(await wallet.request({method:'eth_chainId'}))!==tx.chainId)throw Error('Select simulation chain '+tx.chainId);
      if(!accounts.some(a=>a.toLowerCase()===tx.from.toLowerCase()))throw Error('Select the authorized wallet '+tx.from);
      const hash=await wallet.request({method:'eth_sendTransaction',params:[{from:tx.from,to:tx.to,data:tx.data}]});
      this.status='Submitted transaction '+hash;
    }catch(e){const err=e as {error?:{error:string};message?:string};this.status=err.error?.error || err.message || 'Operation failed.';}
    finally{this.busy=false;}
  }
}
