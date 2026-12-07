import { LetterData } from '../../types/types';
import { isCasesOnlyEdit, LetterDbEditContext, stampDispatchDate } from '../letterEditScope';

const dbContext = (
    extra: Partial<LetterDbEditContext> = {}
): LetterDbEditContext => ({
    id: 6119,
    projectId: 1,
    isOur: true,
    number: '6119',
    description: 'Opis pisma',
    creationDate: '2026-07-30',
    registrationDate: '2026-07-30',
    gdDocumentId: 'doc-1',
    gdFolderId: 'letter-folder-1',
    entityKeys: ['MAIN:659'],
    ...extra,
});

const payload = (extra: Record<string, unknown> = {}): LetterData =>
    ({
        id: 6119,
        number: 6119,
        description: 'Opis pisma',
        creationDate: '2026-07-30',
        registrationDate: '2026-07-30',
        _entitiesMain: [{ id: 659 }],
        _entitiesCc: [],
        _cases: [{ id: 20 }],
        ...extra,
    } as unknown as LetterData);

describe('isCasesOnlyEdit', () => {
    it('rozpoznaje edycję, która zmienia wyłącznie sprawy', () => {
        // payload różni się od bazy tylko listą spraw
        expect(isCasesOnlyEdit(dbContext(), payload(), 0)).toBe(true);
    });

    it('nie daje się zwieść typowi liczbowemu numeru z payloadu', () => {
        expect(isCasesOnlyEdit(dbContext({ number: '6119' }), payload(), 0)).toBe(
            true
        );
    });

    it('wykrywa zmianę opisu', () => {
        expect(
            isCasesOnlyEdit(dbContext(), payload({ description: 'Nowy opis' }), 0)
        ).toBe(false);
    });

    it('wykrywa zmianę numeru', () => {
        expect(isCasesOnlyEdit(dbContext(), payload({ number: 9999 }), 0)).toBe(
            false
        );
    });

    it('wykrywa zmianę daty utworzenia, także gdy baza zwraca obiekt Date', () => {
        expect(
            isCasesOnlyEdit(
                dbContext({ creationDate: new Date(2026, 6, 30) as any }),
                payload(),
                0
            )
        ).toBe(true);
        expect(
            isCasesOnlyEdit(
                dbContext({ creationDate: new Date(2026, 6, 30) as any }),
                payload({ creationDate: '2026-08-01' }),
                0
            )
        ).toBe(false);
    });

    it('wykrywa zmianę daty rejestracji', () => {
        expect(
            isCasesOnlyEdit(
                dbContext(),
                payload({ registrationDate: '2026-08-05' }),
                0
            )
        ).toBe(false);
    });

    it('wykrywa dodanie podmiotu', () => {
        expect(
            isCasesOnlyEdit(
                dbContext(),
                payload({ _entitiesMain: [{ id: 659 }, { id: 660 }] }),
                0
            )
        ).toBe(false);
    });

    it('wykrywa podmianę podmiotu przy tej samej ich liczbie', () => {
        expect(
            isCasesOnlyEdit(
                dbContext(),
                payload({ _entitiesMain: [{ id: 777 }] }),
                0
            )
        ).toBe(false);
    });

    it('wykrywa zmianę roli podmiotu (MAIN na CC)', () => {
        expect(
            isCasesOnlyEdit(
                dbContext(),
                payload({ _entitiesMain: [], _entitiesCc: [{ id: 659 }] }),
                0
            )
        ).toBe(false);
    });

    it('nie pomija Dysku, gdy w żądaniu są załączniki', () => {
        expect(isCasesOnlyEdit(dbContext(), payload(), 1)).toBe(false);
    });

    it('nie pomija Dysku, gdy pisma nie ma w bazie', () => {
        expect(isCasesOnlyEdit(undefined, payload(), 0)).toBe(false);
    });
});

describe('stampDispatchDate - data nadania przy wysyłce', () => {
    // 23:30 UTC 7 grudnia to już 8 grudnia w Polsce
    const now = new Date('2026-12-07T23:30:00Z');
    const sent = () => payload({ status: 'Wysłany', registrationDate: '2026-11-27' });

    it('pismo wychodzące przechodzi na Wysłany bez podanej daty: data nadania = dziś w Polsce', () => {
        const letter = sent();
        const fields = stampDispatchDate(letter, dbContext({ status: 'Zatwierdzony' }), ['status'], now);
        expect(fields).toEqual(['status', 'registrationDate']);
        expect(letter.registrationDate).toBe('2026-12-08');
    });

    it.each([
        ['data podana jawnie', ['status', 'registrationDate'], dbContext({ status: 'Zatwierdzony' }), sent()],
        ['okno edycji bez listy pól', undefined, dbContext({ status: 'Zatwierdzony' }), sent()],
        ['pismo było już wysłane', ['status'], dbContext({ status: 'Wysłany' }), sent()],
        ['inny status', ['status'], dbContext({ status: 'Utworzony' }), payload({ status: 'Zatwierdzony', registrationDate: '2026-11-27' })],
        ['pismo przychodzące', ['status'], dbContext({ isOur: false, status: '' }), sent()],
        ['lista pól bez statusu', ['description'], dbContext({ status: 'Zatwierdzony' }), sent()],
    ])('bez zmian: %s', (_label, fields, context, letter) => {
        expect(stampDispatchDate(letter, context, fields as string[] | undefined, now)).toBe(fields);
        expect(letter.registrationDate).toBe('2026-11-27');
    });
});
