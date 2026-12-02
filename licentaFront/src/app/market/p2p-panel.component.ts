import { DashboardComponent } from '../dashboard/dashboard.component';
import { MarketActionsComponent } from './market-actions.component';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Component, OnDestroy, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Subscription, timer } from 'rxjs';

interface Point { id: number; name: string; worker:string; marketDeployed:boolean; }
interface Policy { text: string; greenOnly: boolean; reservePct: number; minSellBani: number; maxBuyBani: number; }
interface Trade {
  block: number; index: number; transaction: string; slot: number; buyer: string; seller: string;
  quantityCentiKwh: string; priceBani: string; isGreen: boolean; forecastVerified: boolean;
}
interface AgentLog { created_at: string; detail: {event: string; tool?: string; outcome?: string; summary?: string; transaction?: string}; }
const initialPolicy = (): Policy => ({text: '', greenOnly: true, reservePct: 20, minSellBani: 66, maxBuyBani: 100});

@Component({
  selector: 'app-p2p-panel', standalone: true, imports: [DashboardComponent, MarketActionsComponent, CommonModule, FormsModule],
  template: `
    <section aria-labelledby="p2p-heading">
      <h2 id="p2p-heading">Peer-to-peer energy market</h2>
      <label *ngIf="nodes.length">Consumption point
        <select [(ngModel)]="selected" (ngModelChange)="selectPoint()" [disabled]="saving">
          <option *ngFor="let n of nodes" [ngValue]="n.id">{{n.name}}</option>
        </select>
      </label>
      <p *ngIf="currentPoint as point">Registered worker <code>{{point.worker}}</code></p>
      <p *ngIf="nodesReady && !nodes.length">Your account has no consumption point in this deployment.</p>
      <form *ngIf="selected && policyReady" (ngSubmit)="save()" #form="ngForm">
        <label>Trading instructions
          <textarea name="text" [(ngModel)]="policy.text" required maxlength="2000" rows="3"
            placeholder="Buy only green energy and sell surplus above 0.65 RON/kWh."></textarea>
        </label>
        <div class="limits">
          <label>Minimum battery reserve (%) <input name="reserve" type="number" min="0" max="100" required [(ngModel)]="policy.reservePct"></label>
          <label>Minimum ask (bani/kWh) <input name="sell" type="number" min="0" max="1000000" required [(ngModel)]="policy.minSellBani"></label>
          <label>Maximum bid (bani/kWh) <input name="buy" type="number" min="0" max="1000000" required [(ngModel)]="policy.maxBuyBani"></label>
        </div>
        <label><input name="green" type="checkbox" [(ngModel)]="policy.greenOnly"> Green energy only</label>
        <button [disabled]="saving || form.invalid" type="submit">Save trading policy</button>
      </form>
      <p role="status">{{policyStatus}}</p>
      <app-market-actions *ngIf="selected && marketReady" tab="p2p" [pointId]="selected"/>
      <app-dashboard *ngIf="selected" [path]="'nodes/'+selected+'/orders'"/><app-dashboard *ngIf="selected && marketReady" [path]="'nodes/'+selected+'/runtime'"/>
      <h3 *ngIf="marketReady || tradeReady">Recent market trades</h3>
      <p *ngIf="tradeError" role="status">{{tradeError}}</p>
      <p *ngIf="tradeReady && !trades.length">No trades in the latest 2,000 blocks.</p>
      <div class="scroll" *ngIf="trades.length"><table>
        <thead><tr><th>Hour</th><th>kWh</th><th>RON/kWh</th><th>Supply</th><th>Verification</th><th>Transaction</th></tr></thead>
        <tbody><tr *ngFor="let t of trades"><td>{{t.slot}}:00</td>
          <td>{{+t.quantityCentiKwh / 100 | number:'1.2-2'}}</td><td>{{+t.priceBani / 100 | number:'1.2-2'}}</td>
          <td>{{t.isGreen ? 'Green' : 'Unspecified'}}</td><td><span *ngIf="t.forecastVerified">ZK-verified forecasts</span></td>
          <td><code [title]="t.transaction">{{t.transaction.slice(0,12)}}…</code></td></tr></tbody>
      </table></div>
      <ng-container *ngIf="selected && marketReady"><h3>Agent activity</h3>
        <p *ngIf="logError" role="status">{{logError}}</p>
        <p *ngIf="logsReady && !logs.length">No decisions recorded for this node.</p>
        <ul><li *ngFor="let entry of logs">{{entry.created_at | date:'mediumTime'}} · {{entry.detail.event}}
          {{entry.detail.tool}} {{entry.detail.outcome}} <span *ngIf="entry.detail.event==='decision'"> · Agent summary · </span>{{entry.detail.summary}} <code>{{entry.detail.transaction}}</code></li></ul>
      </ng-container>
    </section>`,
  styles: [`
    section {background:#fff; color:#15302a; border:1px solid #cbd9d1; border-radius:12px; padding:clamp(16px,3vw,32px); margin:20px 0}
    h2,h3 {margin:.3em 0 .7em} form {display:grid; gap:12px; margin:16px 0} label {display:block}
    textarea,select,input[type=number] {box-sizing:border-box; display:block; padding:8px; border:1px solid #8da49a; border-radius:4px}
    textarea {width:100%} .limits {display:flex; flex-wrap:wrap; gap:16px} button {justify-self:start; padding:8px 16px}
    table {width:100%; border-collapse:collapse} th,td {padding:.6em; text-align:left; border-bottom:1px solid #dee7e1}
    td span {color:#185132; background:#e1f4e8; border-radius:4px; padding:.25em .5em; white-space:nowrap}
    .scroll {overflow:auto} li {overflow-wrap:anywhere; margin:.35em 0}
  `]
})
export class P2pPanelComponent implements OnInit, OnDestroy {
  private base = 'http://localhost:3000/blockchain-api/trading';
  private options = {withCredentials: true};
  private subscriptions = new Subscription();
  private logRequest?: Subscription;
  private tradeRequest?: Subscription;
  private policyRequest?: Subscription;
  private rosterRequest?: Subscription;
  nodes: Point[] = [];
  selected?: number;
  get currentPoint(){return this.nodes.find(n=>n.id===this.selected);}
  get marketReady(){return !!this.currentPoint?.marketDeployed;}
  policy = initialPolicy();
  trades: Trade[] = [];
  logs: AgentLog[] = [];
  nodesReady = false; policyReady = false; tradeReady = false; logsReady = false; saving = false;
  policyStatus = ''; tradeError = ''; logError = '';
  constructor(private http: HttpClient) {}

  private loadPoints() {
    if (this.rosterRequest && !this.rosterRequest.closed) return;
    this.rosterRequest = this.http.get<Point[]>(this.base+'/nodes',this.options).subscribe({
      next: rows => {
        this.nodes = rows; this.nodesReady = true;
        this.selected = rows.find(row=>row.id === this.selected)?.id ?? rows[0]?.id;
        this.selectPoint();
      },
      error: e => this.policyStatus = e.error?.error || 'Could not load assigned nodes.'
    });
  }
  ngOnInit() {
    this.loadPoints();
    this.subscriptions.add(timer(0,5000).subscribe(() => {
      if (this.nodesReady && (!this.selected || this.marketReady) && (!this.tradeRequest || this.tradeRequest.closed)) {
        this.tradeRequest = this.http.get<{trades:Trade[]}>(this.base+'/trades').subscribe({
          next: page => { this.trades = page.trades; this.tradeReady = true; this.tradeError = ''; },
          error: e => this.tradeError = e.error?.error || 'Could not refresh trades.'
        });
      }
      this.refreshLogs();
    }));
  }
  selectPoint() {
    this.logRequest?.unsubscribe(); this.policyRequest?.unsubscribe();
    this.logs = []; this.policy = initialPolicy(); this.policyReady = this.logsReady = false;
    this.policyStatus = this.logError = '';
    if (!this.selected || !this.marketReady) return;
    this.policyRequest = this.http.get<Policy|null>(this.base+'/nodes/'+this.selected+'/policy',this.options).subscribe({
      next: p => { this.policy = p || initialPolicy(); this.policyReady = true; },
      error: e => this.policyStatus = e.error?.error || 'Could not load policy.'
    });
    this.refreshLogs();
  }
  refreshLogs() {
    if (!this.selected || !this.marketReady || (this.logRequest && !this.logRequest.closed)) return;
    this.logRequest = this.http.get<AgentLog[]>(this.base+'/nodes/'+this.selected+'/logs',this.options).subscribe({
      next: logs => { this.logs = logs; this.logsReady = true; this.logError = ''; },
      error: e => {
        if (e.status === 404) this.loadPoints();
        else this.logError = e.error?.error || 'Could not refresh decisions.';
      }
    });
  }
  save() {
    this.saving = true;
    this.subscriptions.add(this.http.put(this.base+'/nodes/'+this.selected+'/policy',this.policy,this.options).subscribe({
      next: () => { this.policyStatus = 'Trading policy saved.'; this.saving = false; },
      error: e => { this.policyStatus = e.error?.error || 'Save failed.'; this.saving = false; }
    }));
  }
  ngOnDestroy() {
    this.subscriptions.unsubscribe(); this.rosterRequest?.unsubscribe(); this.logRequest?.unsubscribe(); this.policyRequest?.unsubscribe(); this.tradeRequest?.unsubscribe();
  }
}
