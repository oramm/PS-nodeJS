import {fidmanPilot} from '../fidmanPilot';
import {agentRoutesFor} from '../../setup/Sessions/agentRouteTable';

const previous = process.env.FIDMAN_PILOT_JSON;
const context = {contractId:186, number:'A', name:'Test A'};
const second = {contractId:188, number:'B', name:'Test B'};
const config = {owner:125, contracts:[context, second]};
const version = 'a'.repeat(64);
const fileId = 'abc-A_1';
const read = {fileId, version};
const item = {...read, name:'A.pdf', mimeType:'application/pdf', caseType:75, readable:true};
const list = {...context, section:'documents', offset:0, total:2, next:null, skipped:1, incomplete:true,
    items:[item,{...item,fileId:'b',readable:false,version:null}]};
const documentRow = {...context, section:'document', ...read, fileName:item.name, offset:1, total:5, next:4, text:'abc'};
const enabled = jest.fn().mockResolvedValue(true);
const send = jest.fn();
const handler = fidmanPilot({enabled, send, target:()=>({baseUrl:'https://nowy.fidman.eu',token:'service'})});
beforeEach(()=>{process.env.FIDMAN_PILOT_JSON=JSON.stringify(config);});
afterEach(()=>{
    if(previous === undefined) delete process.env.FIDMAN_PILOT_JSON;
    else process.env.FIDMAN_PILOT_JSON = previous;
});

async function request(params: object={}, enviId=125) {
    const userData={isPersonAgent:true, enviId, personAgentPsDb:'ro', systemRoleName:'ENVI_MANAGER'};
    const res:any={locals:{authenticatedMachine:true}, setHeader:jest.fn(), status:jest.fn().mockReturnThis(), send:jest.fn()};
    await handler({method:'GET',params:{contractId:'186',offset:'0',...params},session:{userData},
        headers:{'x-envi-sb-agent-key':'agent','x-ps-person-id':'999'}} as any,res);
    return res;
}
function reply(row: object) {
    send.mockResolvedValueOnce(new Response(JSON.stringify({...row,private:'secret'})));
}

test('tylko właściciel pilota z właściwą parą kontraktów i ścisłymi parametrami',async()=>{
    for (const patch of [
        {contractId:'187'},{contractId:'0186'},{offset:'-1'},{offset:'01'},{offset:'10000001'},{offset:'0.0'},
        {offset:'1e2'},{fileId},{version},{...read,fileId:'a/b'},{...read,fileId:'x'.repeat(161)},
        {...read,version:version.toUpperCase()},{...read,version:version.slice(1)},{...read,section:'prices'},
    ]) expect((await request(patch)).status).toHaveBeenCalledWith(403);
    expect((await request({},126)).status).toHaveBeenCalledWith(403);
    enabled.mockResolvedValueOnce(false);
    expect((await request()).status).toHaveBeenCalledWith(403);
    process.env.FIDMAN_PILOT_JSON=JSON.stringify({...config,contracts:[context,{...second,contractId:187}]});
    expect((await request()).status).toHaveBeenCalledWith(403);
    process.env.FIDMAN_PILOT_JSON=JSON.stringify({...config,owner:126});
    expect((await request({},126)).status).toHaveBeenCalledWith(403);
    expect(send).not.toHaveBeenCalled();
    for(const pilot of [true,false]){
        expect(agentRoutesFor('ro',pilot,true).filter(r=>r.path.includes('/fidmanPilot/') && r.path.includes('/documents/')))
            .toHaveLength(pilot ? 2 : 0);
    }
});

test('lista i tekst bez obcych pól, tożsamość z sesji i ustalone adresy',async()=>{
    reply({...list,items:list.items.map(row=>({...row,token:'secret'}))});
    const result=await request();
    expect(result.setHeader).toHaveBeenCalledWith('Cache-Control','no-store');
    expect(result.send).toHaveBeenCalledWith(list);
    const url='https://nowy.fidman.eu/api/ps-sync/pilot-context/';
    const options=expect.objectContaining({redirect:'error',headers:{Authorization:'Bearer service','X-PS-Person-Id':'125'}});
    expect(send).toHaveBeenLastCalledWith(url+'186/documents/list/0',options);
    reply({...documentRow,...second});
    expect((await request({...read,offset:'1',contractId:'188'})).send).toHaveBeenCalledWith({...documentRow,...second});
    expect(send).toHaveBeenLastCalledWith(url+'188/documents/read/'+fileId+'/'+version+'/1',options);
});

test('błędny kontrakt lub plik nie zwraca treści',async()=>{
    for(const patch of [second,{number:'B'},{name:'B'},{fileId:'other'}]){
        reply({...documentRow,...patch});
        expect((await request({...read,offset:'1'})).status).toHaveBeenCalledWith(403);
    }
});

test('uszkodzona lub zbyt duża odpowiedź zostaje odrzucona',async()=>{
    for(const patch of [{offset:2},{next:0},{total:1},{section:'contract'},{skipped:-1},{incomplete:'yes'},
        {items:[{...item,caseType:9}],total:1},{items:Array(31).fill(item),total:31},{items:[{...item,version:null}],total:1},{extra:'x'.repeat(1048576)}]){
        reply({...list,...patch});
        expect((await request()).status).toHaveBeenCalledWith(503);
    }
    for(const patch of [{version:'b'.repeat(64)},{offset:0},{next:null},{text:'x'.repeat(12001),total:12002,next:null}]){
        reply({...documentRow,...patch});
        expect((await request({...read,offset:'1'})).status).toHaveBeenCalledWith(503);
    }
});

test('błędy usługi nie ujawniają danych upstream',async()=>{
    for(const status of [403,409,422,503,302,500]){
        send.mockResolvedValueOnce(new Response('secret',{status}));
        const res=await request(read);
        expect(res.status).toHaveBeenCalledWith([403,409,422].includes(status) ? status : 503);
        expect(JSON.stringify(res.send.mock.calls)).not.toContain('secret');
    }
});
