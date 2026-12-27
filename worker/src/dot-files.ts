import { Buffer } from 'node:buffer';

export type DotFile = { name: string; data: string };
export type DeliveryFile = { filename: string; content: string; mimeType: string };
const types: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', zip: 'application/zip'
};
const limit = 4 * 1024 * 1024;

export function fileType(file: {name:string}) {
    if (typeof file.name !== 'string' || !file.name.trim() || file.name.length > 120 ||
        /[\x00-\x1f\x7f"<>:|?*\/\\\u202a-\u202e\u2066-\u2069]/.test(file.name)) throw new Error('附件文件名无效');
    const ext = file.name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
    if (!ext || !Object.hasOwn(types,ext)) throw new Error('不支持该附件类型');
    return types[ext];
}

// The transport receives base64, but the archive keeps just one binary object per message.
export function prepareDotFiles(input: DotFile[]) {
    if (!Array.isArray(input) || !input.length || input.length > 10) throw new Error('每次可发送 1 至 10 个附件');
    const delivery: DeliveryFile[] = [];
    const parts: Buffer[] = [];
    const files = [];
    let total = 0;
    for (const file of input) {
        if (!file || Object.keys(file).some(k => !['name','data'].includes(k))) throw new Error('附件参数无效');
        const mimeType = fileType(file);
        const data = file.data;
        if (typeof data !== 'string' || !data || data.length % 4 || data.length > 4*Math.ceil((limit-total)/3)) throw new Error('附件总大小不能超过 4 MiB');
        const bytes = Buffer.from(data,'base64');
        if (!bytes.length || bytes.toString('base64') !== data || total + bytes.length > limit) throw new Error('附件数据无效或过大');
        files.push({name:file.name, size:bytes.length, type:mimeType});
        delivery.push({filename:file.name, content:data, mimeType});
        parts.push(bytes);
        total += bytes.length;
    }
    return { files, delivery, bytes:Buffer.concat(parts, total) };
}
