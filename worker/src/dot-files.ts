import { Buffer } from 'node:buffer';

export type DotFile = { name: string; data: string };
export type DeliveryFile = { filename: string; content: string; mimeType: string };
const types: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', zip: 'application/zip'
};
const limit = 4 * 1024 * 1024;

// The transport receives base64, but the archive keeps just one binary object per message.
export function prepareDotFiles(input: DotFile[]) {
    if (!Array.isArray(input) || !input.length || input.length > 4) throw new Error('每次可发送 1 至 4 个附件');
    const delivery: DeliveryFile[] = [];
    const parts: Buffer[] = [];
    const files = [];
    let total = 0;
    for (const file of input) {
        if (!file || Object.keys(file).some(k => !['name','data'].includes(k)) ||
            typeof file.name !== 'string' || !file.name.trim() || file.name.length > 120 ||
            /[\x00-\x1f\x7f"<>:|?*\/\\\u202a-\u202e\u2066-\u2069]/.test(file.name)) throw new Error('附件文件名无效');
        const ext = file.name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
        if (!ext || !Object.hasOwn(types,ext)) throw new Error('不支持该附件类型');
        const data = file.data;
        if (typeof data !== 'string' || !data || data.length % 4 || data.length > 4*Math.ceil((limit-total)/3)) throw new Error('附件总大小不能超过 4 MiB');
        const bytes = Buffer.from(data,'base64');
        if (!bytes.length || bytes.toString('base64') !== data || total + bytes.length > limit) throw new Error('附件数据无效或过大');
        files.push({name:file.name, size:bytes.length, type:types[ext]});
        delivery.push({filename:file.name, content:data, mimeType:types[ext]});
        parts.push(bytes);
        total += bytes.length;
    }
    return { files, delivery, bytes:Buffer.concat(parts, total) };
}

export async function dotFile(db:D1Database, bucket:R2Bucket | undefined, seq:number, index?:number) {
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    const row = await db.prepare('SELECT m.state,m.original,a.object_key,a.files FROM dashboard_dot_messages m LEFT JOIN dashboard_dot_assets a ON a.nonce=m.nonce WHERE m.seq=?')
        .bind(seq).first<{state:string;original:string|null;object_key:string|null;files:string|null}>();
    if (!row) return null;
    if (row.state === 'received' && index === undefined) {
        if (row.original) return new Response(row.original).body;
        if (row.object_key && bucket) return (await bucket.get(row.object_key))?.body ?? null;
        return null;
    }
    if (!bucket || row.state === 'received' || !row.object_key || !row.files ||
        index === undefined || !Number.isInteger(index) || index < 0 || index >= 4) return null;
    const files = JSON.parse(row.files) as {size:number}[];
    if (!files[index]) return null;
    const offset = files.slice(0,index).reduce((n,f)=>n+f.size,0);
    return (await bucket.get(row.object_key,{range:{offset,length:files[index].size}}))?.body ?? null;
}
