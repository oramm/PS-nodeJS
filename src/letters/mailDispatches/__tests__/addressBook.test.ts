jest.mock('../../../tools/ToolsDb', () => ({ sqlToString: (value: string) => value, getQueryCallbackAsync: jest.fn() }));
import ToolsDb from '../../../tools/ToolsDb';
import { mergeAddresses } from '../addressBook';
import Controller from '../MailDispatchController';

test('osoba, podmiot i poczta dają jeden wpis; śmieci z pól odpadają', () => {
    const book = mergeAddresses({
        persons: [{ name: 'Jan', surname: 'Kowalski', email: 'Jan@firma.pl', position: 'Prezes', entity: 'Firma Sp. z o.o.' }],
        entities: [{ name: 'Firma Sp. z o.o.', email: 'biuro@firma.pl; sekretariat@firma.pl' }, { name: 'Zły', email: 'x@y.p (dopisek)' }, { name: 'Firma', email: 'jan@firma.pl. ' }],
        mails: [{ mailboxId: 4, from: 'Kowalski Jan <jan@firma.pl>', to: "'Anna Nowak' <anna@gmina.pl>, brak", cc: null },
            { mailboxId: 4, from: 'anna@gmina.pl <anna@gmina.pl>', to: null, cc: 'no-reply@x.pl, "Lis, Ewa" <ewa@x.pl>' }, { mailboxId: 9, from: 'jan@firma.pl', to: '', cc: '' }],
    });
    expect(book).toEqual([
        { address: 'jan@firma.pl', name: 'Jan Kowalski', note: 'Prezes · Firma Sp. z o.o.', boxes: { 4: 1, 9: 1 } },
        { address: 'biuro@firma.pl', name: 'Firma Sp. z o.o.', note: '', boxes: {} },
        { address: 'sekretariat@firma.pl', name: 'Firma Sp. z o.o.', note: '', boxes: {} },
        { address: 'x@y.p', name: 'Zły', note: '', boxes: {} },
        { address: 'anna@gmina.pl', name: 'Anna Nowak', note: '', boxes: { 4: 2 } },
        { address: 'ewa@x.pl', name: 'Lis, Ewa', note: '', boxes: { 4: 1 } },
    ]);
});

test('adresy z poczty tylko ze skrzynek osoby; bez skrzynki do wysyłki odmowa', async () => {
    const query = ToolsDb.getQueryCallbackAsync as jest.Mock;
    query.mockResolvedValue([]);
    const controller = Controller.shared as any;
    const boxes = jest.spyOn(controller, 'boxes').mockResolvedValue([{ id: 4 }, { id: 9 }]);
    await expect(controller.addresses({ user: {} })).resolves.toEqual([]);
    const mails = query.mock.calls.find(([sql]) => sql.includes('MailboxMessages'))!;
    expect(mails[0]).toContain('mm.MailboxId IN (?)');
    expect(mails[2]).toEqual([[4, 9]]);
    query.mockClear();
    boxes.mockResolvedValue([]);
    await expect(controller.addresses({ user: {} })).rejects.toMatchObject({ status: 403 });
    expect(query).not.toHaveBeenCalled();
});
