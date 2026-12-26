import type {Request,Response as ExpressResponse} from 'express';
import { fidmanWorkspace, workspaceRoleEnabled } from '../fidmanWorkspace';
import { agentRoutesFor, agentRefusalReason } from '../../setup/Sessions/agentRouteTable';

const previous = process.env.FIDMAN_WORKSPACE_READ;
beforeEach(() => { process.env.FIDMAN_WORKSPACE_READ = '1'; });
afterEach(() => {
    if (previous === undefined) delete process.env.FIDMAN_WORKSPACE_READ;
    else process.env.FIDMAN_WORKSPACE_READ = previous;
});

const row = {reference:'P1', name:'Obiekt', state:null, projectNumber:1};
const page = {kind:'tender', id:48, section:'tender', offset:30, total:31, items:[row]};
const user = {isPersonAgent:true, enviId:22, systemRoleName:'ENVI_EMPLOYEE', personAgentPsDb:'ro'};
const params = {kind:'tender', id:'48', section:'tender', offset:'30'};

async function run(changes: {
    query?:Partial<typeof params>; who?:Partial<typeof user>; enabled?:boolean; eag?:boolean; machine?:boolean;
    method?:string; body?:unknown; status?:number; baseUrl?:string; key?:string;
} = {}) {
    const req = {
        method:changes.method ?? 'GET', params:{...params,...changes.query},
        headers:{'x-envi-sb-agent-key':changes.key ?? 'fixture','x-ps-person-id':'1','x-ps-system-role':'ADMIN'},
        session:{userData:{...user,...changes.who}},
    } as unknown as Request;
    const res = { locals:{authenticatedMachine:changes.machine??true}, setHeader:jest.fn(),
        status:jest.fn().mockReturnThis(), send:jest.fn() };
    const send = jest.fn(async (_url: unknown, _options?:RequestInit) =>
        new Response(JSON.stringify(changes.body??page),{status:changes.status??200}));
    const target = () => ({baseUrl:changes.baseUrl??'https://nowy.fidman.eu',token:'test-only'});
    await fidmanWorkspace({enabled:async id=>id===22&&(changes.enabled??true),
        eagEnabled:async id=>id===22&&(changes.eag??true), send, target})(req,res as unknown as ExpressResponse);
    return {res,send};
}

test('tylko aktywna flaga, pracownicy i autoryzowany odczyt', async()=>{
    const route = '/fidmanWorkspace/tender/48/tender/30';
    expect(agentRefusalReason('ro','GET',route)).toBeUndefined();
    expect(agentRefusalReason('rw','POST',route)).toBeTruthy();
    for(const level of ['ro','rw'] as const) {
        expect(agentRoutesFor(level).some(r=>r.path.includes('fidmanWorkspace'))).toBe(false);
        expect(agentRoutesFor(level,false,false,false,false,true).filter(r=>r.path.includes('fidmanWorkspace')&&r.allowed)).toHaveLength(1);
    }
    for(const value of ['0','true','']) {
        process.env.FIDMAN_WORKSPACE_READ=value;
        expect(workspaceRoleEnabled('ADMIN')).toBe(false);
        expect((await run()).send).not.toHaveBeenCalled();
    }
});

test('tożsamość z sesji i zgodność całej strony',async()=>{
    for(const systemRoleName of ['ADMIN','ENVI_MANAGER','ENVI_EMPLOYEE']) {
        const {send,res}=await run({who:{systemRoleName}});
        expect(send).toHaveBeenCalledWith('https://nowy.fidman.eu/api/ps-sync/workspace/tender/48/tender/30',
            expect.objectContaining({method:'GET',redirect:'error',headers:{
                Authorization:'Bearer test-only','X-PS-Person-Id':'22','X-PS-System-Role':systemRoleName,
            }}));
        expect(res.send).toHaveBeenCalledWith(page);
    }
    const contract={...page,kind:'contract',section:'objects',items:[{id:'a',kind:'network',name:'P1',code:null}]};
    expect((await run({query:{kind:'contract',section:'objects'},who:{personAgentPsDb:'rw'},body:contract})).res.send).toHaveBeenCalledWith(contract);
});

test('brak trasy, klucza, roli, aktywnego konta lub poprawnego identyfikatora blokuje wywołanie',async()=>{
    for(const input of [{method:'POST'},{method:'HEAD'},{machine:false},{key:''},{enabled:false},
        {who:{isPersonAgent:false}},{who:{personAgentPsDb:'none'}},{who:{systemRoleName:'ENVI_COOPERATOR'}},
        {query:{id:'0'}},{query:{id:'01'}},{query:{offset:'-1'}},{query:{offset:'1.0'}},
        {query:{section:'contract'}},{query:{kind:'contract'}},{query:{kind:'contract',section:'__proto__'}}]){
        const {res,send}=await run(input);
        expect(send).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
    }
    expect((await run({baseUrl:'https://example.org'})).send).not.toHaveBeenCalled();
    const denied=await run({status:403});
    expect(denied.res.status).toHaveBeenCalledWith(403);
    expect(denied.send).toHaveBeenCalledTimes(1);
});

test('błędny kontekst i nadmiarowe dane nie trafiają do odpowiedzi',async()=>{
    for(const body of [{...page,id:2},{...page,kind:'contract'},{...page,section:'prices'},{...page,offset:0},
        {...page,total:33},{...page,items:Array(31).fill(row),total:61},{...page,secret:'x'},
        ...[{name:'x'},{...row,secret:'x'},{...row,name:['x']},{...row,name:'x'.repeat(251)}].map(item=>({...page,items:[item]}))]){
        const {res}=await run({body});
        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.send).toHaveBeenCalledWith({errorMessage:expect.any(String)});
    }
});

test('raport o postępie: własne ID, własna sekcja i stały zestaw pól',async()=>{
    const query={kind:'report',id:'12',section:'report',offset:'0'};
    const item={row:1,part:'Raport',subject:null,field:'Okres',value:'2026-11-01 – 2026-11-30',source:null};
    const body={...query,id:12,offset:0,total:1,items:[item]};
    const {send,res}=await run({query,body});
    expect(send).toHaveBeenCalledWith('https://nowy.fidman.eu/api/ps-sync/workspace/report/12/report/0',
        expect.objectContaining({method:'GET'}));
    expect(res.send).toHaveBeenCalledWith(body);
    const list={kind:'contract',id:147,section:'reports',offset:0,total:1,items:[{id:12,month:'2026-11',number:null,state:'szkic',acceptedOn:null}]};
    expect((await run({query:{kind:'contract',id:'147',section:'reports',offset:'0'},body:list})).res.send).toHaveBeenCalledWith(list);
    for(const change of [{id:'0'},{kind:'contract'},{kind:'tender'},{section:'reports'},{section:'cards'},{section:'tender'}])
        expect((await run({query:{...query,...change},body})).send).not.toHaveBeenCalled();
    expect((await run({query,body:{...body,items:[{...item,content:'x'}]}})).res.status).toHaveBeenCalledWith(503);
});

test('odebrane EAG zamyka tylko raporty o postępie',async()=>{
    const reports=[{kind:'report',id:'12',section:'report',offset:'0'},{kind:'contract',id:'147',section:'reports',offset:'0'}];
    for(const query of reports){
        const {res,send}=await run({query,eag:false});
        expect(send).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
    }
    expect((await run({eag:false})).res.send).toHaveBeenCalledWith(page);
    expect((await run({query:{kind:'contract',id:'147',section:'cards',offset:'0'},eag:false})).send).toHaveBeenCalledTimes(1);
});

test('katalog umów wymaga contract i zera, pozostałe sekcje dodatniego ID',async()=>{
    const query={kind:'contract',id:'0',section:'directory',offset:'30'};
    const item={id:123,number:'K/1',name:'Obiekt',project:null};
    const body={...query,id:0,offset:30,total:31,items:[item]};
    const {send,res}=await run({query,body});
    expect(send).toHaveBeenCalledWith('https://nowy.fidman.eu/api/ps-sync/workspace/contract/0/directory/30',
        expect.objectContaining({method:'GET'}));
    expect(res.send).toHaveBeenCalledWith(body);
    const empty={...body,items:[],total:30};
    expect((await run({query,body:empty})).res.send).toHaveBeenCalledWith(empty);
    for(const change of [{id:'00'},{id:'1'},{kind:'tender'},{section:'prices'},{section:'contract'},{offset:'-1'}]){
        const denied=await run({query:{...query,...change},body});
        expect(denied.send).not.toHaveBeenCalled();
        expect(denied.res.status).toHaveBeenCalledWith(403);
    }
    for(const input of [{enabled:false},{who:{systemRoleName:'ENVI_COOPERATOR'}},{machine:false},{method:'POST'}])
        expect((await run({query,body,...input})).send).not.toHaveBeenCalled();
    for(const change of [{id:0},{id:1.5},{id:2147483648},{id:'3'},{project:42},{internalCost:100}]){
        const invalid=await run({query,body:{...body,items:[{...item,...change}]}});
        expect(invalid.res.status).toHaveBeenCalledWith(503);
        expect(invalid.res.send).toHaveBeenCalledWith({errorMessage:expect.any(String)});
    }
});
