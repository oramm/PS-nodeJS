import { addresses } from '../dispatchRules';
import { checkDrive, DrivePin, pdfWarning, selectPins, suggestCc } from '../dispatchDraft';
import Validator from '../MailDispatchValidator';
import { fromSource } from '../dispatchSource';
import { connectMailbox } from '../../incomingMails/ImapMailboxGateway';

jest.mock('../../incomingMails/ImapMailboxGateway');
const pdf: DrivePin = {kind:'DRIVE',gdFileId:'a',mimeType:'application/pdf',name:'a.pdf',size:3,md5Checksum:'x',version:'1',modifiedTime:'2026-01-01'};
test('autozapis zachowuje wersję, zmiana jawna, MD5 bajtów, zgoda na parę wersji', () => {
    const next = {...pdf,version:'2'};
    expect(selectPins([pdf],[next])).toEqual([pdf]);
    expect(selectPins([pdf],[next],[{key:'DRIVE:a'}])).toEqual([pdf]);
    expect(selectPins([pdf],[next],[{key:'DRIVE:a',refresh:true,version:'2'}])).toEqual([next]);
    expect(() => checkDrive(pdf,next)).toThrow();
    expect(() => checkDrive(pdf,pdf,Buffer.from('abc'))).toThrow();
    const doc = {id:'doc',version:'1',modifiedTime:'2026-02-01'};
    expect(pdfWarning([pdf],doc)).not.toBe(pdfWarning([next],doc));
    expect(pdfWarning([pdf],doc)).not.toBe(pdfWarning([pdf],{...doc,version:'2'}));
    expect(() => Validator.version({state:'DRAFT',version:3} as any,2)).toThrow();
});
test('bez automatycznego DW ENVI i bez UDW', () => {
    const warnings: string[] = [];
    expect(suggestCc(addresses('firma@envi.com.pl'),[],warnings)).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(() => Validator.edit({state:'DRAFT',version:1} as any,{version:1,bcc:[]})).toThrow();
});
test('Reply-To, DW z koperty, niepełna wiadomość blokuje przekazanie', async () => {
    const gateway = {
        openReadOnly: async () => ({uidValidity:'1'}), logout: jest.fn(),downloadRaw: jest.fn().mockResolvedValue(Buffer.from('abc')),
        fetchMeta: async () => [{uid:1,bodyStructure:{type:'text/plain',size:3},envelope:{
            messageId:'<m@test.pl>',from:[{address:'a@test.pl'}],replyTo:[{address:'b@test.pl'}],
            to:[{address:'x@envi.com.pl'},{address:'z@test.pl'}]}}],
    };
    (connectMailbox as jest.Mock).mockResolvedValue(gateway);
    const loc = {uid:1,uidValidity:'1'} as any;
    expect(await fromSource({address:'x@envi.com.pl'} as any,loc,'REPLY_ALL',[])).toMatchObject({
        to:[{address:'b@test.pl'}],cc:[{address:'z@test.pl'}],bodyText:'\n\n> abc',
    });
    gateway.downloadRaw.mockResolvedValue(Buffer.from('a'));
    await expect(fromSource({} as any,loc,'FORWARD',[])).rejects.toMatchObject({status:409});
});
