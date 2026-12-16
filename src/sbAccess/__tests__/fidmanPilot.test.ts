import {fidmanPilot} from '../fidmanPilot';
import {agentRoutesFor} from '../../setup/Sessions/agentRouteTable';

test('pilot nie ujawnia trasy innym osobom',()=>{
    for(const id of [125,126,undefined]) expect(agentRoutesFor('ro',id).some(r=>r.path.includes('fidmanPilot'))).toBe(id===125);
});
test('pilot sprawdza właściciela i obie strony odpowiedzi, bez danych dodatkowych',async()=>{
    const send=jest.fn(),enabled=jest.fn().mockResolvedValue(true);
    const handler=fidmanPilot({enabled,send,target:()=>({baseUrl:'https://nowy.fidman.eu',token:'service'})});
    const user={isPersonAgent:true,enviId:125,personAgentPsDb:'ro',systemRoleName:'ENVI_MANAGER'};
    const run=async(id:string,patch={},method='GET',verified=true)=>{
        const res:any={locals:{authenticatedMachine:verified},setHeader:jest.fn(),status:jest.fn().mockReturnThis(),send:jest.fn()};
        await handler({method,params:{contractId:id},session:{userData:{...user,...patch}},headers:{'x-envi-sb-agent-key':'agent'}} as any,res);
        return res;
    };
    for(const patch of [{enviId:126},{isPersonAgent:false},{systemRoleName:'EXTERNAL_USER'},{personAgentPsDb:'none'}]) expect((await run('186',patch)).status).toHaveBeenCalledWith(403);
    for(const id of ['1','0186','189','188/other']) expect((await run(id)).status).toHaveBeenCalledWith(403);
    expect((await run('188',{},'POST')).status).toHaveBeenCalledWith(403);
    expect((await run('186',{},'GET',false)).status).toHaveBeenCalledWith(403);
    enabled.mockResolvedValueOnce(false);
    expect((await run('188')).status).toHaveBeenCalledWith(403);
    expect(send).not.toHaveBeenCalled();
    for(const row of [{contractId:186,number:'Test 0',name:'Kontrakt testowy 0'},{contractId:188,number:'Test 1',name:'Test 1 02092026'}]){
        send.mockResolvedValueOnce({status:200,json:async()=>({...row,private:true})});
        expect((await run(String(row.contractId))).send).toHaveBeenCalledWith(row);
    }
    send.mockResolvedValueOnce({status:200,json:async()=>({contractId:186,number:'Test 0',name:'Dane legacy'})});
    expect((await run('186')).status).toHaveBeenCalledWith(403);
    send.mockResolvedValueOnce({status:500});
    expect((await run('186')).status).toHaveBeenCalledWith(503);
    expect(JSON.stringify(send.mock.calls)).not.toContain('agent');
});
