import {
    conflict, expectRevision, find, insert, participants, refuse,
    type Actor, type Booking, type GroupCredit, type GroupOrder, type GroupPayment,
    type GroupShare, type Minute, type Product, type Quote, type State,
} from '../model.js';
import { chooseProduct } from '../program/catalog.js';
import { eligibility } from '../program/eligibility.js';
import { overlapsLearner } from '../program/planner.js';
import { accountingWritable } from '../finance/billing.js';

export interface GroupOrderSpec {
    id: string;
    organizer: string;
    product: string;
    version?: number;
    shareCount: number;
    unitPrice: number;
    reclaimAt: Minute;
    until: Minute;
}

export function sharesOf(state: State, orderId: string) {
    return Object.values(state.shares).filter(share => share.order === orderId)
        .sort((a, b) => a.id.localeCompare(b.id));
}

export function groupPaid(state: State, orderId: string) {
    const paid = Object.values(state.groupPayments).filter(row => row.order === orderId)
        .reduce((total, row) => total + row.amount, 0);
    const returned = Object.values(state.groupCredits).filter(row => row.order === orderId)
        .reduce((total, row) => total + row.amount, 0);
    return { paid, returned, net: paid - returned };
}

export function openGroupOrder(state: State, spec: GroupOrderSpec, now: Minute): GroupOrder {
    find(state.learners, spec.organizer, 'learner');
    const product = chooseProduct(state, spec.product, spec.version);
    if (product.packUnits < 1) {
        refuse('group_pack_required', '团买课型必须支持课时扣除，不能只收现金');
    }
    if (spec.unitPrice < 0) {
        refuse('group_price', '团体单份价格不能为负');
    }
    if (spec.reclaimAt <= now || spec.until <= spec.reclaimAt) {
        refuse('group_window', '回收时间须在办理之后，份额有效期还须覆盖回收时间');
    }
    const order: GroupOrder = {
        id: spec.id,
        organizer: spec.organizer,
        product: product.id,
        productVersion: product.version,
        track: product.track,
        unitPrice: spec.unitPrice,
        unitsPerShare: product.packUnits,
        shareCount: spec.shareCount,
        createdAt: now,
        reclaimAt: spec.reclaimAt,
        until: spec.until,
        revision: 1,
    };
    insert(state.groups, order.id, order);
    for (let index = 0; index < spec.shareCount; index += 1) {
        const share: GroupShare = {
            id: order.id + '-s' + (index + 1),
            order: order.id,
            status: 'available',
            units: product.packUnits,
        };
        insert(state.shares, share.id, share);
    }
    return order;
}

export function payGroup(state: State, value: Omit<GroupPayment, 'clerk'>, actor: Actor, now: Minute) {
    const order = find(state.groups, value.order, 'group');
    if (value.amount <= 0 || value.at > now || value.at < order.createdAt) {
        refuse('group_payment_fields', '团体预付金额须为正数，时间须不早于开单且不晚于办理时间');
    }
    accountingWritable(state, value.at);
    const unitValue = order.unitPrice * order.unitsPerShare;
    const money = groupPaid(state, order.id);
    if (money.net + value.amount > unitValue * order.shareCount) {
        conflict('group_payment_excess', '团体预付超过课包总价');
    }
    return insert(state.groupPayments, value.id, { ...value, clerk: actor.id });
}

function paymentRemaining(state: State, paymentId: string) {
    const payment = find(state.groupPayments, paymentId, 'group_payment');
    const used = Object.values(state.groupCredits)
        .filter(row => row.payment === paymentId)
        .reduce((total, row) => total + row.amount, 0);
    return { payment, remaining: payment.amount - used };
}

function groupQuote(order: GroupOrder, product: Product, share: GroupShare): Quote {
    return {
        productVersion: product.version,
        cashPrice: product.cashPrice,
        packUnits: order.unitsPerShare,
        method: 'group',
        group: order.id,
        share: share.id,
        total: order.unitPrice * order.unitsPerShare,
        stageWeights: [...product.stageWeights],
        lateMinutes: product.lateMinutes,
        lateBps: product.lateBps,
        noShowBps: product.noShowBps,
    };
}

/** 团主把一份未分发承诺放到指定班次占位，候选学员仍可在成员认领前调整。 */
export function placeGroupHold(state: State, orderId: string, shareId: string, bookingId: string,
    lessonId: string, learnerId: string, now: Minute) {
    const order = find(state.groups, orderId, 'group');
    const share = find(state.shares, shareId, 'share');
    if (share.order !== order.id) {
        refuse('share_order', '该份额不属于此团体订单');
    }
    if (share.status !== 'available') {
        conflict('share_taken', '该份额已在占位、已认领或已处理，不能重复分发');
    }
    const lesson = find(state.lessons, lessonId, 'lesson');
    if (lesson.product.id !== order.product) {
        refuse('group_product', '团体份额只能用于购买时约定的课型');
    }
    if (lesson.status !== 'open' || lesson.start <= now) {
        conflict('enrollment_closed', '课次已停止受理学位预约');
    }
    if (lesson.end > order.until) {
        refuse('group_expiry', '份额有效期不能覆盖该课次全段');
    }
    const learner = find(state.learners, learnerId, 'learner');
    if (participants(state, lessonId, now).length >= lesson.seatCount) {
        conflict('lesson_full', '当前可用学位不足');
    }
    if (overlapsLearner(state, learnerId, lesson, now)) {
        conflict('learner_overlap', '候选学员已有全部或局部重叠的课程预约');
    }
    const qualification = eligibility(learner, lesson.product, lesson.start, lesson.end, now);
    const booking: Booking = {
        id: bookingId,
        lesson: lessonId,
        learner: learnerId,
        status: 'held',
        createdAt: now,
        // 回收点之前未确认的占位会被回收；回收点之后的新占位按课次自身预留时限走。
        expiresAt: now < order.reclaimAt
            ? Math.min(lesson.start, order.reclaimAt, now + lesson.product.holdMinutes)
            : Math.min(lesson.start, now + lesson.product.holdMinutes),
        eligibility: structuredClone(qualification),
        quote: groupQuote(order, lesson.product, share),
        revision: 1,
    };
    insert(state.bookings, bookingId, booking);
    share.status = 'assigned';
    share.learner = learnerId;
    share.booking = bookingId;
    share.lesson = lessonId;
    order.revision += 1;
    lesson.rosterRevision += 1;
    return { order, share, booking };
}

function locateGroupBooking(state: State, bookingId: string) {
    const booking = find(state.bookings, bookingId, 'booking');
    if (booking.quote.method !== 'group' || !booking.quote.group || !booking.quote.share) {
        refuse('not_group_booking', '该学位不是团体名额');
    }
    const order = find(state.groups, booking.quote.group, 'group');
    const share = find(state.shares, booking.quote.share, 'share');
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    return { booking, order, share, lesson };
}

/** 成员本人确认认领：通过资格复核后承诺固定给该成员与原课次。 */
export function claimGroupBooking(state: State, bookingId: string, expected: number, now: Minute) {
    const { booking, order, share, lesson } = locateGroupBooking(state, bookingId);
    expectRevision(booking.revision, expected);
    if (share.status !== 'assigned' || share.booking !== bookingId) {
        conflict('share_changed', '团体名额已被团主调整，请按最新承诺办理');
    }
    if (booking.status !== 'held' || booking.expiresAt <= now || lesson.status !== 'open' || now >= lesson.start) {
        conflict('hold_inactive', '暂留学位已不可确认');
    }
    if (participants(state, lesson.id, now).length > lesson.seatCount) {
        conflict('lesson_full', '场地容量不能兑现该预留');
    }
    if (overlapsLearner(state, booking.learner, lesson, now, booking.id)) {
        conflict('learner_overlap', '学员还有同一时间的课程');
    }
    const learner = find(state.learners, booking.learner, 'learner');
    booking.eligibility = structuredClone(
        eligibility(learner, lesson.product, lesson.start, lesson.end, now));
    booking.status = 'enrolled';
    booking.confirmedAt = now;
    booking.revision += 1;
    share.status = 'claimed';
    share.claimedAt = now;
    order.revision += 1;
    lesson.rosterRevision += 1;
    return { order, share, booking };
}

/** 团主更换尚未认领的候选学员，已认领承诺不受影响。 */
export function reassignGroupHold(state: State, bookingId: string, expected: number, learnerId: string, now: Minute) {
    const { booking, order, share, lesson } = locateGroupBooking(state, bookingId);
    expectRevision(booking.revision, expected);
    if (share.status !== 'assigned' || share.booking !== bookingId || booking.status !== 'held') {
        conflict('share_locked', '只能调整尚未被成员认领的暂留名额');
    }
    if (lesson.status !== 'open' || now >= lesson.start || booking.expiresAt <= now) {
        conflict('hold_inactive', '暂留学位已不可调整');
    }
    const learner = find(state.learners, learnerId, 'learner');
    if (overlapsLearner(state, learnerId, lesson, now, booking.id)) {
        conflict('learner_overlap', '新候选学员还有同一时间的课程');
    }
    booking.eligibility = structuredClone(
        eligibility(learner, lesson.product, lesson.start, lesson.end, now));
    booking.learner = learnerId;
    booking.revision += 1;
    share.learner = learnerId;
    order.revision += 1;
    lesson.rosterRevision += 1;
    return { order, share, booking };
}

/** 未认领占位释放回团主的可分发池，学位与课时一同真实归还。 */
export function releaseGroupHold(state: State, bookingId: string, expected: number, now: Minute) {
    const { booking, order, share, lesson } = locateGroupBooking(state, bookingId);
    expectRevision(booking.revision, expected);
    if (share.status !== 'assigned' || share.booking !== bookingId || booking.status !== 'held') {
        conflict('share_locked', '只能释放尚未被成员认领的暂留名额');
    }
    booking.status = 'cancelled';
    booking.disposition = 'group_organizer_release';
    booking.endedAt = now;
    booking.revision += 1;
    restoreShare(share);
    order.revision += 1;
    lesson.rosterRevision += 1;
    return { order, share, booking };
}

/** 已认领成员在开课前退出：同一学位与课时按原约定回到团主，可再次分发。 */
export function withdrawGroupBooking(state: State, bookingId: string, expected: number, reason: string, now: Minute) {
    const { booking, order, share, lesson } = locateGroupBooking(state, bookingId);
    expectRevision(booking.revision, expected);
    if (booking.status !== 'enrolled' || lesson.status !== 'open' || now >= lesson.start) {
        conflict('late_withdrawal', '已开课后的离场须由现场登记');
    }
    if (share.status !== 'claimed' || share.booking !== bookingId) {
        conflict('share_changed', '承诺与学位已不一致，不能按团体退出办理');
    }
    booking.status = 'cancelled';
    booking.disposition = reason;
    booking.endedAt = now;
    booking.revision += 1;
    restoreShare(share);
    order.revision += 1;
    lesson.rosterRevision += 1;
    return { order, share, booking };
}

function restoreShare(share: GroupShare) {
    share.status = 'available';
    share.learner = undefined;
    share.booking = undefined;
    share.lesson = undefined;
    share.claimedAt = undefined;
}

/** 暂留到期、缩班或停班时，把仍未认领的团体份额归还团主。已认领份额不动。 */
export function returnShareIfOpen(state: State, booking: Booking): GroupShare | undefined {
    if (booking.quote.method !== 'group' || !booking.quote.share) {
        return undefined;
    }
    const share = find(state.shares, booking.quote.share, 'share');
    if (share.status !== 'assigned' || share.booking !== booking.id) {
        return undefined;
    }
    restoreShare(share);
    find(state.groups, booking.quote.group!, 'group').revision += 1;
    return share;
}

/** 班组停班：未履约的团体占位（含已认领）整体归还团主，不产生团体账单。 */
export function returnShareOnProviderStop(state: State, booking: Booking): GroupShare | undefined {
    if (booking.quote.method !== 'group' || !booking.quote.share) {
        return undefined;
    }
    const share = find(state.shares, booking.quote.share, 'share');
    if (!['assigned', 'claimed'].includes(share.status) || share.booking !== booking.id) {
        return undefined;
    }
    restoreShare(share);
    find(state.groups, booking.quote.group!, 'group').revision += 1;
    return share;
}

/** 闭班出账单后标记份额已由该成员履约，此后既不能再分发也不能退余额。 */
export function markSharePerformed(state: State, booking: Booking, now: Minute) {
    if (booking.quote.method !== 'group' || !booking.quote.share) {
        return undefined;
    }
    const share = find(state.shares, booking.quote.share, 'share');
    share.status = 'performed';
    share.performedAt = now;
    const order = find(state.groups, booking.quote.group!, 'group');
    order.revision += 1;
    return share;
}

export interface ReclaimRequest {
    creditId?: string;
    payment?: string;
    disposition: 'refund' | 'retain';
    reason: string;
}

/** 到达回收时间：未确认部分让班组拿回，资金分清退给团主或留作下一次认领。 */
export function reclaimGroupOrder(state: State, orderId: string, expected: number,
    request: ReclaimRequest, actor: Actor, now: Minute) {
    const order = find(state.groups, orderId, 'group');
    expectRevision(order.revision, expected);
    if (now < order.reclaimAt) {
        conflict('reclaim_early', '尚未到达约定的回收时间');
    }
    const outstanding = sharesOf(state, orderId).filter(share =>
        share.status === 'available' || share.status === 'assigned');
    const cancelled: string[] = [];
    for (const share of outstanding) {
        if (share.status === 'assigned' && share.booking) {
            const booking = find(state.bookings, share.booking, 'booking');
            if (booking.status === 'held') {
                booking.status = 'cancelled';
                booking.disposition = 'group_reclaim';
                booking.endedAt = now;
                booking.revision += 1;
                const lesson = find(state.lessons, booking.lesson, 'lesson');
                lesson.rosterRevision += 1;
                cancelled.push(booking.id);
            }
        }
    }
    const money = groupPaid(state, orderId);
    const unitValue = order.unitPrice * order.unitsPerShare;
    const keptAfterReclaim = request.disposition === 'retain'
        ? order.shareCount
        : order.shareCount - outstanding.length;
    // 保留权利的份额（已认领份额，以及选择留存的未确认份额）必须已由团主付清；
    // 选择退款的份额随后通过团体退款凭据冲销，不要求此刻净额覆盖。
    if (money.net < unitValue * keptAfterReclaim) {
        conflict('group_not_settled',
            '保留权利的份额尚未付清，请先补足团体预付或改为退回团主');
    }
    let credit: GroupCredit | undefined;
    if (request.disposition === 'refund') {
        const amount = unitValue * outstanding.length;
        if (amount > 0) {
            if (!request.creditId || !request.payment) {
                refuse('reclaim_refund_fields', '退回团主须指定退款编号与原团体预付凭据');
            }
            accountingWritable(state, now);
            const { payment, remaining } = paymentRemaining(state, request.payment);
            if (payment.order !== order.id) {
                refuse('reclaim_payment', '退款凭据不属于该团体订单');
            }
            if (amount > remaining) {
                conflict('group_refund_excess', '退款超过该预付凭据的未退金额');
            }
            credit = insert(state.groupCredits, request.creditId, {
                id: request.creditId,
                order: order.id,
                payment: payment.id,
                shares: outstanding.map(share => share.id),
                amount,
                at: now,
                reason: request.reason,
                clerk: actor.id,
            });
        }
        for (const share of outstanding) {
            restoreShare(share);
            share.status = 'refunded';
            share.refundedAt = now;
        }
    } else {
        if (outstanding.length && order.until <= now) {
            refuse('reclaim_retain_window', '份额有效期已过，不能再留作另一次认领');
        }
        for (const share of outstanding) {
            restoreShare(share);
        }
    }
    order.revision += 1;
    return {
        order,
        reclaimed: outstanding.map(share => share.id),
        cancelled,
        credit,
    };
}

export function groupBalance(state: State, orderId: string, now: Minute) {
    const order = find(state.groups, orderId, 'group');
    const shares = sharesOf(state, orderId);
    const count = (status: GroupShare['status']) =>
        shares.filter(share => share.status === status).length;
    const money = groupPaid(state, orderId);
    const unitValue = order.unitPrice * order.unitsPerShare;
    const open = count('available') + count('assigned');
    return {
        order,
        reclaimDue: now >= order.reclaimAt,
        shares: shares.map(share => ({ ...share })),
        totals: {
            shares: order.shareCount,
            available: count('available'),
            assigned: count('assigned'),
            claimed: count('claimed'),
            performed: count('performed'),
            refunded: count('refunded'),
            distributable: count('available'),
        },
        cash: {
            shareValue: unitValue,
            total: unitValue * order.shareCount,
            paid: money.paid,
            refunded: money.returned,
            refundableNow: unitValue * open,
            retainedForLater: unitValue * count('available'),
        },
    };
}
