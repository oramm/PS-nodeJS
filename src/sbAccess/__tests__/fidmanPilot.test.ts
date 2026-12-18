import {fidmanPilot,pilotContracts} from '../fidmanPilot';
import {agentRoutesFor} from '../../setup/Sessions/agentRouteTable';

const config = {owner:98760, contracts:[
    {contractId:90001,number:'XX-A',name:'Example A'},
    {contractId:90002,number:'XX-B',name:'Example B'},
]};
const previous = process.env.FIDMAN_PILOT_JSON;
beforeEach(()=>{process.env.FIDMAN_PILOT_JSON=JSON.stringify(config)});
afterEach(()=>{
    if(previous===undefined) delete process.env.FIDMAN_PILOT_JSON;
    else process.env.FIDMAN_PILOT_JSON=previous;
});
test('brak ustawień, błędna lista albo duplikat wyłączają pilota',()=>{
    for (const raw of ['', 'bad', 'null', ...[[], [null,null], [config.contracts[0]], [config.contracts[0],config.contracts[0]], [...config.contracts,{}]].map(contracts=>JSON.stringify({...config,contracts}))]){
        process.env.FIDMAN_PILOT_JSON=raw;
        expect(pilotContracts(config.owner)).toBeUndefined();
    }
});
test('pilot nie ujawnia trasy innym osobom',()=>{
    for(const id of [98760,98761,undefined]) expect(agentRoutesFor('ro',!!pilotContracts(id)).some(r=>r.path.includes('fidmanPilot'))).toBe(id===98760);
});
test('pilot sprawdza właściciela i obie strony odpowiedzi, bez danych dodatkowych',async()=>{
    const send=jest.fn(),enabled=jest.fn().mockResolvedValue(true);
    const handler=fidmanPilot({enabled,send,target:()=>({baseUrl:'https://nowy.fidman.eu',token:'service'})});
    const user={isPersonAgent:true,enviId:98760,personAgentPsDb:'ro',systemRoleName:'ENVI_MANAGER'};
    const run=async(id:string,patch={},method='GET',verified=true,section?:string)=>{
        const res:any={locals:{authenticatedMachine:verified},setHeader:jest.fn(),status:jest.fn().mockReturnThis(),send:jest.fn()};
        await handler({method,params:{contractId:id,section},session:{userData:{...user,...patch}},headers:{'x-envi-sb-agent-key':'agent'}} as any,res);
        return res;
    };
    for(const patch of [{enviId:98761},{isPersonAgent:false},{systemRoleName:'EXTERNAL_USER'},{personAgentPsDb:'none'}]) expect((await run('90001',patch)).status).toHaveBeenCalledWith(403);
    for(const id of ['1','090001','90003','90002/other']) expect((await run(id)).status).toHaveBeenCalledWith(403);
    expect((await run('90002',{},'POST')).status).toHaveBeenCalledWith(403);
    expect((await run('90001',{},'GET',false)).status).toHaveBeenCalledWith(403);
    enabled.mockResolvedValueOnce(false);
    expect((await run('90002')).status).toHaveBeenCalledWith(403);
    const read=(section:string)=>run('90001',{},'GET',true,section);
    for(const section of ['files','__proto__','constructor','psp/other','']) expect((await read(section)).status).toHaveBeenCalledWith(403);
    expect((await run('90001',{enviId:98761},'GET',true,'psp')).status).toHaveBeenCalledWith(403);
    expect((await run('90003',{},'GET',true,'psp')).status).toHaveBeenCalledWith(403);
    expect(send).not.toHaveBeenCalled();
    const context=config.contracts[0];
    const reply=(patch:object)=>send.mockResolvedValueOnce({status:200,json:async()=>({...context,section:'psp',total:0,items:[],...patch})});
    for(const section of ['contract','psp','annexes','prices','quantities','materials']){
        reply({section});
        expect((await read(section)).send).toHaveBeenCalledWith({...context,section,total:0,items:[]});
        expect(send).toHaveBeenLastCalledWith('https://nowy.fidman.eu/api/ps-sync/pilot-context/90001/'+section,expect.objectContaining({redirect:'error'}));
    }
    const psp = {kind:'PRZEJSCIOWE_SWIADECTWO_PLATNOSCI',number:3,issuedOn:'2026-03-10',documentState:'DONE',settledValue:1400,periodCount:1,periodFrom:'2026-02-01',periodTo:'2026-02-28'};
    reply({total:1,items:[{...psp,fileId:'secret'}], private:true});
    expect((await read('psp')).send).toHaveBeenCalledWith({...context,section:'psp',total:1,items:[psp]});
    for(const patch of [{section:'contract'},{total:-1},{total:1},{total:1,items:[{}]},{total:1,items:[{...psp,number:{}}]},{total:1,items:[{...psp,kind:'x'.repeat(251)}]},{total:31,items:Array(31).fill(psp)}]){
        reply(patch);
        expect((await read('psp')).status).toHaveBeenCalledWith(503);
    }
    reply({contractId:90002});
    expect((await read('psp')).status).toHaveBeenCalledWith(403);
    for(const row of [{contractId:90001,number:'XX-A',name:'Example A'},{contractId:90002,number:'XX-B',name:'Example B'}]){
        send.mockResolvedValueOnce({status:200,json:async()=>({...row,private:true})});
        expect((await run(String(row.contractId))).send).toHaveBeenCalledWith(row);
    }
    send.mockResolvedValueOnce({status:200,json:async()=>({contractId:90001,number:'XX-A',name:'Dane legacy'})});
    expect((await run('90001')).status).toHaveBeenCalledWith(403);
    send.mockResolvedValueOnce({status:500});
    expect((await run('90001')).status).toHaveBeenCalledWith(503);
    expect(JSON.stringify(send.mock.calls)).not.toContain('agent');
});
