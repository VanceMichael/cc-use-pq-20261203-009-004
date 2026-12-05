import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desk } from './server.js';
import type { Role } from '../model.js';

const home=await mkdtemp(join(tmpdir(),'winter-desk-'));
const day=Date.parse('2026-12-17T01:00:00Z')/60000;
let now=day;
const server=desk(join(home,'desk.sqlite3'),{now:()=>now});
try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    const base='http://127.0.0.1:'+address.port;
    let key=0;
    const use=async (path:string,body?:unknown,role:Role='office')=>{
        const response=await fetch(base+path,{
            method:body===undefined?'GET':'POST',
            headers:{
                'x-desk-actor':role==='coach'?'coach-li':role,
                'x-desk-role':role,
                'content-type':'application/json',
                'idempotency-key':'demo-'+ ++key,
            },
            body:body===undefined?undefined:JSON.stringify(body),
        });
        const result=await response.json();
        assert.equal(response.status,200,JSON.stringify(result));
        return result.result;
    };
    await use('/venues',{id:'hillside',name:'山麓练习场',limit:12});
    await use('/coaches',{id:'coach-li',highest:'independent',endorsements:['ski'],
        availability:[{from:day,to:day+600}]});
    await use('/learners',{id:'lin',name:'小林',birth:'1994-07-08'});
    await use('/products',{id:'ski-intro',expected:0,track:'ski',minimumAge:8,minimumLevel:'first',
        stageLabels:['器具认识','基础练习'],stageWeights:[3000,7000],seatMaximum:8,perCoach:4,
        cashPrice:25000,packUnits:10,holdMinutes:20,lateMinutes:30,lateBps:1000,noShowBps:2500});
    const scheduled=await use('/lessons',{id:'lesson',product:'ski-intro',venue:'hillside',
        start:day+60,end:day+120,coaches:['coach-li'],seatCount:4});
    assert.equal(scheduled.status,'open');
    await use('/packs',{id:'winter-a',learner:'lin',track:'ski',boughtAt:day,until:day+2500,
        units:30,unitPrice:2000},'finance');
    await use('/bookings',{id:'seat',lesson:'lesson',learner:'lin',pack:'winter-a'});
    await use('/bookings/seat/confirm',{expected:1});
    const reserved=await use('/packs/winter-a');
    assert.equal(reserved.balance.held,10);
    now=day+60;
    const roster=await use('/lessons/lesson/roster');
    const opened=await use('/field/lessons/lesson/open',{expected:roster.revision},'coach');
    await use('/field/bookings/seat/checkin',{expected:1},'coach');
    now=day+82;
    await use('/field/bookings/seat/stages',{stage:0,expected:2,units:10000,at:now,note:'完成器具认识'},'coach');
    await use('/field/bookings/seat/resolve',{expected:3,kind:'interrupted',reason:'天气变化，后续活动中断'},'coach');
    now=day+120;
    const settled=await use('/field/lessons/lesson/close',{expected:opened.lesson.rosterRevision},'coach');
    assert.equal(settled.invoices[0].units,3);
    const pack=await use('/packs/winter-a');
    assert.equal(pack.balance.available,27);
    assert.equal(pack.balance.held,0);
    const reconcile=await use('/finance/reconcile',undefined,'finance');
    assert.equal(reconcile.ok,true);

    // 团体订单：团主一次购买两份承诺，先占位、成员认领，再随班完成一份。
    await use('/learners',{id:'meng',name:'团员小孟',birth:'1996-02-11'});
    await use('/lessons',{id:'group-lesson',product:'ski-intro',venue:'hillside',
        start:day+180,end:day+240,coaches:['coach-li'],seatCount:3});
    const group=await use('/group-orders',{id:'team',organizer:'lin',product:'ski-intro',
        shareCount:2,unitPrice:2000,reclaimAt:day+170,until:day+2500},'finance');
    assert.equal(group.shareCount,2);
    await use('/group-orders/team/payments',{id:'team-pay',amount:2*2000*10,at:now},'finance');
    await use('/group-orders/team/shares/team-s1/holds',
        {booking:'team-seat',lesson:'group-lesson',learner:'meng'});
    await use('/group-bookings/team-seat/claim',{expected:1});
    now=day+180;
    const groupRoster=await use('/lessons/group-lesson/roster');
    const groupOpen=await use('/field/lessons/group-lesson/open',
        {expected:groupRoster.revision},'coach');
    await use('/field/bookings/team-seat/checkin',{expected:1},'coach');
    now=day+205;
    await use('/field/bookings/team-seat/stages',{stage:0,expected:2,units:10000,at:now,note:'团课第一阶段'},'coach');
    await use('/field/bookings/team-seat/stages',{stage:1,expected:3,units:10000,at:now,note:'团课第二阶段'},'coach');
    await use('/field/bookings/team-seat/resolve',{expected:4,kind:'taught',reason:'团体学员完成整课'},'coach');
    now=day+240;
    const groupClose=await use('/field/lessons/group-lesson/close',
        {expected:groupOpen.lesson.rosterRevision},'coach');
    assert.equal(groupClose.invoices[0].cash,0);
    assert.equal(groupClose.invoices[0].units,10);
    const team=await use('/group-orders/team');
    assert.equal(team.totals.performed,1);
    assert.equal(team.totals.available,1);
    const finalCheck=await use('/finance/reconcile',undefined,'finance');
    assert.equal(finalCheck.ok,true);
    assert.equal(finalCheck.groupCashCollected,2*2000*10);
    console.log(JSON.stringify({lesson:settled.lesson.id,invoice:settled.invoices[0],pack:pack.balance,
        groupOrder:team.order.id,groupTotals:team.totals},null,2));
} finally {
    server.closeAllConnections();
    await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    await rm(home,{recursive:true,force:true});
}
