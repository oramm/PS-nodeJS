import { readdirSync, readFileSync } from 'fs';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import express from 'express';
import multer from 'multer';
import { utf8FileNames, utf8Name } from '../uploadedNames';

const asMulter = (name: string) => Buffer.from(name, 'utf8').toString('latin1');

test('polska nazwa wraca do UTF-8, a poprawna zostaje bez zmian', () => {
    for (const name of ['Zał. 1 Oświadczenie końcowe.pdf', 'Protokół.pdf', 'Faktura (1).pdf']) {
        expect(utf8Name(asMulter(name))).toBe(name);
        expect(utf8Name(name)).toBe(name);
    }
});

test('plik wysłany formularzem ma w trasie polską nazwę', async () => {
    const app = express();
    app.post('/', multer({ storage: multer.memoryStorage(), fileFilter: utf8FileNames }).array('file') as any, (req, res) => {
        res.json((req.files as Express.Multer.File[]).map(file => [file.originalname, file.buffer.toString()]));
    });
    const server = createServer(app);
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    try {
        const body = ['Zał. 1.pdf', 'b.pdf'].map(name =>
            `--x\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/pdf\r\n\r\ntreść\r\n`).join('') + '--x--\r\n';
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
            method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=x' }, body,
        });
        expect(await response.json()).toEqual([['Zał. 1.pdf', 'treść'], ['b.pdf', 'treść']]);
    } finally {
        await new Promise(done => server.close(done));
    }
});

test('każde przyjmowanie plików w PS poprawia nazwy', () => {
    const src = path.join(__dirname, '../..');
    const missing = (readdirSync(src, { recursive: true }) as string[])
        .filter(file => file.endsWith('.ts') && !file.includes('__tests__'))
        .filter(file => {
            const text = readFileSync(path.join(src, file), 'utf8');
            return /\bmulter\(\{/.test(text) && !/utf8FileNames|utf8Name\b/.test(text);
        });
    expect(missing).toEqual([]);
});
