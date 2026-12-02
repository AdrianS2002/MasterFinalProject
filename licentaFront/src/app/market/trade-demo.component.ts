import { AsyncPipe, DatePipe, DecimalPipe, NgFor, NgIf } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Component, inject } from '@angular/core';
import { catchError, of } from 'rxjs';

interface Demo {
  completedAt:string; model:string; market:string;
  trade:{slot:number; quantityCentiKwh:string; priceBani:string; forecastVerified:boolean;
    sellerForecastHash:string; buyerForecastHash:string};
  receipts:{worker:string; side:string; transaction:string; block:number}[];
}

@Component({
  standalone:true, imports:[AsyncPipe,DatePipe,DecimalPipe,NgFor,NgIf],
  template:`<main><h1>Local trade demo</h1>
    <p>Recorded from an isolated Hardhat simulation using synthetic energy histories.</p>
    <section *ngIf="report | async as r; else empty"><h2>Matched P2P trade</h2>
      <p>{{+r.trade.quantityCentiKwh / 100 | number:'1.2-2'}} kWh at
         {{+r.trade.priceBani / 100 | number:'1.2-2'}} RON/kWh · Hour {{r.trade.slot}}</p>
      <p>{{r.model}} via Ollama · {{r.completedAt | date:'medium'}}</p>
      <p *ngIf="r.trade.forecastVerified">Both forecast inferences verified on-chain with EZKL.</p>
      <article *ngFor="let receipt of r.receipts"><h3>{{receipt.side==='ask'?'Seller':'Buyer'}} receipt</h3>
        <p>Worker <code>{{receipt.worker}}</code></p>
        <p>Transaction at block {{receipt.block}} <code>{{receipt.transaction}}</code></p>
        <p>Forecast commitment <code>{{receipt.side==='ask'?r.trade.sellerForecastHash:r.trade.buyerForecastHash}}</code></p>
      </article>
    </section><ng-template #empty><section>Run <code>powershell -ExecutionPolicy Bypass -File ./agents/run_local_trade.ps1</code> from the repository root, then reload this page after the trade is confirmed.</section></ng-template>
    </main>`,
  styles:[`main{margin:5rem auto 2rem;max-width:62rem;padding:1rem;color:#e8fdfd}h1,h2,h3,p{margin:0 0 .7rem}
    section{margin-top:1.5rem;padding:1.5rem;background:white;color:#19352e;border-radius:.7rem}
    article{border-top:1px solid #d5e0dc;padding-top:1rem;margin-top:1rem}code{overflow-wrap:anywhere}`]
})
export class TradeDemoComponent {
  private http=inject(HttpClient);
  readonly report=this.http.get<Demo>('local-demo-trade.json').pipe(
    // A dev server started before the first demo may not have indexed the new asset.
    catchError(()=>this.http.get<Demo|null>('http://localhost:3000/blockchain-api/trading/demo')),
    catchError(()=>of(null)));
}
