import type { Catalog, Letter } from './dot-catalog.ts';

// Estimate only. Use the two newest claims, including forced and uncertain
// submissions. Reply time never shifts the original window.
const minute=60000;
export const windowMs=61*minute;
export function attempted(m:Letter) {
    return m.state==='sent' || m.state==='pending' || m.state==='unknown';
}

export function slots(data:Catalog) {
    let latest=0, second=0, drained=0;
    for (const m of data.messages) {
        if (!attempted(m)) continue;
        if (m.queuedAt && !m.forced) drained=Math.max(drained,m.created);
        if (m.created>=latest) { second=latest; latest=m.created; }
        else second=Math.max(second,m.created);
    }
    return {latest,second,drained};
}

// The stored due time is a hint. Re-evaluate after every failed R2 CAS.
export function queueTime(data:Catalog) {
    const {second,drained}=slots(data);
    return Math.max(second ? second+windowMs : 0,drained ? drained+minute : 0);
}

export function nextWake(data:Catalog) {
    let next=Infinity;
    let queued=false;
    for (const m of data.messages) {
        if (m.checkAt && !m.replied) next=Math.min(next,m.checkAt);
        if (!queued && m.state==='queued') {
            next=Math.min(next,Math.max(m.created,queueTime(data)));
            queued=true;
        }
    }
    return Number.isFinite(next) ? next : 0;
}

// Simulate FIFO at minute resolution without updating every queued message.
export function estimates(data:Catalog) {
    const times=new Map<number,number>();
    let {latest,second}=slots(data);
    let at=Math.max(Date.now(),queueTime(data));
    for (const m of data.messages) {
        if (m.state!=='queued') continue;
        at=Math.ceil(Math.max(at,second ? second+windowMs : 0)/minute)*minute;
        times.set(m.seq,at);
        second=latest;
        latest=at;
        at+=minute;
    }
    return times;
}
