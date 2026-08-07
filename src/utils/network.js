const net = require('node:net');

function blockedAddressError() {
  const error = new TypeError('不允许访问本机、内网或保留地址');
  error.code = 'ERR_PRIVATE_NETWORK_URL';
  return error;
}

function isBlockedIp(address) {
  let value = String(address || '').trim().toLowerCase();
  if (!value) return true;
  if (value.startsWith('::ffff:')) value = value.slice(7);

  if (net.isIPv4(value)) {
    const [a, b, c] = value.split('.').map(Number);
    return a === 0
      || a === 10
      || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && c === 0)
      || (a === 192 && b === 0 && c === 2)
      || (a === 192 && b === 88 && c === 99)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }

  if (net.isIPv6(value)) {
    const first = Number.parseInt(value.split(':', 1)[0] || '0', 16);
    return value === '::'
      || value === '::1'
      || value.startsWith('fc')
      || value.startsWith('fd')
      || /^fe[89ab]/.test(value)
      || value.startsWith('ff')
      || value.startsWith('2001:db8:')
      || value.startsWith('2001:0:')
      || value.startsWith('2002:')
      || value.startsWith('64:ff9b:')
      || first < 0x2000
      || first > 0x3fff;
  }
  return true;
}

function assertPublicHttpUrl(input) {
  let url;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(String(input));
  } catch {
    throw new TypeError('请提供有效的网址');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new TypeError('仅允许 HTTP(S) 网址');
  }
  if (url.username || url.password) throw new TypeError('网址不能包含身份凭据');
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname
    || hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname.endsWith('.local')
    || hostname.endsWith('.internal')
    || hostname.endsWith('.lan')) {
    throw blockedAddressError();
  }
  if (net.isIP(hostname) && isBlockedIp(hostname)) {
    throw blockedAddressError();
  }
  return url;
}

module.exports = { isBlockedIp, assertPublicHttpUrl, blockedAddressError };
