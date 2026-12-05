import { addAmounts, type State } from '../model.js';
import { groupPaid, sharesOf } from '../sales/groups.js';

interface Discrepancy {
    code:string;
    reference:string;
    actual?:number;
    expected?:number;
}

export function reconcile(state:State) {
    const problems:Discrepancy[]=[];
    const cashByInvoice=new Map<string,number>();
    const returnedByInvoice=new Map<string,number>();
    const returnedByPayment=new Map<string,number>();
    const invoiceByBooking=new Map<string,number>();
    for (const row of Object.values(state.payments)) {
        const invoice=state.invoices[row.invoice];
        if (!invoice) {
            problems.push({code:'receipt_without_invoice',reference:row.id});
            continue;
        }
        if (row.at<invoice.createdAt) {
            problems.push({code:'receipt_before_invoice',reference:row.id});
        }
        cashByInvoice.set(invoice.id,(cashByInvoice.get(invoice.id)??0)+row.amount);
    }
    for (const row of Object.values(state.credits)) {
        const payment=state.payments[row.payment];
        if (!payment || payment.invoice!==row.invoice) {
            problems.push({code:'refund_without_payment',reference:row.id});
            continue;
        }
        if (row.at<payment.at) {
            problems.push({code:'refund_before_receipt',reference:row.id});
        }
        returnedByInvoice.set(row.invoice,(returnedByInvoice.get(row.invoice)??0)+row.amount);
        const sum=(returnedByPayment.get(payment.id)??0)+row.amount;
        returnedByPayment.set(payment.id,sum);
    }
    for (const [id,returned] of returnedByPayment) {
        const original=state.payments[id].amount;
        if (returned>original) {
            problems.push({code:'refund_over_paid',reference:id,actual:returned,expected:original});
        }
    }
    for (const row of Object.values(state.invoices)) {
        const booking=state.bookings[row.booking];
        if (!booking || row.lesson!==booking.lesson || row.learner!==booking.learner) {
            problems.push({code:'invoice_without_booking',reference:row.id});
            continue;
        }
        if (booking.quote.method==='pack' && row.cash!==0 || booking.quote.method==='cash' && row.units!==0
            || booking.quote.method==='group' && row.cash!==0) {
            problems.push({code:'invoice_method',reference:row.id});
        }
        const occurrences=(invoiceByBooking.get(row.booking)??0)+1;
        invoiceByBooking.set(row.booking,occurrences);
        if (occurrences>1) {
            problems.push({code:'multiple_invoices',reference:row.booking,actual:occurrences,expected:1});
        }
        const collected=cashByInvoice.get(row.id)??0;
        const refunded=returnedByInvoice.get(row.id)??0;
        if (collected>row.cash) {
            problems.push({code:'payment_over_charge',reference:row.id,actual:collected,expected:row.cash});
        }
        if (refunded!==row.refunded) {
            problems.push({code:'refund_sum',reference:row.id,actual:refunded,expected:row.refunded});
        }
    }
    const packUsed=new Map<string,number>();
    for (const row of Object.values(state.invoices).filter(item=>item.units>0)) {
        const booking=state.bookings[row.booking];
        if (!booking || booking.quote.method==='group') {
            continue;
        }
        const pack=booking.quote.pack;
        if (!pack || !Object.hasOwn(state.packs,pack)) {
            problems.push({code:'pack_missing',reference:row.id});
            continue;
        }
        packUsed.set(pack,(packUsed.get(pack)??0)+row.units);
    }
    for (const [id,used] of packUsed) {
        const limit=state.packs[id].units;
        if (used>limit) {
            problems.push({code:'pack_overdraw',reference:id,actual:used,expected:limit});
        }
    }
    for (const lesson of Object.values(state.lessons).filter(row=>row.status==='closed')) {
        const absent=Object.values(state.bookings).filter(row=>row.lesson===lesson.id && row.status==='enrolled'
            && (!state.field[row.id]?.resolution || !invoiceByBooking.has(row.id)));
        for (const booking of absent) {
            problems.push({code:'closed_without_resolution',reference:booking.id});
        }
    }
    for (const order of Object.values(state.groups)) {
        const shares=sharesOf(state,order.id);
        if (shares.length!==order.shareCount) {
            problems.push({code:'group_share_count',reference:order.id,actual:shares.length,expected:order.shareCount});
        }
        const unitValue=order.unitPrice*order.unitsPerShare;
        const money=groupPaid(state,order.id);
        const refundedShares=shares.filter(share=>share.status==='refunded').length;
        const liveShares=order.shareCount-refundedShares;
        const settled=shares.every(share=>['claimed','performed','refunded'].includes(share.status));
        // 回收结清后净付款必须恰好覆盖保留权利的份额；回收前允许按进度预付。
        if (settled && money.net!==unitValue*liveShares) {
            problems.push({code:'group_cash_identity',reference:order.id,
                actual:money.net,expected:unitValue*liveShares});
        }
        if (money.paid>unitValue*order.shareCount || money.returned>money.paid) {
            problems.push({code:'group_cash_overrun',reference:order.id,
                actual:money.returned,expected:money.paid});
        }
        for (const share of shares) {
            if (share.order!==order.id || share.units!==order.unitsPerShare) {
                problems.push({code:'group_share_units',reference:share.id});
            }
            if (share.booking) {
                const booking=state.bookings[share.booking];
                if (!booking || booking.quote.share!==share.id
                    || (['available','refunded','performed'].includes(share.status) && booking.status==='held')) {
                    problems.push({code:'group_share_link',reference:share.id});
                }
            }
            if (['performed','claimed'].includes(share.status) && !share.learner) {
                problems.push({code:'group_share_owner',reference:share.id});
            }
        }
    }
    for (const credit of Object.values(state.groupCredits)) {
        const payment=state.groupPayments[credit.payment];
        if (!payment || payment.order!==credit.order) {
            problems.push({code:'group_credit_without_payment',reference:credit.id});
        }
        const used=Object.values(state.groupCredits)
            .filter(row=>row.payment===credit.payment).reduce((sum,row)=>sum+row.amount,0);
        if (payment && used>payment.amount) {
            problems.push({code:'group_credit_over_paid',reference:credit.id,actual:used,expected:payment.amount});
        }
    }
    return {
        ok:!problems.length,
        problems:problems.sort((a,b)=>a.code.localeCompare(b.code)||a.reference.localeCompare(b.reference)),
        cashCollected:addAmounts(Object.values(state.payments),row=>row.amount),
        cashReturned:addAmounts(Object.values(state.credits),row=>row.amount),
        groupCashCollected:addAmounts(Object.values(state.groupPayments),row=>row.amount),
        groupCashReturned:addAmounts(Object.values(state.groupCredits),row=>row.amount),
        unitsCharged:addAmounts(Object.values(state.invoices),row=>row.units),
    };
}
