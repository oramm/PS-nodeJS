const MAGIC: Record<string, (b: Buffer) => boolean> = {
    'application/pdf': (b) => b.subarray(0, 4).toString('latin1') === '%PDF',
    'image/png': (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    'image/jpeg': (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
    'image/gif': (b) => b.subarray(0, 4).toString('latin1') === 'GIF8',
    'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};

/** Pokazywać w przeglądarce wolno tylko PDF i obrazy, i tylko gdy pierwsze bajty zgadzają się z deklarowanym typem. */
export function canDisplayInline(contentType: string, firstBytes: Buffer): boolean {
    return !!MAGIC[contentType.toLowerCase()]?.(firstBytes);
}
