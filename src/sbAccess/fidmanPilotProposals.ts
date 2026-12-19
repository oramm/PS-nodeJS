// PS validates the wire format only. FIDman verifies authority, sources, workflow and versions.
type Row = Record<string, unknown>;
function exact(row: unknown, fields: string): row is Row {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    const keys = fields.split(' ');
    return Object.keys(row).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(row, k));
}

const string = (v: unknown): v is string => typeof v === 'string';
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const file = (v: unknown) => string(v) && /^[A-Za-z0-9_-]{1,160}$/.test(v);
const strings = (v: unknown) => Array.isArray(v) && v.every(string);

function item(v: unknown) {
    return exact(v,'id title kind party predecessors objects deadline sourceRefs assignments')
        && string(v.id) && string(v.title) && string(v.deadline)
        && (v.kind === 'document' || v.kind === 'action')
        && (v.party === 'contractor' || v.party === 'engineer' || v.party === 'employer' || v.party === 'undetermined')
        && strings(v.predecessors) && strings(v.objects) && strings(v.assignments)
        && Array.isArray(v.sourceRefs) && v.sourceRefs.every(ref =>
            exact(ref,'fileId excerpt') && file(ref.fileId) && string(ref.excerpt));
}

function validChoices(groups: unknown, items: Row[]) {
    if (!Array.isArray(groups)) return false;
    const ids = new Set(items.map(i => i.id));
    const groupIds = new Set<string>();
    const used = new Set<string>();
    for (const group of groups) {
        if (!exact(group, 'id title options selected') || !string(group.id) || !group.id.trim()
            || groupIds.has(group.id) || !string(group.title) || !group.title.trim()
            || !Array.isArray(group.options) || group.options.length < 2
            || (group.selected !== null && (!string(group.selected) || !group.options.includes(group.selected)))) return false;
        groupIds.add(group.id);
        for (const option of group.options) {
            if (!string(option) || used.has(option) || !ids.has(option)) return false;
            used.add(option);
        }
    }
    return true;
}

function payload(v: unknown) {
    return (exact(v,'title sources items gaps') || exact(v,'title sources items gaps choices')) && string(v.title) && strings(v.gaps)
        && Array.isArray(v.items) && v.items.every(item)
        && (!('choices' in v) || validChoices(v.choices, v.items))
        && Array.isArray(v.sources) && v.sources.every(source =>
            exact(source,'fileId version name') && file(source.fileId) && string(source.name)
            && string(source.version) && /^[a-f0-9]{64}$/.test(source.version));
}

export function draftBody(body: unknown) {
    if (!exact(body,'baseVersion previousVersion payload') || !integer(body.baseVersion)
        || !integer(body.previousVersion) || !payload(body.payload)) return;
    const data = JSON.stringify(body);
    if (Buffer.byteLength(data) <= 65536) return data;
}

function revision(v: unknown) {
    return v === null || (exact(v,'version baseVersion authorId createdAt approvedBy approvedAt payload')
        && integer(v.version) && v.version > 0 && integer(v.baseVersion) && integer(v.authorId)
        && string(v.createdAt) && payload(v.payload)
        && ((v.approvedBy === null && v.approvedAt === null) || (integer(v.approvedBy) && string(v.approvedAt))));
}

export function proposalState(row: Row, writing: boolean) {
    if (row.section !== 'proposals' || !revision(row.latest) || !revision(row.approved)
        || (writing && row.latest === null)) throw new Error('proposals');
    return {section:row.section, latest:row.latest, approved:row.approved};
}
