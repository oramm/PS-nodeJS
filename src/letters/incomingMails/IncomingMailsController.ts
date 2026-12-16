import BaseController from '../../controllers/BaseController';
import PersonsController from '../../persons/PersonsController';
import { UserData } from '../../types/sessionTypes';
import CorrespondenceController from './CorrespondenceController';
import IncomingMail from './IncomingMail';
import IncomingMailRepository, {
    IncomingMailSearchParams,
} from './IncomingMailRepository';

/** Kod błędu MySQL/MariaDB dla naruszenia klucza unikalnego */
const DUPLICATE_ENTRY_ERRNO = 1062;

export type IncomingMailRegistrationResult = {
    /** false = ten mail był już przerobiony; wynik jest pominięciem, nie sukcesem */
    isNew: boolean;
    mail: IncomingMail;
};

export default class IncomingMailsController extends BaseController<
    IncomingMail,
    IncomingMailRepository
> {
    private static instance: IncomingMailsController;

    constructor() {
        super(new IncomingMailRepository());
    }

    private static getInstance(): IncomingMailsController {
        if (!this.instance) this.instance = new IncomingMailsController();
        return this.instance;
    }

    static async find(
        orConditions: IncomingMailSearchParams[] = []
    ): Promise<IncomingMail[]> {
        return await this.getInstance().repository.find(orConditions);
    }

    /**
     * Rejestruje kopertę albo oddaje tę, która już jest.
     *
     * Rozstrzyga o tym baza, nie sprawdzenie przed zapisem: `SELECT` przed `INSERT` przepuściłby
     * dwa równoległe skany tej samej skrzynki. Jedynym strażnikiem jest `UNIQUE` na `MessageId`,
     * a duplikat klucza to normalny wynik, nie awaria.
     *
     * `isNew=false` znaczy „ten mail był już przerobiony”. Wywołujący ma wtedy pominąć rejestrację
     * pisma — chyba że koperta nie ma jeszcze żadnego pisma (`_lettersCount = 0`), bo to jest
     * ścieżka reklasyfikacji z G-PRZ-5: mail zarejestrowany bez pisma dostaje pismo później,
     * przy tej samej kopercie.
     */
    static async register(
        mail: IncomingMail,
        userData: UserData
    ): Promise<IncomingMailRegistrationResult> {
        if (/^<ps-[^<>@\s]+@envi\.com\.pl>$/i.test(mail.messageId)) {
            const [existing] = await this.find([{messageId:mail.messageId}]);
            return {isNew:false,mail:{id:existing?.id} as IncomingMail};
        }
        const instance = this.getInstance();
        const _editor = await PersonsController.getPersonFromSessionUserData(
            userData
        );
        mail._editor = _editor;
        mail.editorId = _editor.id;
        mail.agentRegisteredAt = IncomingMail.toSqlDateTime(new Date());

        try {
            await instance.repository.addInDb(mail);
            mail._lettersCount = 0;
            return { isNew: true, mail };
        } catch (error: any) {
            if (
                error?.errno !== DUPLICATE_ENTRY_ERRNO &&
                error?.code !== 'ER_DUP_ENTRY'
            )
                throw error;

            const [existing] = await instance.repository.find([
                { messageId: mail.messageId },
            ]);
            if (!existing) throw error;

            // Korespondencja skrzynki projektu (CorrespondenceController.envelopeFor): bez czytelnej kopii wołający dostaje
            // samo `id` i `isNew:false` - bez koperty, bez liczby pism i bez przejmowania. Z czytelną kopią - jej adresaci
            // i jej skrzynka, nie wspólne pola koperty (mogły przyjść z kopii innej skrzynki).
            const envelope = await CorrespondenceController.envelopeFor(userData, existing.id!);
            if (!envelope) return { isNew: false, mail: { id: existing.id } as IncomingMail };
            if (envelope !== 'legacy') Object.assign(existing, envelope);

            // Wiersz założyła synchronizacja poczty (AgentRegisteredAt NULL): dla skilla to nowy mail,
            // dopóki nie ma pisma. Przejęcie jest atomowe - wygrywa jedno wywołanie.
            if (
                !existing.agentRegisteredAt &&
                !existing._lettersCount &&
                (await instance.repository.claimForAgent(existing.id!, _editor.id!))
            )
                return { isNew: true, mail: existing };

            return { isNew: false, mail: existing };
        }
    }
}
