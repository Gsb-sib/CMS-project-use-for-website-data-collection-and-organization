'use strict';

const crypto = require('node:crypto');

function lengthBytes(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  for (let value = length; value > 0; value >>>= 8) bytes.unshift(value & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag, ...parts) {
  const body = Buffer.concat(parts.map((part) => Buffer.from(part)));
  return Buffer.concat([Buffer.from([tag]), lengthBytes(body.length), body]);
}

function sequence(...parts) {
  return der(0x30, ...parts);
}

function set(...parts) {
  return der(0x31, ...parts);
}

function integer(value) {
  let bytes;
  if (Buffer.isBuffer(value)) bytes = Buffer.from(value);
  else {
    const result = [];
    for (let current = Number(value); current > 0; current >>>= 8) result.unshift(current & 0xff);
    bytes = Buffer.from(result.length ? result : [0]);
  }
  while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.subarray(1);
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return der(0x02, bytes);
}

function boolean(value) {
  return der(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function objectIdentifier(value) {
  const items = String(value).split('.').map(Number);
  const bytes = [items[0] * 40 + items[1]];
  for (const item of items.slice(2)) {
    const encoded = [item & 0x7f];
    for (let current = item >>> 7; current > 0; current >>>= 7) {
      encoded.unshift((current & 0x7f) | 0x80);
    }
    bytes.push(...encoded);
  }
  return der(0x06, Buffer.from(bytes));
}

function utcTime(value) {
  const date = new Date(value);
  const year = String(date.getUTCFullYear()).slice(-2);
  const pairs = [
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
  ].map((item) => String(item).padStart(2, '0'));
  return der(0x17, Buffer.from(`${year}${pairs.join('')}Z`, 'ascii'));
}

function pem(label, bytes) {
  const body = Buffer.from(bytes).toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

const signatureAlgorithm = sequence(
  objectIdentifier('1.2.840.113549.1.1.11'),
  der(0x05, Buffer.alloc(0)),
);

function distinguishedName(commonNameValue) {
  return sequence(set(sequence(
    objectIdentifier('2.5.4.3'),
    der(0x0c, Buffer.from(commonNameValue, 'utf8')),
  )));
}

function createCertificate({
  subjectKey,
  issuerKey,
  issuerName,
  subjectName,
  notBefore,
  notAfter,
  isCertificateAuthority = false,
  basicConstraintsFalse = false,
  extendedKeyUsage = [],
}) {
  const extensionItems = [];
  if (isCertificateAuthority) {
    extensionItems.push(sequence(
      objectIdentifier('2.5.29.19'),
      boolean(true),
      der(0x04, sequence(boolean(true))),
    ));
  } else if (basicConstraintsFalse) {
    extensionItems.push(sequence(
      objectIdentifier('2.5.29.19'),
      boolean(true),
      der(0x04, sequence()),
    ));
  }
  if (extendedKeyUsage.length) {
    extensionItems.push(sequence(
      objectIdentifier('2.5.29.37'),
      boolean(true),
      der(0x04, sequence(...extendedKeyUsage.map(objectIdentifier))),
    ));
  }
  const extensions = extensionItems.length
    ? der(0xa3, sequence(...extensionItems))
    : Buffer.alloc(0);
  const tbsCertificate = sequence(
    der(0xa0, integer(2)),
    integer(crypto.randomBytes(16)),
    signatureAlgorithm,
    issuerName,
    sequence(utcTime(notBefore), utcTime(notAfter)),
    subjectName,
    subjectKey.export({ type: 'spki', format: 'der' }),
    extensions,
  );
  const signature = crypto.sign('sha256', tbsCertificate, issuerKey);
  return pem(
    'CERTIFICATE',
    sequence(tbsCertificate, signatureAlgorithm, der(0x03, Buffer.from([0]), signature)),
  );
}

function createExpiredSelfSignedCertificate() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const name = distinguishedName('tls-fixture.example');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: createCertificate({
      subjectKey: publicKey,
      issuerKey: privateKey,
      issuerName: name,
      subjectName: name,
      notBefore: '2020-01-01T00:00:00Z',
      notAfter: '2021-01-01T00:00:00Z',
    }),
  };
}

function createExpiredTrustedCertificate() {
  const authority = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const leaf = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const authorityName = distinguishedName('TLS Fixture Authority');
  const leafName = distinguishedName('tls-fixture.example');
  const ca = createCertificate({
    subjectKey: authority.publicKey,
    issuerKey: authority.privateKey,
    issuerName: authorityName,
    subjectName: authorityName,
    notBefore: '2020-01-01T00:00:00Z',
    notAfter: '2049-01-01T00:00:00Z',
    isCertificateAuthority: true,
  });
  return {
    ca,
    key: leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: createCertificate({
      subjectKey: leaf.publicKey,
      issuerKey: authority.privateKey,
      issuerName: authorityName,
      subjectName: leafName,
      notBefore: '2020-01-01T00:00:00Z',
      notAfter: '2021-01-01T00:00:00Z',
    }),
  };
}

function createInvalidNonCaIntermediateChain() {
  const authority = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const terminal = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const leaf = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const authorityName = distinguishedName('TLS Fixture Root Authority');
  const terminalName = distinguishedName('Ordinary End Entity');
  const leafName = distinguishedName('tls-fixture.example');
  const ca = createCertificate({
    subjectKey: authority.publicKey,
    issuerKey: authority.privateKey,
    issuerName: authorityName,
    subjectName: authorityName,
    notBefore: '2020-01-01T00:00:00Z',
    notAfter: '2049-01-01T00:00:00Z',
    isCertificateAuthority: true,
  });
  const terminalCertificate = createCertificate({
    subjectKey: terminal.publicKey,
    issuerKey: authority.privateKey,
    issuerName: authorityName,
    subjectName: terminalName,
    notBefore: '2020-01-01T00:00:00Z',
    notAfter: '2049-01-01T00:00:00Z',
    basicConstraintsFalse: true,
  });
  const leafCertificate = createCertificate({
    subjectKey: leaf.publicKey,
    issuerKey: terminal.privateKey,
    issuerName: terminalName,
    subjectName: leafName,
    notBefore: '2020-01-01T00:00:00Z',
    notAfter: '2021-01-01T00:00:00Z',
  });
  return {
    ca,
    key: leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: `${leafCertificate}${terminalCertificate}`,
  };
}

function createExpiredCertificateWithoutServerAuth() {
  const authority = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const leaf = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const authorityName = distinguishedName('TLS Fixture EKU Authority');
  const leafName = distinguishedName('tls-fixture.example');
  const ca = createCertificate({
    subjectKey: authority.publicKey,
    issuerKey: authority.privateKey,
    issuerName: authorityName,
    subjectName: authorityName,
    notBefore: '2020-01-01T00:00:00Z',
    notAfter: '2049-01-01T00:00:00Z',
    isCertificateAuthority: true,
  });
  return {
    ca,
    key: leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: createCertificate({
      subjectKey: leaf.publicKey,
      issuerKey: authority.privateKey,
      issuerName: authorityName,
      subjectName: leafName,
      notBefore: '2020-01-01T00:00:00Z',
      notAfter: '2021-01-01T00:00:00Z',
      extendedKeyUsage: ['1.3.6.1.5.5.7.3.2'],
    }),
  };
}

module.exports = {
  createExpiredSelfSignedCertificate,
  createExpiredTrustedCertificate,
  createInvalidNonCaIntermediateChain,
  createExpiredCertificateWithoutServerAuth,
};
