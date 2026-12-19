import {fidmanPilot} from '../fidmanPilot';
import {agentRoutesFor} from '../../setup/Sessions/agentRouteTable';

const previous = process.env.FIDMAN_PILOT_JSON;
const context = {contractId:186, number:'Test 0', name:'Kontrakt testowy 0'};
const config = {owner:125, proposals:true, contracts:[context,{contractId:188, number:'Test 1', name:'Test 1 02092026'}]};
const source = {fileId:'A', version:'a'.repeat(64), name:'Test.txt'};
const item = {id:'a',title:'A',kind:'document',party:'engineer',predecessors:[],objects:[],deadline:'',
    sourceRefs:[{fileId:'A',excerpt:'test'}],assignments:[]};
const payload = {title:'Example',sources:[source],items:[item],gaps:[]};
const draft = {baseVersion:0,previousVersion:0,payload};
const latest = {version:1,baseVersion:0,authorId:125,createdAt:new Date().toISOString(),approvedBy:null,approvedAt:null,payload};
const state = {...context,section:'proposals',latest,approved:null};
const enabled = jest.fn().mockResolvedValue(true);
const send = jest.fn();
const handler = fidmanPilot({enabled,send,target:()=>({baseUrl:'https://nowy.fidman.eu',token:'service'})},true);
beforeEach(()=>{process.env.FIDMAN_PILOT_JSON=JSON.stringify(config);send.mockReset();});
afterEach(()=>{
    if(previous === undefined) delete process.env.FIDMAN_PILOT_JSON;
    else process.env.FIDMAN_PILOT_JSON=previous;
});

async function request(method='POST',level='rw',body:unknown=draft,enviId=125,contractId='186'){
    const userData={isPersonAgent:true,enviId,personAgentPsDb:level,systemRoleName:'ENVI_MANAGER'};
    const res:any={locals:{authenticatedMachine:true},setHeader:jest.fn(),status:jest.fn().mockReturnThis(),send:jest.fn()};
    await handler({method,params:{contractId},session:{userData},body,headers:{
        'x-envi-sb-agent-key':'agent','x-ps-person-id':'999'}} as any,res);
    return res;
}

test('disabled by default, owner only, no write on read-only key or outside pilot', async()=>{
    expect(agentRoutesFor('rw',true,true).some(r=>r.path.endsWith('/proposals'))).toBe(false);
    expect(agentRoutesFor('ro',true,true,true).filter(r=>r.path.endsWith('/proposals') && r.allowed).map(r=>r.method)).toEqual(['GET']);
    for(const result of [await request('POST','ro'),await request('POST','rw',draft,126),
        await request('POST','rw',draft,125,'187'),await request('PUT')])
        expect(result.status).toHaveBeenCalledWith(403);
    enabled.mockResolvedValueOnce(false);
    expect((await request()).status).toHaveBeenCalledWith(403);
    process.env.FIDMAN_PILOT_JSON=JSON.stringify({...config,proposals:undefined});
    expect((await request()).status).toHaveBeenCalledWith(403);
    expect((await request('GET')).status).toHaveBeenCalledWith(403);
    expect(send).not.toHaveBeenCalled();
});

test('reject author or decision injection, oversized or malformed drafts',async()=>{
    for(const body of [{...draft,authorId:125},{...draft,payload:{...payload,items:[{...item,approved:true}]}},
        {...draft,baseVersion:-1},{...draft,payload:{...payload,title:'ę'.repeat(33000)}},null])
        expect((await request('POST','rw',body)).status).toHaveBeenCalledWith(422);
    expect(send).not.toHaveBeenCalled();
});

test('fixed path, session identity, draft only, no upstream extra fields',async()=>{
    for(const method of ['GET','POST']){
        send.mockResolvedValueOnce(new Response(JSON.stringify({...state,private:'secret'})));
        const result=await request(method,method==='GET'?'ro':'rw');
        expect(result.send).toHaveBeenCalledWith(state);
        const [url,opts]=send.mock.calls[send.mock.calls.length - 1];
        expect(url).toBe('https://nowy.fidman.eu/api/ps-sync/pilot-context/186/proposals');
        expect(opts.headers['X-PS-Person-Id']).toBe('125');
        expect(opts.body).toBe(method==='POST'?JSON.stringify(draft):undefined);
        expect(opts.method ?? 'GET').toBe(method);
        expect(opts.redirect).toBe('error');
    }
});

test('no retries, no private details in errors, reject foreign context',async()=>{
    for (const status of [403,409,422,503]){
        send.mockResolvedValueOnce(new Response('secret',{status}));
        const res=await request();
        expect(res.status).toHaveBeenCalledWith(status);
        expect(JSON.stringify(res.send.mock.calls)).not.toContain('secret');
    }
    send.mockResolvedValueOnce(new Response(JSON.stringify({...state,contractId:188})));
    expect((await request()).status).toHaveBeenCalledWith(403);
    send.mockResolvedValueOnce(new Response(JSON.stringify({...state,latest:{...latest,private:'secret'}})));
    expect((await request()).status).toHaveBeenCalledWith(503);
    expect(send).toHaveBeenCalledTimes(6);
});

const group = {id:'decision',title:'Rozstrzygnięcie',options:['a','b'],selected:null};
const steps = ['a','b','c','d'].map(id => ({...item,id,party:'undetermined'}));

test.each(config.contracts)('open and selected alternatives round trip on $number', async contract => {
    const data = {...payload,items:steps,choices:[group,{...group,id:'other',options:['c','d'],selected:'d'}]};
    const expected = {...state,...contract,latest:{...latest,payload:data}};
    for (const method of ['GET','POST']) {
        send.mockResolvedValueOnce(new Response(JSON.stringify(expected)));
        const result = await request(method,'rw',{...draft,payload:data},125,String(contract.contractId));
        expect(result.send).toHaveBeenCalledWith(expected);
    }
    expect(JSON.parse(send.mock.calls[1][1].body).payload).toEqual(data);
});

test('reject unknown or repeated options and ambiguous decisions',async()=>{
    for (const choices of [null,[{...group,options:['a']}],[{...group,options:['a','a']}],
        [{...group,options:['a','foreign']}],[{...group,selected:'d'}],[{...group,selected:['a','b']}],
        [group,{...group,id:'other',options:['b','c']}],[group,{...group,options:['c','d']}],
        [{...group,approved:true}]]) {
        const res = await request('POST','rw',{...draft,payload:{...payload,items:steps,choices}});
        expect(res.status).toHaveBeenCalledWith(422);
    }
    expect(send).not.toHaveBeenCalled();
});
