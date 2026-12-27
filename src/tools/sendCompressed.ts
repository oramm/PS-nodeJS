import { Request, Response } from 'express';
import { promisify } from 'util';
import { gzip } from 'zlib';

/** Dla odpowiedzi z długą listą: na telefonie w terenie przesłanie trwa dłużej niż samo zapytanie. */
export async function sendCompressed(req: Request, res: Response, data: unknown) {
    res.vary('Accept-Encoding');
    if (!req.acceptsEncodings('gzip')) return res.send(data);
    res.setHeader('Content-Encoding', 'gzip');
    return res.type('json').send(await promisify(gzip)(JSON.stringify(data)));
}
