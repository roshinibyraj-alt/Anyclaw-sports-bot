'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const { PerpsGridBot, STRATEGY } = require('../perps-grid-bot');
const { PerpsPaperStore } = require('../perps-paper-store');
const { executePending, normalizeBook } = require('../perps-grid-execution');
const startServer = require('../server');
const { startApplication } = require('../index');
const vm = require('node:vm');
const START = 1800000000000;
function near(a,b,t=.01){assert.ok(Math.abs(a-b)<=t,`${a} != ${b}`);}
function fixture() {
  let now=START+10000;
  const prices={6:100,7:200},depth={6:1000,7:1000};
  const options={rate:0,makerRate:null,takerRate:null,funding:0,stale:false,bookAge:0};
  const calls=[];
  const api={
    async instruments(){calls.push('instruments');return [6,7].map(id=>({
      instrument_id:id,symbol:id===6?'BTC-USD':'ETH-USD',quantity_decimals:id===6?5:4,
      category:'crypto',max_leverage:50,min_notional:'10',liquidation_fee:'0.01',risk_tiers:[{lower_bound:'0',max_leverage:50}],
    }));},
    async fees(){calls.push('fees');return{fee_schedule:[{instrument_type:'perpetual',category:'crypto',
      tiers:[{min_volume_30d:0,taker_fee_rate:options.takerRate??options.rate,
        maker_fee_rate:options.makerRate??options.rate}]}]};},
    async tickers(){calls.push('tickers');return[6,7].map(id=>({instrument_id:id,mark_price:String(prices[id]),
      timestamp:now-(options.stale?20000:0),funding_rate:String(options.funding),
      next_funding:Math.floor(now/3600000)*3600000+3600000}));},
    async book(id){calls.push('book');return{instrument_id:id,timestamp:now-options.bookAge,
      bids:[[String(prices[id]-.01),String(depth[id])]],asks:[[String(prices[id]+.01),String(depth[id])]]};},
  };
  const bot=new PerpsGridBot({api,clock:()=>now});
  return{bot,api,prices,depth,options,calls,get now(){return now;},advance(ms=1000){now+=ms;},
    async cycle(){now+=1000;await bot.tick();},
    async open(){await bot.initialize();await bot.tick();now+=1000;await bot.tick();return bot.state.legs;}};
}
test('opens only BTC long and ETH short using fixed 30/20 units and exactly 10×',async()=>{
  const f=fixture(),[btc,eth]=await f.open(),a=f.bot.account();
  assert.equal(STRATEGY.leverage,10);assert.equal(a.startingCapital,5000);
  assert.equal(btc.direction,'LONG');assert.equal(eth.direction,'SHORT');
  near(btc.quantity*btc.entryPrice,15000,.002);near(eth.quantity*eth.entryPrice,10000,.03);
  near(a.initialMargin,2500,.3);assert.ok(a.freeMargin>2498);
  assert.ok(btc.initialized&&eth.initialized);assert.ok(btc.originalEntry>100&&eth.originalEntry<200);
  assert.equal(STRATEGY.stepPercent,.3);assert.equal(STRATEGY.preArmFraction,.5);
  assert.equal(STRATEGY.targetProfitPercent,1);
  assert.equal(f.bot.state.cycle.phase,'active');near(f.bot.state.cycle.unitValue,50);
  assert.deepEqual([...new Set(f.calls)].sort(),['book','fees','instruments','tickers']);
  assert.equal(f.bot.snapshot().source,undefined);
});
test('open and adjustment orders wait at least 500ms and require later non-stale books',async()=>{
  const f=fixture();await f.bot.initialize();await f.bot.tick();
  assert.equal(f.bot.state.trades.length,0);await f.bot.tick();assert.equal(f.bot.state.trades.length,0);
  f.advance(1000);f.options.bookAge=20000;await f.bot.tick();
  assert.equal(f.bot.state.trades.length,0);assert.equal(f.bot.state.status,'waiting');
  f.options.bookAge=0;await f.bot.tick();assert.ok(f.bot.state.trades.length>=2);
});
test('BTC grid reduction arms a 0.30% post-only limit and records maker fees',async()=>{
  const f=fixture();f.options.takerRate=.001;f.options.makerRate=.0002;
  const [btc]=await f.open(),original=btc.originalEntry,before=btc.quantity;
  f.prices[6]=original*1.0015;await f.cycle();
  const p=structuredClone(btc.pending);
  assert.equal(p.kind,'REDUCE');assert.equal(p.orderType,'POST_ONLY_LIMIT');assert.equal(p.level,1);
  near(p.limitPrice,original*1.003,.00001);near(p.unitValue,f.bot.account().equity/100);
  assert.equal(btc.levels['1'].status,'PENDING');
  f.prices[6]=original*1.0025;await f.cycle();
  assert.ok(btc.pending.placedAt);assert.equal(btc.levels['1'].status,'RESTING');
  assert.equal(f.bot.state.trades.filter(t=>t.action==='REDUCE').length,0);
  f.prices[6]=original*1.0032;await f.cycle();
  const trade=f.bot.state.trades.find(t=>t.action==='REDUCE');
  assert.equal(trade.side,'SELL');assert.equal(trade.liquidity,'MAKER');
  assert.equal(trade.positionDirection,'LONG');assert.equal(trade.positionEffect,'REDUCE');
  assert.equal(trade.fillStatus,'FULL_FILL');assert.ok(btc.quantity<before);
  near(trade.price,f.prices[6]-.01);near(trade.limitPrice,p.limitPrice);
  near(trade.fee,trade.notional*.0002,.000001);assert.equal(btc.levels['1'].status,'DONE');
});
test('ETH short uses a buy limit to reduce and a sell limit to add',async()=>{
  const f=fixture(),[,eth]=await f.open(),anchor=eth.originalEntry;
  f.prices[7]=anchor*.9985;await f.cycle();
  assert.equal(eth.pending.kind,'REDUCE');assert.equal(eth.pending.orderType,'POST_ONLY_LIMIT');
  f.prices[7]=anchor*.9975;await f.cycle();assert.ok(eth.pending.placedAt);
  f.prices[7]=anchor*.9965;await f.cycle();
  const reduce=f.bot.state.trades.find(t=>t.action==='REDUCE');
  assert.equal(reduce.side,'BUY');assert.equal(reduce.positionDirection,'SHORT');
  assert.equal(reduce.positionEffect,'REDUCE');assert.equal(reduce.liquidity,'MAKER');
  f.prices[7]=anchor*1.0015;await f.cycle();
  assert.equal(eth.pending.kind,'ADD');assert.equal(eth.pending.orderType,'POST_ONLY_LIMIT');
  f.prices[7]=anchor*1.0025;await f.cycle();assert.ok(eth.pending.placedAt);
  f.prices[7]=anchor*1.0032;await f.cycle();
  const add=f.bot.state.trades.find(t=>t.action==='ADD');
  assert.equal(add.side,'SELL');assert.equal(add.positionDirection,'SHORT');
  assert.equal(add.positionEffect,'ADD');assert.equal(add.liquidity,'MAKER');
  assert.equal(eth.originalEntry,anchor);assert.notEqual(eth.entryPrice,anchor);
});
test('original anchor is fixed and a fully used level does not repeat',async()=>{
  const f=fixture(),[btc]=await f.open(),anchor=btc.originalEntry;
  f.prices[6]=anchor*.9985;await f.cycle();
  f.prices[6]=anchor*.9975;await f.cycle();
  f.prices[6]=anchor*.9965;await f.cycle();
  const count=f.bot.state.trades.length,qty=btc.quantity;
  for(const price of [anchor*.9985,anchor,anchor*.9985,anchor*.9985]){f.prices[6]=price;await f.cycle();}
  assert.equal(f.bot.state.trades.length,count);near(btc.quantity,qty,.000001);
  assert.equal(btc.originalEntry,anchor);assert.equal(btc.levels['-1'].status,'DONE');
  assert.equal(btc.pending,null);
});
test('BTC 60000 and ETH 1650 add only at successive adverse original-anchor levels',async()=>{
  const f=fixture();f.prices[6]=59999.99;f.prices[7]=1650.01;
  const [btc,eth]=await f.open();
  near(btc.originalEntry,60000,.000001);near(eth.originalEntry,1650,.000001);
  near(f.bot.levelPrice(btc,-1),59820,.000001);
  near(f.bot.levelPrice(btc,-2),59640,.000001);
  near(f.bot.levelPrice(eth,-1),1654.95,.000001);
  near(f.bot.levelPrice(eth,-2),1659.9,.000001);
  for(const level of [1,2]){
    for(const offset of [.0015,.0025,.002999]){
      f.prices[6]=60000*(1-(level-1)*.003-offset);
      f.prices[7]=1650*(1+(level-1)*.003+offset);
      await f.cycle();
      assert.equal(f.bot.state.trades.filter(t=>t.action==='ADD').length,(level-1)*2);
    }
    f.prices[6]=60000*(1-level*.003-.0002);
    f.prices[7]=1650*(1+level*.003+.0002);
    await f.cycle();
    assert.equal(f.bot.state.trades.filter(t=>t.action==='ADD').length,level*2);
    assert.equal(btc.levels[String(-level)].status,'DONE');
    assert.equal(eth.levels[String(-level)].status,'DONE');
    near(btc.originalEntry,60000,.000001);near(eth.originalEntry,1650,.000001);
  }
  assert.notEqual(btc.entryPrice,btc.originalEntry);
  assert.notEqual(eth.entryPrice,eth.originalEntry);
  for(const trade of f.bot.state.trades.filter(t=>t.action==='ADD')){
    assert.ok(trade.symbol==='BTC'?trade.price<60000:trade.price>1650);
  }
});
test('a favourable-side pullback never adds or moves the anchor on either leg',async()=>{
  const f=fixture(),[btc,eth]=await f.open();
  const anchors=[btc.originalEntry,eth.originalEntry];
  f.bot.state.cycle.startEquity=20000;
  for(const favourable of [.009,.006,.003,.001,0]){
    f.prices[6]=anchors[0]*(1+favourable);
    f.prices[7]=anchors[1]*(1-favourable);
    await f.cycle();
    assert.equal(f.bot.state.trades.filter(t=>t.action==='ADD').length,0);
    assert.ok(f.bot.state.legs.every(l=>l.pending?.kind!=='ADD'));
    assert.deepEqual(f.bot.state.legs.map(l=>l.originalEntry),anchors);
  }
});
test('wrong-side grid requests and tampered limits fail closed',async()=>{
  const f=fixture(),legs=await f.open();
  for(const leg of legs){
    for(const [kind,level] of [['ADD',1],['REDUCE',-1],['ADD',0],['ADD',null],['ADD',-.5]]){
      assert.equal(f.bot.queue(leg,kind,level),false);assert.equal(leg.pending,null);
    }
  }
  const btc=legs[0];
  assert.equal(f.bot.queue(btc,'ADD',-1),true);
  btc.pending.limitPrice=btc.originalEntry*1.003;
  f.advance();
  await assert.rejects(()=>executePending(f.bot,btc),/fixed-anchor action level/);
  assert.equal(f.bot.state.trades.filter(t=>t.action==='ADD').length,0);
});
test('a gap past a grid limit never falls back to a taker fill',async()=>{
  const f=fixture(),[btc]=await f.open(),anchor=btc.originalEntry;
  f.bot.state.cycle.startEquity=20000;
  f.prices[6]=anchor*1.008;await f.cycle();
  assert.equal(btc.pending.kind,'REDUCE');assert.equal(btc.pending.level,1);
  await f.cycle();
  assert.equal(btc.pending.placedAt,null);assert.equal(btc.levels['1'].status,'PENDING');
  assert.equal(f.bot.state.trades.filter(t=>t.action==='REDUCE').length,0);
});
test('partial grid fills remain pending and block the next action until fully filled',async()=>{
  const f=fixture(),[btc]=await f.open(),anchor=btc.originalEntry;
  f.prices[6]=anchor*.9985;await f.cycle();
  assert.equal(btc.pending.kind,'ADD');
  f.prices[6]=anchor*.9975;await f.cycle();
  assert.ok(btc.pending.placedAt);
  f.depth[6]=.005;f.prices[6]=anchor*.9965;await f.cycle();
  assert.ok(btc.pending.filledQuantity>0);
  assert.ok(btc.pending.quantityRemaining>0);
  assert.equal(btc.levels['-1'].status,'RESTING');
  assert.equal(f.bot.state.trades[0].fillStatus,'PARTIAL_FILL');
  const partialCount=f.bot.state.trades.length;
  f.prices[6]=anchor*1.0015;await f.cycle();
  assert.equal(btc.pending.kind,'ADD');assert.equal(btc.pending.level,-1);
  assert.equal(f.bot.state.trades.length,partialCount);
  f.depth[6]=20;f.prices[6]=anchor*.9965;await f.cycle();
  assert.equal(btc.pending,null);
  assert.equal(btc.levels['-1'].status,'DONE');
  assert.equal(f.bot.state.trades[0].fillStatus,'FULL_FILL');
  assert.equal(f.bot.state.trades.filter(t=>t.level===-1).length,2);
});
test('insufficient margin skips an add without consuming its level; later margin permits retry',async()=>{
  const f=fixture(),[btc]=await f.open();
  f.prices[6]=btc.originalEntry*.9985;await f.bot.api.tickers().then(x=>f.bot.updateTickers(x));
  const a=f.bot.account();f.bot.state.account.cash-=a.freeMargin-20;
  f.bot.consider(btc);assert.equal(btc.pending,null);assert.equal(btc.levels['-1'],undefined);
  assert.match(btc.decision,/insufficient margin/);
  f.bot.state.account.cash+=300;f.bot.consider(btc);
  assert.equal(btc.pending.kind,'ADD');assert.equal(btc.pending.level,-1);
  assert.equal(btc.pending.orderType,'POST_ONLY_LIMIT');
});
test('a fully reduced side stays permanently closed and cannot reopen or flip',async()=>{
  const f=fixture(),[btc]=await f.open();
  f.bot.state.account.cash=1000000;f.bot.state.cycle.startEquity=1000000;f.prices[6]=btc.originalEntry*1.0015;
  await f.cycle();f.prices[6]=btc.originalEntry*1.0025;await f.cycle();
  f.prices[6]=btc.originalEntry*1.0032;await f.cycle();
  assert.equal(btc.quantity,0);assert.equal(btc.closedPermanently,true);
  const count=f.bot.state.trades.length;f.prices[6]=btc.originalEntry*.9;
  await f.cycle();await f.cycle();
  assert.equal(btc.pending,null);assert.equal(f.bot.state.trades.filter(t=>t.symbol==='BTC').length,2);
  assert.ok(f.bot.state.trades.length>=count);
});
test('fees reduce equity and dynamic unit sizing, without deducting leveraged notional from cash',async()=>{
  const f=fixture();f.options.rate=.0005;await f.open();
  const a=f.bot.account();near(a.fees,12.5,.001);near(a.cash,4987.5,.001);
  near(a.unitValue,a.equity/100,.000001);assert.ok(a.unitValue<50);
  near(a.cash,5000-a.fees);assert.ok(a.openNotional>12490);
});
test('cycle reset waits for net 1% after close fees, then compounds with fixed unit counts',async()=>{
  const f=fixture();f.options.rate=.0005;await f.open();
  const cycle=f.bot.state.cycle,start=cycle.startEquity;
  // Positive funding is part of cycle equity, but an apparent +$60 mark gain
  // is not enough when book slippage and the estimated close fees consume it.
  f.bot.state.account.cash+=75;f.bot.state.account.fundingPnl+=75;
  assert.ok(f.bot.account().cycleNetPnl>50);
  await f.bot.maybeBeginCycleReset();
  assert.equal(cycle.phase,'target_waiting');
  // With +$100 net funding, projected close value remains above the $50 target.
  f.bot.state.account.cash+=25;f.bot.state.account.fundingPnl+=25;
  await f.bot.maybeBeginCycleReset();
  assert.equal(cycle.phase,'closing');
  assert.ok(cycle.projectedNetPnl>=50);
  assert.ok(f.bot.state.legs.every(l=>l.pending?.kind==='CYCLE_CLOSE'));
  const oldAnchors=f.bot.state.legs.map(l=>l.originalEntry);
  await f.cycle();
  assert.equal(cycle.number,2);assert.equal(cycle.resetCount,1);
  assert.equal(cycle.phase,'reopening');
  near(cycle.startEquity,f.bot.state.account.cash,.000001);
  near(cycle.unitValue,cycle.startEquity/100,.000001);
  assert.equal(f.bot.state.trades.filter(t=>t.action==='CYCLE_CLOSE').length,2);
  assert.equal(f.bot.state.legs[0].pending.units,30);
  assert.equal(f.bot.state.legs[1].pending.units,20);
  near(f.bot.state.legs[0].pending.notionalRemaining,30*cycle.unitValue*10,.01);
  near(f.bot.state.legs[1].pending.notionalRemaining,20*cycle.unitValue*10,.01);
  f.prices[6]=101;f.prices[7]=201;
  await f.cycle();
  assert.equal(cycle.phase,'active');
  assert.ok(f.bot.state.legs.every(l=>!oldAnchors.includes(l.originalEntry)));
});
test('1% target cancels zero-fill grid orders and queues full portfolio exits',async()=>{
  const f=fixture(),[btc,eth]=await f.open();
  f.bot.queue(btc,'REDUCE',1);f.bot.queue(eth,'ADD',-1);
  f.bot.state.account.cash+=200;
  await f.bot.maybeBeginCycleReset();
  assert.equal(f.bot.state.cycle.phase,'closing');
  assert.equal(btc.levels['1'].status,'CANCELLED_FOR_RESET');
  assert.equal(eth.levels['-1'].status,'CANCELLED_FOR_RESET');
  assert.equal(f.bot.nextLevel(btc,1).level,1);
  assert.ok(f.bot.state.legs.every(l=>l.pending?.kind==='CYCLE_CLOSE'));
  assert.ok(f.bot.state.events.some(e=>e.type==='GRID_ORDER_CANCELLED_FOR_RESET'));
  const previousTrades=f.bot.state.trades.map(t=>t.id);
  await f.cycle();
  assert.equal(f.bot.state.cycle.resetCount,1);
  assert.equal(f.bot.state.cycle.phase,'reopening');
  assert.ok(f.bot.state.legs.every(l=>l.quantity===0&&l.pending?.kind==='OPEN'));
  assert.equal(f.bot.state.trades.filter(t=>t.action==='CYCLE_CLOSE').length,2);
  await f.cycle();
  assert.equal(f.bot.state.cycle.phase,'active');
  assert.ok(f.bot.state.legs.every(l=>l.quantity>0&&!l.pending));
  assert.ok(previousTrades.every(id=>f.bot.state.trades.some(t=>t.id===id)));
  near(f.bot.state.cycle.unitValue,f.bot.state.cycle.startEquity/100,.000001);
});
test('1% target cancels partial balances, closes actual holdings, and reopens without grid fills',async()=>{
  const f=fixture(),[btc]=await f.open(),anchor=btc.originalEntry;
  f.prices[6]=anchor*.9985;await f.cycle();
  f.prices[6]=anchor*.9975;await f.cycle();
  f.depth[6]=.005;f.prices[6]=anchor*.9965;await f.cycle();
  assert.ok(btc.pending.filledQuantity>0&&btc.pending.quantityRemaining>0);
  const held=btc.quantity,partialFilled=btc.pending.filledQuantity;
  const gridFills=f.bot.state.trades.filter(t=>t.action==='ADD').length;
  const previousTrades=f.bot.state.trades.map(t=>t.id);
  f.bot.state.account.cash+=200;
  f.depth[6]=1000;
  await f.cycle();
  assert.equal(f.bot.state.cycle.phase,'closing');
  assert.equal(btc.levels['-1'].status,'CANCELLED_FOR_RESET');
  assert.equal(btc.pending.kind,'CYCLE_CLOSE');
  near(btc.pending.quantityRemaining,held,.000001);
  assert.equal(f.bot.state.trades.filter(t=>t.action==='ADD').length,gridFills);
  assert.ok(f.bot.state.events.some(e=>e.type==='GRID_ORDER_CANCELLED_FOR_RESET'&&e.message.includes(String(partialFilled))));
  await f.cycle();
  assert.equal(f.bot.state.cycle.phase,'reopening');
  assert.ok(f.bot.state.legs.every(l=>l.quantity===0&&l.pending.kind==='OPEN'));
  const closed=f.bot.state.trades.filter(t=>t.action==='CYCLE_CLOSE'&&t.symbol==='BTC').reduce((n,t)=>n+t.quantity,0);
  near(closed,held,.000001);
  await f.cycle();
  assert.equal(f.bot.state.cycle.phase,'active');
  assert.equal(f.bot.state.cycle.resetCount,1);
  assert.ok(f.bot.state.legs.every(l=>l.quantity>0&&!l.pending));
  assert.ok(previousTrades.every(id=>f.bot.state.trades.some(t=>t.id===id)));
});
test('stale or missing marks pause all trading and create unknown equity rather than fake zero',async()=>{
  const f=fixture();await f.open();f.options.stale=true;f.advance(20000);await f.bot.tick();
  const s=f.bot.snapshot();assert.equal(s.account.equity,null);assert.equal(s.account.unitValue,null);
  assert.deepEqual(s.account.unpricedSymbols,['BTC','ETH']);assert.equal(s.legs[0].mark,null);
  assert.equal(s.status,'waiting');assert.equal(s.equityCurve.at(-1).equity,null);
});
test('partial execution consumes depth only once until visible replenishment',async()=>{
  const f=fixture();f.depth[6]=1;await f.bot.initialize();await f.bot.tick();await f.cycle();
  const btc=f.bot.state.legs[0];near(btc.quantity,1);assert.ok(btc.pending);
  await f.cycle();near(btc.quantity,1);
  f.depth[6]=2;await f.cycle();near(btc.quantity,2);
  assert.equal(btc.originalEntry,null);assert.equal(btc.initialized,false);
});
test('hourly funding is direction-aware, separately accounted and not charged twice',async()=>{
  const f=fixture();f.options.funding=.001;await f.open();
  const [btc,eth]=f.bot.state.legs,expected=-btc.quantity*f.prices[6]*.001+eth.quantity*f.prices[7]*.001;
  f.advance(3600000);await f.bot.tick();near(f.bot.state.account.fundingPnl,expected,.0001);
  await f.cycle();near(f.bot.state.account.fundingPnl,expected,.0001);
});
test('maintenance breach cancels strategy entries and unwinds only through depth-backed liquidation',async()=>{
  const f=fixture();await f.open();f.prices[6]=1;await f.cycle();
  assert.equal(f.bot.state.halted,true);assert.ok(f.bot.state.legs.every(l=>l.pending?.kind==='LIQUIDATE'));
  await f.cycle();assert.ok(f.bot.state.legs.every(l=>l.quantity===0&&l.closedPermanently));
  assert.equal(f.bot.state.status,'risk_halt');assert.ok(f.bot.state.trades.some(t=>t.action==='LIQUIDATE'&&t.fee>0));
});
test('freshness, instrument identity, bad depth and crossed books fail explicitly',()=>{
  const valid={instrument_id:6,timestamp:START,bids:[['99','1']],asks:[['100','1']]};
  assert.equal(normalizeBook(valid,6,START).asks[0].price,100);
  for(const patch of [{instrument_id:7},{timestamp:START+1},{timestamp:START-16000},
    {asks:[['100','NaN']]},{asks:[['100','1'],['100','2']]},{asks:[['98','1']]}])
    assert.throws(()=>normalizeBook({...valid,...patch},6,START));
});
test('restarts preserve cash, anchors and an armed post-only order without re-entry',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'perps-grid-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=new PerpsPaperStore(path.join(dir,'state.json')),f=fixture();f.bot.store=store;
  await f.open();const btc=f.bot.state.legs[0];
  f.prices[6]=btc.originalEntry*.9985;await f.cycle();
  f.prices[6]=btc.originalEntry*.9975;await f.cycle();
  f.prices[6]=btc.originalEntry*.9965;await f.cycle();
  f.prices[6]=btc.originalEntry*.9955;await f.cycle();assert.equal(btc.pending.level,-2);
  const restored=new PerpsGridBot({api:f.api,store,clock:()=>f.now});
  await restored.initialize();assert.equal(restored.state.legs[0].pending.level,-2);
  assert.equal(restored.state.legs[0].pending.orderType,'POST_ONLY_LIMIT');
  assert.equal(restored.state.legs[0].originalEntry,btc.originalEntry);
  assert.equal(restored.state.legs[0].levels['-1'].status,'DONE');
  near(restored.account().cash,f.bot.account().cash,.000001);
  f.advance();await restored.tick();assert.equal(restored.state.legs[0].levels['-2'].status,'RESTING');
  f.prices[6]=btc.originalEntry*.9935;f.advance();await restored.tick();
  assert.equal(restored.state.legs[0].levels['-2'].status,'DONE');
  assert.equal(restored.state.trades.filter(x=>x.action==='OPEN').length,2);
  const bad=structuredClone(restored.state);bad.account.cash+=1;
  assert.throws(()=>restored.validate(bad),/reconciliation/);
});
test('requested fixed-anchor history reset archives the exact ledger once and survives restart',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'perps-anchor-reset-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=new PerpsPaperStore(path.join(dir,'state.json')),f=fixture();
  await f.open();
  const prior=structuredClone(f.bot.state);delete prior.historyResetRequestId;
  await store.save(prior);const before=await fs.readFile(store.filePath,'utf8');
  const reset=new PerpsGridBot({api:f.api,store,clock:()=>f.now});
  await reset.initialize();
  assert.equal(reset.state.account.cash,5000);
  assert.equal(reset.state.trades.length,0);
  assert.ok(reset.state.legs.every(l=>l.quantity===0&&l.originalEntry===null));
  assert.equal(reset.state.historyReset.previousTradeCount,prior.trades.length);
  assert.equal(reset.state.historyReset.archived,true);
  const archives=(await fs.readdir(dir)).filter(n=>n.includes('.archive-'));
  assert.equal(archives.length,1);
  assert.equal(await fs.readFile(path.join(dir,archives[0]),'utf8'),before);
  await reset.tick();f.advance();await reset.tick();
  const count=reset.state.trades.length;assert.ok(count>0);
  const restored=new PerpsGridBot({api:f.api,store,clock:()=>f.now});
  await restored.initialize();
  assert.equal(restored.state.trades.length,count);
  assert.equal((await fs.readdir(dir)).filter(n=>n.includes('.archive-')).length,1);
});
test('archive failure prevents the requested reset from overwriting prior history',async()=>{
  const f=fixture();await f.open();
  const prior=structuredClone(f.bot.state);delete prior.historyResetRequestId;
  let writes=0;
  const store={load:async()=>prior,archive:async()=>{throw new Error('archive unavailable');},save:async()=>{writes++;}};
  const reset=new PerpsGridBot({api:f.api,store,clock:()=>f.now});
  await assert.rejects(()=>reset.initialize(),/archive unavailable/);
  assert.equal(writes,0);
});
test('migrates the live 0.20% ledger without resetting positions, fills or cycle equity',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'perps-grid-migrate-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=new PerpsPaperStore(path.join(dir,'state.json')),f=fixture();
  const [btc,eth]=await f.open();
  const legacy=structuredClone(f.bot.state);
  legacy.strategyId='independent-btc-eth-compound-grid-v2';
  delete legacy.gridModelVersion;
  legacy.legs[0].levels['1']={level:1,price:btc.originalEntry*1.002,action:'REDUCE',status:'DONE',at:f.now,filledNotional:1000};
  legacy.legs[1].levels['-1']={level:-1,price:eth.originalEntry*1.002,action:'ADD',status:'DONE',at:f.now,filledNotional:1000};
  const originalCash=legacy.account.cash,originalTrades=legacy.trades.length;
  const originalQuantities=legacy.legs.map(l=>l.quantity),originalCycle=legacy.cycle.startEquity;
  await store.save(legacy);
  const migrated=new PerpsGridBot({api:f.api,store,clock:()=>f.now});
  await migrated.initialize();
  assert.equal(migrated.state.strategyId,STRATEGY.id);
  assert.equal(migrated.state.gridModelVersion,2);
  assert.equal(migrated.state.account.cash,originalCash);
  assert.equal(migrated.state.trades.length,originalTrades);
  assert.deepEqual(migrated.state.legs.map(l=>l.quantity),originalQuantities);
  assert.equal(migrated.state.cycle.startEquity,originalCycle);
  assert.deepEqual(migrated.state.legs.map(l=>Object.keys(l.levels)),[[],[]]);
  assert.deepEqual(migrated.state.legs.map(l=>l.legacyLevels[0].status),['LEGACY','LEGACY']);
});
test('persistence failure blocks further trading until the ledger can be saved',async()=>{
  const f=fixture();await f.open();let failing=true;
  f.bot.store={save:async()=>{if(failing)throw Error('disk unavailable');}};
  await f.cycle();assert.equal(f.bot.state.status,'persistence_error');
  const count=f.bot.state.trades.length;f.prices[6]=f.bot.state.legs[0].originalEntry*.995;
  await f.cycle();assert.equal(f.bot.state.trades.length,count);assert.equal(f.bot.state.legs[0].pending,null);
  failing=false;await f.cycle();assert.equal(f.bot.state.legs[0].pending.kind,'ADD');
});
