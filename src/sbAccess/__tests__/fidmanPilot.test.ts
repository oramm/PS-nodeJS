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
    const run=async(id:string,patch={},method='GET',verified=true)=>{
        const res:any={locals:{authenticatedMachine:verified},setHeader:jest.fn(),status:jest.fn().mockReturnThis(),send:jest.fn()};
        await handler({method,params:{contractId:id},session:{userData:{...user,...patch}},headers:{'x-envi-sb-agent-key':'agent'}} as any,res);
        return res;
    };
    for(const patch of [{enviId:98761},{isPersonAgent:false},{systemRoleName:'EXTERNAL_USER'},{personAgentPsDb:'none'}]) expect((await run('90001',patch)).status).toHaveBeenCalledWith(403);
    for(const id of ['1','090001','90003','90002/other']) expect((await run(id)).status).toHaveBeenCalledWith(403);
    expect((await run('90002',{},'POST')).status).toHaveBeenCalledWith(403);
    expect((await run('90001',{},'GET',false)).status).toHaveBeenCalledWith(403);
    enabled.mockResolvedValueOnce(false);
    expect((await run('90002')).status).toHaveBeenCalledWith(403);
    expect(send).not.toHaveBeenCalled();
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
