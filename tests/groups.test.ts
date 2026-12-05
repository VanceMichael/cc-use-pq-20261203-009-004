import assert from 'node:assert/strict';
import test from 'node:test';
import { classEnd, classStart, day, fixture, slot } from './support.js';

const secondSlot = { ...slot, id: 'two', venue: 'south', coaches: ['song'], seatCount: 4 };

test('团体课包只记为可分发承诺，占位时学位与课时同步真实扣减', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', { ...slot, seatCount: 4 });
    const order = await app.command('/group-orders', {
        id: 'g1', organizer: 'a', product: 'ski', shareCount: 3, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    assert.equal(order.shareCount, 3);
    assert.equal(order.unitsPerShare, 20);
    // 整笔课包不是联系人本人的个人课时。
    const personal = await app.query('/learners/a/itinerary');
    assert.deepEqual(personal.groupShares, []);
    const balance = await app.query('/group-orders/g1');
    assert.equal(balance.totals.distributable, 3);
    assert.equal(balance.cash.total, 48000);
    // 团主把第一份承诺放到班次占位。
    const placed = await app.command('/group-orders/g1/shares/g1-s1/holds', {
        booking: 'gh1', lesson: 'one', learner: 'b',
    });
    assert.equal(placed.booking.status, 'held');
    assert.equal(placed.share.status, 'assigned');
    const roster = await app.query('/lessons/one/roster');
    assert.equal(roster.holding.length, 1);
    assert.equal(roster.holding[0].source, 'group');
    assert.equal(roster.holding[0].share, 'g1-s1');
    assert.equal(roster.vacant, 3);
    const after = await app.query('/group-orders/g1');
    assert.equal(after.totals.available, 2);
    assert.equal(after.totals.assigned, 1);
    // 已分配的份额不能再次分发。
    const duplicate = await app.request('/group-orders/g1/shares/g1-s1/holds', {
        booking: 'gh-x', lesson: 'one', learner: 'c',
    }, { expected: 409 });
    assert.equal(duplicate.code, 'share_taken');
});

test('成员认领后承诺固定给本人与原课次，团主只能调整未领部分', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', { ...slot, seatCount: 4 });
    await app.command('/group-orders', {
        id: 'g2', organizer: 'a', product: 'ski', shareCount: 2, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    await app.command('/group-orders/g2/shares/g2-s1/holds', { booking: 'gh1', lesson: 'one', learner: 'b' });
    await app.command('/group-orders/g2/shares/g2-s2/holds', { booking: 'gh2', lesson: 'one', learner: 'c' });
    // 团主先调整未认领的候选学员。
    const moved = await app.command('/group-bookings/gh2/reassign', { expected: 1, learner: 'a' });
    assert.equal(moved.booking.learner, 'a');
    assert.equal(moved.share.learner, 'a');
    // 成员 b 自己认领。
    const claimed = await app.command('/group-bookings/gh1/claim', { expected: 1 });
    assert.equal(claimed.booking.status, 'enrolled');
    assert.equal(claimed.share.status, 'claimed');
    // 已认领承诺不能再被团主改人或释放。
    const locked = await app.request('/group-bookings/gh1/reassign', { expected: 2, learner: 'c' }, { expected: 409 });
    assert.equal(locked.code, 'share_locked');
    const cannotRelease = await app.request('/group-bookings/gh1/release', { expected: 2 }, { expected: 409 });
    assert.equal(cannotRelease.code, 'share_locked');
    // 团体名额走团体认领，通用确认被拒绝。
    const wrongRoute = await app.request('/bookings/gh1/confirm', { expected: 2 }, { expected: 422 });
    assert.equal(wrongRoute.code, 'group_claim_route');
    const itinerary = await app.query('/learners/b/itinerary');
    assert.equal(itinerary.groupShares[0].status, 'claimed');
    assert.equal(itinerary.calendar[0].method, 'group');
});

test('团主改人与成员认领并发时同一占位不会同时付给两人', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', { ...slot, seatCount: 4 });
    await app.command('/group-orders', {
        id: 'g3', organizer: 'a', product: 'ski', shareCount: 1, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    await app.command('/group-orders/g3/shares/g3-s1/holds', { booking: 'gh', lesson: 'one', learner: 'b' });
    const other = await app.fork();
    const results = await Promise.all([
        app.request('/group-bookings/gh/claim', { expected: 1 }, { key: 'claim' }),
        app.request('/group-bookings/gh/reassign', { expected: 1, learner: 'c' },
            { key: 'reassign' }, other.url),
    ]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const loser = results.find((r: { status: number }) => r.status === 409)!;
    assert.ok(['revision', 'share_locked'].includes(loser.code));
    const share = (await app.query('/group-orders/g3')).shares.find((s: { id: string }) => s.id === 'g3-s1');
    const booking = (await app.query('/bookings/gh')).booking;
    // 只有一名学员最终持有该承诺。
    assert.equal(share.learner, booking.learner);
});

test('成员退出后同一学位与课时按原约定回给团主，可再次分发且不重复计额', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', { ...slot, seatCount: 4 });
    await app.command('/group-orders', {
        id: 'g4', organizer: 'a', product: 'ski', shareCount: 1, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    await app.command('/group-orders/g4/shares/g4-s1/holds', { booking: 'gh', lesson: 'one', learner: 'b' });
    await app.command('/group-bookings/gh/claim', { expected: 1 });
    const before = await app.query('/lessons/one/roster');
    assert.equal(before.vacant, 3);
    const out = await app.command('/bookings/gh/withdraw', { expected: 2, reason: '行程冲突' });
    assert.equal(out.invoice, undefined);
    const share = (await app.query('/group-orders/g4')).shares.find((s: { id: string }) => s.id === 'g4-s1');
    assert.equal(share.status, 'available');
    assert.equal(share.learner, undefined);
    assert.equal(share.booking, undefined);
    const roster = await app.query('/lessons/one/roster');
    assert.equal(roster.vacant, 4);
    // 同一份份额重新占位，没有产生第二份可分发余额。
    const again = await app.command('/group-orders/g4/shares/g4-s1/holds', { booking: 'gh2', lesson: 'one', learner: 'c' });
    assert.equal(again.share.status, 'assigned');
    const balance = await app.query('/group-orders/g4');
    assert.equal(balance.totals.shares, 1);
    assert.equal(balance.totals.assigned, 1);
    assert.equal(balance.totals.available, 0);
});

test('个人课包确认的学位不属于团池，团体份额与个人余额互不挪用', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', { ...slot, seatCount: 4 });
    await app.sell('pack-b', 'b', 40);
    await app.command('/group-orders', {
        id: 'g5', organizer: 'a', product: 'ski', shareCount: 1, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    // b 满足课型条件，但用自己的个人课包过确认。
    await app.enroll('personal', 'b', 'one', 'pack-b');
    const personalBooking = (await app.query('/bookings/personal')).booking;
    assert.equal(personalBooking.quote.method, 'pack');
    const pack = await app.query('/packs/pack-b');
    assert.equal(pack.balance.held, 20);
    // 团体份额仍是独立的一份，未被个人学位消耗。
    const balance = await app.query('/group-orders/g5');
    assert.equal(balance.totals.available, 1);
    await app.command('/group-orders/g5/shares/g5-s1/holds', { booking: 'gh', lesson: 'one', learner: 'c' });
    const roster = await app.query('/lessons/one/roster');
    assert.equal(roster.enrolled.length, 1);
    assert.equal(roster.holding.length, 1);
    assert.equal(roster.vacant, 2);
    // 个人课包余额不被团体占位影响。
    assert.equal((await app.query('/packs/pack-b')).balance.available, 20);
});

test('暂留到期自动归还团主，回收时间未确认部分由班组拿回并分清退款与留存', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', { ...slot, seatCount: 4 });
    await app.command('/lessons', { ...secondSlot, start: classStart + 400, end: classStart + 460 });
    await app.command('/group-orders', {
        id: 'g6', organizer: 'a', product: 'ski', shareCount: 3, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    const total = 3 * 800 * 20;
    await app.command('/group-orders/g6/payments', { id: 'gp', amount: total, at: day }, { role: 'finance' });
    // 一份已认领、一份暂留（到期）、一份从未分发。
    await app.command('/group-orders/g6/shares/g6-s1/holds', { booking: 'gh1', lesson: 'one', learner: 'b' });
    await app.command('/group-bookings/gh1/claim', { expected: 1 });
    await app.command('/group-orders/g6/shares/g6-s2/holds', { booking: 'gh2', lesson: 'one', learner: 'c' });
    app.setTime(classStart - 10);
    const flushed = await app.command('/maintenance/expire-holds', { lesson: 'one' });
    assert.deepEqual(flushed.released, ['gh2']);
    const expired = (await app.query('/group-orders/g6')).shares.find((s: { id: string }) => s.id === 'g6-s2');
    assert.equal(expired.status, 'available');
    // 回收：已认领的保留；剩余两份，一份退款、一份留作另一次认领。
    const order = await app.query('/group-orders/g6');
    const reclaim = await app.command('/group-orders/g6/reclaim', {
        expected: order.order.revision, disposition: 'refund', reason: '到期回收，退回团主',
        creditId: 'gc', payment: 'gp',
    }, { role: 'finance' });
    assert.deepEqual(reclaim.reclaimed.sort(), ['g6-s2', 'g6-s3']);
    assert.equal(reclaim.credit.amount, 2 * 800 * 20);
    const finalBalance = await app.query('/group-orders/g6');
    const byId = Object.fromEntries(finalBalance.shares.map((s: { id: string }) => [s.id, s]));
    assert.equal(byId['g6-s1'].status, 'claimed');
    assert.equal(byId['g6-s2'].status, 'refunded');
    assert.equal(byId['g6-s3'].status, 'refunded');
    // 退款后的份额不能再分发。
    const used = await app.request('/group-orders/g6/shares/g6-s2/holds', {
        booking: 'dead', lesson: 'two', learner: 'c',
    }, { expected: 409 });
    assert.equal(used.code, 'share_taken');
    assert.equal((await app.query('/finance/reconcile', 'finance')).ok, true);
});

test('回收选择留存时未确认份额在有效期内可继续用于另一课次认领', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', { ...slot, seatCount: 4 });
    await app.command('/lessons', { ...secondSlot, start: classStart + 400, end: classStart + 460 });
    await app.command('/group-orders', {
        id: 'g7', organizer: 'a', product: 'ski', shareCount: 2, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    await app.command('/group-orders/g7/payments', {
        id: 'gp', amount: 2 * 800 * 20, at: day,
    }, { role: 'finance' });
    await app.command('/group-orders/g7/shares/g7-s1/holds', { booking: 'gh1', lesson: 'one', learner: 'b' });
    await app.command('/group-bookings/gh1/claim', { expected: 1 });
    app.setTime(classStart - 10);
    const order = await app.query('/group-orders/g7');
    const reclaim = await app.command('/group-orders/g7/reclaim', {
        expected: order.order.revision, disposition: 'retain', reason: '留作下一班认领',
    }, { role: 'finance' });
    assert.deepEqual(reclaim.reclaimed, ['g7-s2']);
    assert.equal(reclaim.credit, undefined);
    const kept = (await app.query('/group-orders/g7')).shares.find((s: { id: string }) => s.id === 'g7-s2');
    assert.equal(kept.status, 'available');
    // 留存份额在另一个课次继续办理。
    const placed = await app.command('/group-orders/g7/shares/g7-s2/holds', { booking: 'gh2', lesson: 'two', learner: 'c' });
    assert.equal(placed.booking.lesson, 'two');
    await app.command('/group-bookings/gh2/claim', { expected: 1 });
    assert.equal((await app.query('/finance/reconcile', 'finance')).ok, true);
});

test('现场按实际授课给团体份额扣课时，不出现金账且份额转为已履约', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', slot);
    await app.command('/group-orders', {
        id: 'g8', organizer: 'a', product: 'ski', shareCount: 2, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    await app.command('/group-orders/g8/payments', {
        id: 'gp', amount: 2 * 800 * 20, at: day,
    }, { role: 'finance' });
    // 一个团体学员、一个个人现金学员，同班一起办理。
    await app.command('/group-orders/g8/shares/g8-s1/holds', { booking: 'gh', lesson: 'one', learner: 'b' });
    await app.command('/group-bookings/gh/claim', { expected: 1 });
    await app.enroll('cash-seat', 'c');
    app.setTime(classStart);
    const opened = await app.openClass();
    await app.command('/field/bookings/gh/checkin', { expected: 1 }, { role: 'coach' });
    await app.command('/field/bookings/cash-seat/checkin', { expected: 1 }, { role: 'coach' });
    app.setTime(classStart + 30);
    await app.stage('gh', 2, 0, 10000);
    await app.stage('cash-seat', 2, 0, 10000);
    app.setTime(classStart + 45);
    await app.stage('gh', 3, 1, 10000);
    await app.stage('cash-seat', 3, 1, 10000);
    app.setTime(classEnd - 2);
    await app.stage('gh', 4, 2, 10000);
    await app.stage('cash-seat', 4, 2, 10000);
    app.setTime(classEnd);
    await app.resolve('gh', 5, 'taught');
    await app.resolve('cash-seat', 5, 'taught');
    const closed = await app.command('/field/lessons/one/close',
        { expected: opened.lesson.rosterRevision }, { role: 'coach' });
    const groupInvoice = closed.invoices.find((i: { booking: string }) => i.booking === 'gh')!;
    const cashInvoice = closed.invoices.find((i: { booking: string }) => i.booking === 'cash-seat')!;
    assert.equal(groupInvoice.cash, 0);
    assert.equal(groupInvoice.units, 20);
    assert.equal(cashInvoice.cash, 20000);
    assert.equal(cashInvoice.units, 0);
    const share = (await app.query('/group-orders/g8')).shares.find((s: { id: string }) => s.id === 'g8-s1');
    assert.equal(share.status, 'performed');
    // 已履约份额不能再分发，也不能再退余额。
    const reuse = await app.request('/group-orders/g8/shares/g8-s1/holds', {
        booking: 'again', lesson: 'one', learner: 'b',
    }, { expected: 409 });
    assert.equal(reuse.code, 'share_taken');
    const reconcile = await app.query('/finance/reconcile', 'finance');
    assert.equal(reconcile.ok, true);
    assert.equal(reconcile.groupCashCollected, 2 * 800 * 20);
});

test('缩班释放与班组停班把未履约团体份额归还团主，已履约份额不受影响', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', { ...slot, seatCount: 2 });
    await app.command('/group-orders', {
        id: 'g9', organizer: 'a', product: 'ski', shareCount: 2, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    await app.command('/group-orders/g9/shares/g9-s1/holds', { booking: 'gh1', lesson: 'one', learner: 'b' });
    await app.command('/group-orders/g9/shares/g9-s2/holds', { booking: 'gh2', lesson: 'one', learner: 'c' });
    const roster = await app.query('/lessons/one/roster');
    const shrunk = await app.command('/lessons/one/capacity', {
        expected: roster.revision, seats: 1, released: ['gh2'],
    });
    assert.deepEqual(shrunk.released, ['gh2']);
    const returned = (await app.query('/group-orders/g9')).shares.find((s: { id: string }) => s.id === 'g9-s2');
    assert.equal(returned.status, 'available');
    assert.equal((await app.query('/bookings/gh2')).booking.status, 'bumped');
    // 已认领的一份在停班时也归还团主，且不产生团体账单。
    await app.command('/group-bookings/gh1/claim', { expected: 1 });
    const beforeCancel = await app.query('/lessons/one/roster');
    const cancelled = await app.command('/lessons/one/cancel', {
        expected: beforeCancel.revision, reason: '场地临时关闭',
    });
    assert.deepEqual(cancelled.cancelled, ['gh1']);
    assert.deepEqual(cancelled.invoices, []);
    const both = await app.query('/group-orders/g9');
    assert.deepEqual(both.totals.available, 2);
    assert.equal((await app.query('/finance/reconcile', 'finance')).ok, true);
});

test('团主只能查看本订单范围，回收预付超额与跨课型占位均被拒绝', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', slot);
    await app.command('/coaches', {
        id: 'song', highest: 'independent', endorsements: ['board'],
        availability: [{ from: day, to: day + 600 }],
    });
    await app.command('/products', {
        id: 'board1', track: 'board', minimumAge: 9, minimumLevel: 'first',
        stageLabels: ['入门', '练习'], stageWeights: [4000, 6000],
        seatMaximum: 8, perCoach: 4, cashPrice: 20000, packUnits: 10, lateMinutes: 30,
        lateBps: 2000, noShowBps: 4000, holdMinutes: 20, expected: 0,
    });
    await app.command('/lessons', {
        ...slot, id: 'board-lesson', product: 'board1', coaches: ['song'],
        start: classEnd, end: classEnd + 60,
    });
    await app.command('/group-orders', {
        id: 'g10', organizer: 'a', product: 'ski', shareCount: 1, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    const overpay = await app.request('/group-orders/g10/payments', {
        id: 'gp', amount: 800 * 20 + 1, at: day,
    }, { role: 'finance', expected: 409 });
    assert.equal(overpay.code, 'group_payment_excess');
    const wrongProduct = await app.request('/group-orders/g10/shares/g10-s1/holds', {
        booking: 'gh', lesson: 'board-lesson', learner: 'b',
    }, { expected: 422 });
    assert.equal(wrongProduct.code, 'group_product');
    // 订单视图只回该订单自己的份额。
    const view = await app.query('/group-orders/g10');
    assert.deepEqual(view.shares.map((s: { order: string }) => s.order), ['g10']);
    // 学员行程只显示与本人有关的团体份额。
    await app.command('/group-orders/g10/shares/g10-s1/holds', { booking: 'gh', lesson: 'one', learner: 'b' });
    const learnerA = await app.query('/learners/a/itinerary');
    assert.deepEqual(learnerA.groupShares, []);
    const learnerB = await app.query('/learners/b/itinerary');
    assert.equal(learnerB.groupShares[0].id, 'g10-s1');
});

test('团体预付与回收退款进入账段，封存后不能补写团体凭据', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', slot);
    await app.command('/group-orders', {
        id: 'g11', organizer: 'a', product: 'ski', shareCount: 2, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    const total = 2 * 800 * 20;
    await app.command('/group-orders/g11/payments', { id: 'gp', amount: total, at: day }, { role: 'finance' });
    app.setTime(classStart - 10);
    const order = await app.query('/group-orders/g11');
    await app.command('/group-orders/g11/reclaim', {
        expected: order.order.revision, disposition: 'refund', reason: '无人认领，退回团主',
        creditId: 'gc', payment: 'gp',
    }, { role: 'finance' });
    const from = day - 5;
    const to = classStart;
    const preview = await app.query('/periods/preview?from=' + from + '&to=' + to, 'finance');
    assert.equal(preview.groupCashReceived, total);
    assert.equal(preview.groupCashReturned, total);
    assert.deepEqual(preview.groupPayments, ['gp']);
    assert.deepEqual(preview.groupCredits, ['gc']);
    app.setTime(classStart);
    const archived = await app.command('/periods', { id: 'p1', from, to, expected: preview }, { role: 'finance' });
    assert.deepEqual(archived.groupPayments, ['gp']);
    const book = await app.query('/periods/p1', 'finance');
    assert.equal(book.netGroupCash, 0);
    // 封存账段后不能再向该业务时间补写团体预付。
    app.setTime(classStart + 5);
    const backdated = await app.request('/group-orders/g11/payments', {
        id: 'late', amount: 100, at: day + 1,
    }, { role: 'finance', expected: 409 });
    assert.equal(backdated.code, 'period_sealed');
    assert.equal((await app.query('/finance/reconcile', 'finance')).ok, true);
});

test('回收只处理未确认部分，已认领承诺仍由该成员与原课次使用', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', slot);
    await app.command('/group-orders', {
        id: 'g13', organizer: 'a', product: 'ski', shareCount: 2, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    await app.command('/group-orders/g13/payments', {
        id: 'gp', amount: 2 * 800 * 20, at: day,
    }, { role: 'finance' });
    await app.command('/group-orders/g13/shares/g13-s1/holds', { booking: 'gh1', lesson: 'one', learner: 'b' });
    await app.command('/group-bookings/gh1/claim', { expected: 1 });
    app.setTime(classStart - 10);
    const order = await app.query('/group-orders/g13');
    const reclaim = await app.command('/group-orders/g13/reclaim', {
        expected: order.order.revision, disposition: 'retain', reason: '剩余一份留待补员',
    }, { role: 'finance' });
    // 只有未确认的第二份进入回收，已认领的第一份不动。
    assert.deepEqual(reclaim.reclaimed, ['g13-s2']);
    const balance = await app.query('/group-orders/g13');
    const claimed = balance.shares.find((s: { id: string }) => s.id === 'g13-s1');
    assert.equal(claimed.status, 'claimed');
    assert.equal(claimed.learner, 'b');
    assert.equal(claimed.booking, 'gh1');
    const booking = (await app.query('/bookings/gh1')).booking;
    assert.equal(booking.status, 'enrolled');
    const roster = await app.query('/lessons/one/roster');
    assert.equal(roster.enrolled.length, 1);
});

test('团主更换候选学员后，成员按新学员完成认领并随班履约', async t => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', slot);
    await app.command('/group-orders', {
        id: 'g14', organizer: 'a', product: 'ski', shareCount: 1, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance' });
    await app.command('/group-orders/g14/shares/g14-s1/holds', { booking: 'gh', lesson: 'one', learner: 'b' });
    await app.command('/group-bookings/gh/reassign', { expected: 1, learner: 'c' });
    const claimed = await app.command('/group-bookings/gh/claim', { expected: 2 });
    assert.equal(claimed.booking.learner, 'c');
    assert.equal(claimed.share.learner, 'c');
    // 旧候选学员的行程里没有这份承诺。
    const oldMember = await app.query('/learners/b/itinerary');
    assert.deepEqual(oldMember.groupShares, []);
    const newMember = await app.query('/learners/c/itinerary');
    assert.equal(newMember.groupShares[0].id, 'g14-s1');
});

test('团体请求编号重放取回原回执，不同内容须更换编号', async t => {
    const app = await fixture(t);
    await app.defaults();
    const first = await app.request('/group-orders', {
        id: 'g12', organizer: 'a', product: 'ski', shareCount: 1, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance', expected: 200, key: 'open-g12' });
    assert.equal(first.replayed, false);
    const replay = await app.request('/group-orders', {
        id: 'g12', organizer: 'a', product: 'ski', shareCount: 1, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance', expected: 200, key: 'open-g12' });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, first.result);
    const changed = await app.request('/group-orders', {
        id: 'g12', organizer: 'a', product: 'ski', shareCount: 2, unitPrice: 800,
        reclaimAt: classStart - 10, until: day + 4000,
    }, { role: 'finance', expected: 409, key: 'open-g12' });
    assert.equal(changed.code, 'request_reused');
});
