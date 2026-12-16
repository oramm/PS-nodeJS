import LetterEvent from './LetterEvent';
import LetterEventRepository, {
    LetterEventSearchParams,
} from './LetterEventRepository';
import Setup from '../../setup/Setup';

export default class LetterEventsController {
    private static instance: LetterEventsController;
    private repository: LetterEventRepository;

    constructor() {
        this.repository = new LetterEventRepository();
    }

    // Singleton pattern dla zachowania kompatybilności ze statycznymi metodami
    private static getInstance(): LetterEventsController {
        if (!this.instance) {
            this.instance = new LetterEventsController();
        }
        return this.instance;
    }

    /**
     * Pobiera listę zdarzeń listów
     * @param orConditions - warunki wyszukiwania połączone operatorem OR
     * @returns lista zdarzeń (instancje LetterEvent)
     */
    static async find(
        orConditions: LetterEventSearchParams[] = []
    ): Promise<LetterEvent[]> {
        const instance = this.getInstance();
        // Repository już zwraca zmapowane instancje LetterEvent
        return await instance.repository.find(orConditions);
    }

    /**
     * Dodaje nowe zdarzenie listu
     * ORKIESTRACJA: Oblicza versionNumber, wywołuje repository.addInDb()
     * Logika przeniesiona z LetterEvent.addNewController()
     */
    static async addNew(letterEvent: LetterEvent): Promise<void> {
        const instance = this.getInstance();

        try {
            // Numer wersji dotyczy tylko wysłania.
            if (letterEvent.eventType === Setup.LetterEventType.SENT) {
                const previousEvents = await this.find([
                    {
                        letterId: letterEvent.letterId,
                        eventType: Setup.LetterEventType.SENT,
                    },
                ]);
                letterEvent.versionNumber = previousEvents.length + 1;
            }

            console.group('Creating new LetterEvent');
            // Użyj Repository zamiast letterEvent.addInDb()
            await instance.repository.addInDb(letterEvent);
            // LastUpdated wypełnia baza, ale wartość nie wraca do obiektu w pamięci.
            // Bez tego lista pism pokazuje "Invalid date" tuż po rejestracji.
            letterEvent._lastUpdated = new Date().toISOString();
            console.log('LetterEvent added to db');
            console.groupEnd();
        } catch (err) {
            // Sprzątamy tylko to, co faktycznie powstało. Bezwarunkowe `delete`
            // wywracało się tu na własnym `if (!letterEvent.id) throw` i to TEN
            // błąd wychodził na zewnątrz zamiast prawdziwej przyczyny — a linijka
            // `throw err` niżej nie miała szansy się wykonać. Ponieważ zdarzenie
            // zakładane jest na samym końcu rejestracji pisma, mylny komunikat
            // trafiał prosto do użytkownika, razem z wycofaniem całego pisma.
            if (letterEvent.id) {
                try {
                    await this.delete(letterEvent);
                } catch (deleteErr) {
                    console.error(
                        `LetterEvent ${letterEvent.id}: nie udało się wycofać zdarzenia po błędzie zapisu:`,
                        deleteErr
                    );
                }
            }
            throw err;
        }
    }

    /**
     * Edytuje istniejące zdarzenie listu
     */
    static async edit(letterEvent: LetterEvent): Promise<void> {
        try {
            console.group('Editing LetterEvent');
            const instance = this.getInstance();
            await instance.repository.editInDb(letterEvent);
            console.log('LetterEvent edited in db');
            console.groupEnd();
        } catch (err) {
            console.log('LetterEvent edit error');
            throw err;
        }
    }

    /**
     * Usuwa zdarzenie listu
     */
    static async delete(letterEvent: LetterEvent): Promise<void> {
        if (!letterEvent.id) throw new Error('No letterEvent id');
        const instance = this.getInstance();

        await instance.repository.deleteFromDb(letterEvent);
    }
}
