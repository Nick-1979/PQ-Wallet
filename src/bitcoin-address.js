const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values) {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let bit = 0; bit < 5; bit += 1) {
      if ((top >>> bit) & 1) checksum ^= BECH32_GENERATORS[bit];
    }
  }
  return checksum >>> 0;
}

function expandHrp(hrp) {
  const high = [];
  const low = [];
  for (const char of hrp) {
    const code = char.charCodeAt(0);
    high.push(code >>> 5);
    low.push(code & 31);
  }
  return [...high, 0, ...low];
}

function decodeWitnessProgram(words) {
  let accumulator = 0;
  let bits = 0;
  const bytes = [];
  for (const value of words) {
    if (value < 0 || value > 31) return null;
    accumulator = ((accumulator << 5) | value) & 0xfff;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >>> bits) & 255);
    }
  }
  if (bits >= 5 || ((accumulator << (8 - bits)) & 255) !== 0) return null;
  return bytes;
}

export function isValidSegwitAddress(address, networkId = 'testnet4') {
  if (typeof address !== 'string' || address.length < 14 || address.length > 90 || !/^[\x00-\x7f]+$/.test(address)) return false;
  if (address !== address.toLowerCase() && address !== address.toUpperCase()) return false;
  const normalized = address.toLowerCase();
  const separator = normalized.lastIndexOf('1');
  if (separator < 1 || separator + 7 > normalized.length) return false;
  const hrp = normalized.slice(0, separator);
  const expectedHrp = networkId === 'mainnet' ? 'bc' : 'tb';
  if (hrp !== expectedHrp) return false;
  const data = [];
  for (const char of normalized.slice(separator + 1)) {
    const value = BECH32_CHARSET.indexOf(char);
    if (value < 0) return false;
    data.push(value);
  }
  const polymod = bech32Polymod([...expandHrp(hrp), ...data]);
  const version = data[0];
  if (version > 16) return false;
  if (version === 0 ? polymod !== 1 : polymod !== 0x2bc830a3) return false;
  const program = decodeWitnessProgram(data.slice(1, -6));
  if (!program || program.length < 2 || program.length > 40) return false;
  return version === 0 ? [20, 32].includes(program.length) : true;
}
