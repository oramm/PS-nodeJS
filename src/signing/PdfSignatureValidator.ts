import { KeyObject, X509Certificate, constants, createHash, publicDecrypt, verify } from 'crypto';
import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import {
    OID_SIGNING_CERTIFICATE_V1,
    OID_SIGNING_CERTIFICATE_V2,
    issuerName,
    serialHex,
    subjectName,
} from './CmsSigning';
import { ByteRange, readByteRanges, signedBytes } from './PdfSignatureLayout';
import { ValidationResult } from './SigningTypes';

const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4';
const OID_SUBJECT_KEY_IDENTIFIER = '2.5.29.14';
const DIGEST_ALGORITHMS: Record<string, string> = {
    '1.3.14.3.2.26': 'sha1',
    '2.16.840.1.101.3.4.2.1': 'sha256',
    '2.16.840.1.101.3.4.2.2': 'sha384',
    '2.16.840.1.101.3.4.2.3': 'sha512',
};
// Some CMS producers put a combined RSA signature OID in SignerInfo.digestAlgorithm.
const RSA_DIGEST_ALIASES: Record<string, string> = {
    '1.2.840.113549.1.1.11': 'sha256',
    '1.2.840.113549.1.1.12': 'sha384',
    '1.2.840.113549.1.1.13': 'sha512',
};
const OID_RSA_ENCRYPTION = '1.2.840.113549.1.1.1';
// DigestInfo up to the hash, with AlgorithmIdentifier.parameters absent instead of NULL.
const DIGEST_INFO_WITHOUT_NULL: Record<string, string> = {
    sha256: '302f300b06096086480165030402010420',
    sha384: '303f300b06096086480165030402020430',
    sha512: '304f300b06096086480165030402030440',
};
const OID_RSA_PSS = '1.2.840.113549.1.1.10';
const OID_ECDSA_PREFIX = '1.2.840.10045.4.';

interface SignatureCheck {
    reasons: string[];
    cert?: pkijs.Certificate;
    certDers: Buffer[];
}

/** Decode the PDF hex string; the CMS parser finds the end of the object. */
function readContents(pdf: Buffer, range: ByteRange): Buffer | undefined {
    const raw = pdf.subarray(range.contentsStart, range.contentsEnd).toString('latin1');
    if (raw.length < 4 || raw[0] !== '<' || raw[raw.length - 1] !== '>') {
        return undefined;
    }
    const hex = raw.slice(1, -1).replace(/\s+/g, '');
    if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) return undefined;
    return Buffer.from(hex, 'hex');
}

function sameBytes(a: ArrayBuffer | Uint8Array, b: Buffer): boolean {
    return Buffer.from(a instanceof Uint8Array ? a : new Uint8Array(a)).equals(b);
}

function findSignerCertificate(
    signedData: pkijs.SignedData,
    signerInfo: pkijs.SignerInfo,
): pkijs.Certificate | undefined {
    const certs = (signedData.certificates || []).filter(
        (c): c is pkijs.Certificate => c instanceof pkijs.Certificate,
    );
    const sid: any = signerInfo.sid;
    if (sid instanceof pkijs.IssuerAndSerialNumber) {
        return certs.find(
            (c) =>
                c.serialNumber.isEqual(sid.serialNumber) &&
                sameBytes(
                    new Uint8Array(c.issuer.toSchema().toBER()),
                    Buffer.from(sid.issuer.toSchema().toBER()),
                ),
        );
    }
    // SignerIdentifier by subject key identifier (an OCTET STRING).
    const ski: ArrayBuffer | undefined =
        sid && sid.valueBlock && sid.valueBlock.valueHexView;
    if (!ski) return undefined;
    return certs.find((c) => {
        const ext = (c.extensions || []).find(
            (e) => e.extnID === OID_SUBJECT_KEY_IDENTIFIER,
        );
        const value: any = ext && ext.parsedValue;
        return (
            value &&
            value.valueBlock &&
            sameBytes(value.valueBlock.valueHexView, Buffer.from(ski))
        );
    });
}

/** Checks the signingCertificate(V2) attribute, if the signature carries one. */
function checkSigningCertificateAttribute(
    attributes: pkijs.Attribute[],
    certDer: Buffer,
    reasons: string[],
): void {
    for (const attribute of attributes) {
        const isV2 = attribute.type === OID_SIGNING_CERTIFICATE_V2;
        if (!isV2 && attribute.type !== OID_SIGNING_CERTIFICATE_V1) continue;
        try {
            // SigningCertificate(V2) ::= SEQUENCE { certs SEQUENCE OF ESSCertID(V2), ... }
            const signingCertificate: any = attribute.values[0];
            const essCertId = signingCertificate.valueBlock.value[0].valueBlock.value[0];
            const parts: any[] = essCertId.valueBlock.value;
            let hashAlgorithm = isV2 ? 'sha256' : 'sha1';
            if (isV2 && parts[0] instanceof asn1js.Sequence) {
                const oid = parts[0].valueBlock.value[0] as asn1js.ObjectIdentifier;
                hashAlgorithm = DIGEST_ALGORITHMS[oid.getValue()] || '';
            }
            const hashOctets = parts.find((p) => p instanceof asn1js.OctetString);
            if (!hashAlgorithm) throw new Error('unsupported certHash algorithm');
            const expected = createHash(hashAlgorithm).update(certDer).digest();
            if (!hashOctets || !sameBytes(hashOctets.valueBlock.valueHexView, expected)) {
                reasons.push(
                    'The signingCertificate attribute does not match the signer certificate.',
                );
            }
        } catch (e) {
            reasons.push('The signingCertificate attribute could not be read.');
        }
    }
}

/**
 * gov.pl trusted signatures omit the NULL in DigestInfo and OpenSSL refuses that form.
 * The whole decrypted block must match, so nothing else becomes acceptable.
 */
function verifyRsaWithoutNull(
    hashName: string,
    signatureAlgorithm: string,
    payload: Buffer,
    publicKey: KeyObject,
    signature: Buffer,
): boolean {
    const prefix = DIGEST_INFO_WITHOUT_NULL[hashName];
    if (
        !prefix ||
        publicKey.asymmetricKeyType !== 'rsa' ||
        (signatureAlgorithm !== OID_RSA_ENCRYPTION &&
            RSA_DIGEST_ALIASES[signatureAlgorithm] !== hashName)
    ) {
        return false;
    }
    const expected = Buffer.concat([
        Buffer.from(prefix, 'hex'),
        createHash(hashName).update(payload).digest(),
    ]);
    try {
        return publicDecrypt(
            { key: publicKey, padding: constants.RSA_PKCS1_PADDING },
            signature,
        ).equals(expected);
    } catch {
        return false; // Wrong padding or length: not a PKCS#1 v1.5 signature by this key.
    }
}

function checkOneSignature(pdf: Buffer, range: ByteRange): SignatureCheck {
    const reasons: string[] = [];
    const fail = (reason: string): SignatureCheck => ({
        reasons: reasons.concat(reason),
        certDers: [],
    });

    const [from1, length1, from2, length2] = range.values;
    if (
        !range.values.every(Number.isSafeInteger) ||
        from1 !== 0 ||
        length1 >= from2 ||
        from1 + length1 > range.contentsStart ||
        from2 < range.contentsEnd ||
        from2 + length2 > pdf.length ||
        pdf[range.contentsStart] !== 0x3c
    ) {
        return fail('The /ByteRange of the signature is malformed.');
    }
    const cmsBytes = readContents(pdf, range);
    if (!cmsBytes) return fail('The signature contents are not a readable CMS structure.');

    let signedData: pkijs.SignedData;
    try {
        // CMS allows indefinite-length BER, and bundled revocation data can exceed the default node limit.
        const parsed = asn1js.fromBER(cmsBytes, { maxNodes: 50_000 });
        if (parsed.offset === -1 || !(parsed.result instanceof asn1js.Sequence) ||
            parsed.result.valueBlock.warnings.includes('No EndOfContent block encoded') ||
            cmsBytes.subarray(parsed.offset).some((byte) => byte !== 0)) {
            throw new Error('expected one complete CMS sequence followed by zero padding');
        }
        const contentInfo = new pkijs.ContentInfo({ schema: parsed.result });
        if (contentInfo.contentType !== '1.2.840.113549.1.7.2') throw new Error('not SignedData');
        signedData = new pkijs.SignedData({ schema: contentInfo.content });
    } catch (e: any) {
        return fail('The signature contents are not valid CMS: ' + (e && e.message));
    }

    const certDers = (signedData.certificates || [])
        .filter((c): c is pkijs.Certificate => c instanceof pkijs.Certificate)
        .map((c) => Buffer.from(c.toSchema().toBER()));

    if (signedData.signerInfos.length !== 1) {
        reasons.push('The signature must have exactly one signer.');
        return { reasons, certDers };
    }
    const signerInfo = signedData.signerInfos[0];
    const cert = findSignerCertificate(signedData, signerInfo);
    if (!cert) {
        reasons.push('The signer certificate is not included in the signature.');
        return { reasons, certDers };
    }
    // Put the signer first, so callers can treat certDers[0] as the leaf.
    const certDer = Buffer.from(cert.toSchema().toBER());
    const ordered = [certDer].concat(certDers.filter((d) => !d.equals(certDer)));

    if (signedData.encapContentInfo.eContentType !== '1.2.840.113549.1.7.1') {
        reasons.push('Unsupported signature profile: document timestamps and encapsulated content types other than data are not supported.');
        return { reasons, cert, certDers: ordered };
    }

    const digestOid = signerInfo.digestAlgorithm.algorithmId;
    const hashName = DIGEST_ALGORITHMS[digestOid] || RSA_DIGEST_ALIASES[digestOid];
    if (!hashName) {
        reasons.push(
            'Unsupported digest algorithm ' + digestOid + '.',
        );
        return { reasons, cert, certDers: ordered };
    }
    const content = signedBytes(pdf, range);
    const contentDigest = createHash(hashName).update(content).digest();

    let signedPayload: Buffer;
    if (signerInfo.signedAttrs) {
        const attributes = signerInfo.signedAttrs.attributes;
        const messageDigest = attributes.find((a) => a.type === OID_MESSAGE_DIGEST);
        const digestValue: any = messageDigest && messageDigest.values[0];
        if (
            !digestValue ||
            !sameBytes(digestValue.valueBlock.valueHexView, contentDigest)
        ) {
            reasons.push(
                'The document digest does not match the signature: the file was changed after signing.',
            );
        }
        checkSigningCertificateAttribute(attributes, certDer, reasons);
        // The signature covers the attributes as a SET OF, not as the [0] IMPLICIT field.
        signedPayload = Buffer.from(signerInfo.signedAttrs.encodedValue);
        signedPayload[0] = 0x31;
    } else {
        signedPayload = content;
    }

    const signatureAlgorithm = signerInfo.signatureAlgorithm.algorithmId;
    if (signatureAlgorithm === OID_RSA_PSS) {
        reasons.push('RSA-PSS signatures are not supported.');
        return { reasons, cert, certDers: ordered };
    }
    try {
        const publicKey = new X509Certificate(certDer).publicKey;
        const signature = Buffer.from(signerInfo.signature.valueBlock.valueHexView);
        const ok = signatureAlgorithm.startsWith(OID_ECDSA_PREFIX)
            ? verify(hashName, signedPayload, { key: publicKey, dsaEncoding: 'der' }, signature)
            : verify(hashName, signedPayload, publicKey, signature) ||
              verifyRsaWithoutNull(hashName, signatureAlgorithm, signedPayload, publicKey, signature);
        if (!ok) reasons.push('The cryptographic signature does not verify.');
    } catch (e: any) {
        reasons.push('The cryptographic signature could not be checked: ' + (e && e.message));
    }
    return { reasons, cert, certDers: ordered };
}

/**
 * Cryptographic validation of the signatures in a PDF: the document digest, the signature over
 * the signed attributes with the embedded certificate, the signingCertificate binding, and whether
 * the last signature covers the whole file. It does NOT judge the certificate (validity dates,
 * qualified issuer, revocation): that is the caller's policy.
 */
export function validate(pdfBytes: Buffer): ValidationResult {
    const ranges = readByteRanges(pdfBytes).sort((a, b) =>
        (a.values[2] + a.values[3]) - (b.values[2] + b.values[3]));
    const empty: ValidationResult = {
        valid: false,
        signerName: '',
        certSerial: '',
        issuer: '',
        byteRangeCoversFile: false,
        reasons: [],
        chainDer: [],
        signatures: [],
    };
    if (ranges.length === 0) {
        return { ...empty, reasons: ['The PDF has no signature.'] };
    }

    const reasons: string[] = [];
    const signatures = ranges.map((range, index) => {
        let check: SignatureCheck;
        try { check = checkOneSignature(pdfBytes, range); }
        catch (e: any) { check = { reasons: ['The signature could not be checked: ' + e.message], certDers: [] }; }
        const revisionEnd = range.values[2] + range.values[3];
        if (!Number.isSafeInteger(revisionEnd) || revisionEnd > pdfBytes.length ||
            !/%%EOF(?:\r\n|\r|\n)?$/.test(pdfBytes.subarray(Math.max(0, revisionEnd - 8), revisionEnd).toString('latin1'))) {
            check.reasons.push('The signature covered prefix does not end at a PDF revision end (%%EOF).');
        }
        const prefix = ranges.length > 1 ? `Signature ${index + 1}: ` : '';
        check.reasons.forEach((r) => reasons.push(prefix + r));
        const cert = check.cert;
        return {
            valid: check.reasons.length === 0 && !!cert,
            reasons: check.reasons,
            signerName: cert ? subjectName(cert) : '',
            certSerial: cert ? serialHex(cert) : '',
            issuer: cert ? issuerName(cert) : '',
            chainDer: check.certDers,
            revisionEnd,
            byteRangeCoversFile: range.values[0] === 0 && revisionEnd === pdfBytes.length,
        };
    });

    const lastRange = ranges[ranges.length - 1];
    const covers =
        lastRange.values[0] === 0 &&
        lastRange.values[2] + lastRange.values[3] === pdfBytes.length;
    if (!covers) {
        reasons.push(
            'The last signature does not cover the whole file: bytes were added after signing.',
        );
    }

    const last = signatures[signatures.length - 1];
    return {
        valid: reasons.length === 0 && signatures.every((signature) => signature.valid),
        signerName: last.signerName,
        certSerial: last.certSerial,
        issuer: last.issuer,
        byteRangeCoversFile: covers,
        reasons,
        chainDer: last.chainDer,
        signatures,
    };
}
