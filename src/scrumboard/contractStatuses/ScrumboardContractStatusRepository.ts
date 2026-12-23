import BaseRepository from '../../repositories/BaseRepository';
import PlanningRepository from '../../topics/PlanningRepository';
import ScrumboardContractStatus from './ScrumboardContractStatus';

export interface ScrumboardContractStatusSearchParams {
    contractId?: number;
}

/** Flaga "Omówiony na planowaniu" w bieżącym tygodniu. Dane trzyma PlanningRepository, wspólnie z trybem planowania. */
export default class ScrumboardContractStatusRepository extends BaseRepository<ScrumboardContractStatus> {
    constructor() {
        super('PlanningReviews');
    }

    protected mapRowToModel(row: any): ScrumboardContractStatus {
        return new ScrumboardContractStatus({
            contractId: row.contractId,
            discussed: true,
            discussedAt: row.discussedOn,
            discussedByPersonId: row.personId,
        });
    }

    async find(
        searchParams: ScrumboardContractStatusSearchParams = {}
    ): Promise<ScrumboardContractStatus[]> {
        const rows = await PlanningRepository.discussedContracts();
        return rows
            .filter((row) => !searchParams.contractId || row.contractId === searchParams.contractId)
            .map((row) => this.mapRowToModel(row));
    }

    async setDiscussed(
        contractId: number,
        discussed: boolean,
        personId?: number | null
    ): Promise<ScrumboardContractStatus> {
        await PlanningRepository.save([contractId], discussed ? 'discussed' : null, null, personId ?? null);
        const [status] = await this.find({ contractId });
        return status ?? new ScrumboardContractStatus({ contractId, discussed: false });
    }

    /** Zeruje flagi bieżącego tygodnia; wcześniejsze omówienia zostają w historii. */
    async resetAll(): Promise<void> {
        await PlanningRepository.reset();
    }
}
