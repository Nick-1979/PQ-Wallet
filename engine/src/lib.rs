use k256::ecdsa::SigningKey;
use num_bigint::BigUint;
use num_traits::{One, ToPrimitive, Zero};
use ripemd::Ripemd160;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const OP_0: u8 = 0x00;
const OP_1: u8 = 0x51;
const OP_DROP: u8 = 0x75;
const OP_2DROP: u8 = 0x6d;
const OP_OVER: u8 = 0x78;
const OP_PICK: u8 = 0x79;
const OP_ROLL: u8 = 0x7a;
const OP_SIZE: u8 = 0x82;
const OP_EQUALVERIFY: u8 = 0x88;
const OP_ADD: u8 = 0x93;
const OP_HASH160: u8 = 0xa9;
const OP_RIPEMD160: u8 = 0xa6;
const OP_CHECKSIGVERIFY: u8 = 0xad;
const OP_CODESEPARATOR: u8 = 0xab;
const OP_CHECKSIG: u8 = 0xac;
const BECH32: &[u8; 32] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const SECP_N_HEX: &str = "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141";
const FIXED_R_HEX: &str = "3b78ce563f89a0ed9414f5aa28ad0d96d6795f9c63";

fn level(bits: u64) -> Option<(usize, usize)> {
    match bits {
        64 | 72 | 80 | 88 => Some((79, 4)),
        87 | 95 => Some((88, 6)),
        _ => None,
    }
}

fn limits_for(bits: u64) -> Option<Vec<usize>> {
    let (first, count, second_short) = match bits {
        64 => (58, 9, false),
        72 => (57, 9, false),
        80 => (56, 9, false),
        87 => (55, 8, false),
        88 => (55, 9, false),
        95 => (55, 8, true),
        _ => return None,
    };
    let mut limits = vec![59; count];
    limits[0] = first;
    if second_short {
        limits[1] = 58;
    }
    Some(limits)
}

struct EntropyStream {
    seed: [u8; 32],
    counter: u64,
}

impl EntropyStream {
    fn new(seed: &[u8]) -> Result<Self, String> {
        let seed: [u8; 32] = seed
            .try_into()
            .map_err(|_| "entropy must be exactly 32 bytes".to_string())?;
        Ok(Self { seed, counter: 0 })
    }

    fn below(&mut self, upper: &BigUint) -> BigUint {
        assert!(!upper.is_zero());
        let top = upper - BigUint::one();
        let bits = top.bits() as usize;
        let bytes = bits.div_ceil(8);
        let excess = bytes * 8 - bits;
        loop {
            let mut hash = Sha256::new();
            hash.update(b"PQ-WALLET-PQSB-LOCK-KEYGEN-v1");
            hash.update(self.seed);
            hash.update(self.counter.to_le_bytes());
            self.counter = self.counter.wrapping_add(1);
            let block = hash.finalize();
            let take = bytes.min(block.len());
            let mut candidate = block[..take].to_vec();
            if candidate.len() < bytes {
                while candidate.len() < bytes {
                    let mut next = Sha256::new();
                    next.update(b"PQ-WALLET-PQSB-LOCK-KEYGEN-EXT-v1");
                    next.update(self.seed);
                    next.update(self.counter.to_le_bytes());
                    self.counter = self.counter.wrapping_add(1);
                    let extra = next.finalize();
                    let need = bytes - candidate.len();
                    candidate.extend_from_slice(&extra[..need.min(extra.len())]);
                }
            }
            if excess > 0 {
                candidate[0] &= 0xff >> excess;
            }
            let value = BigUint::from_bytes_be(&candidate);
            if &value < upper {
                return value;
            }
        }
    }
}

fn padded_hex(value: &BigUint) -> String {
    format!("{:0>64}", value.to_str_radix(16))
}

fn der_int(value: &[u8]) -> Vec<u8> {
    let first_nonzero = value
        .iter()
        .position(|byte| *byte != 0)
        .unwrap_or(value.len() - 1);
    let mut bytes = value[first_nonzero..].to_vec();
    if bytes[0] & 0x80 != 0 {
        bytes.insert(0, 0);
    }
    bytes
}

fn opening_der(r: &[u8], s: &BigUint, sighash_type: u8) -> Vec<u8> {
    let rb = der_int(r);
    let sb = der_int(&s.to_bytes_be());
    let body_len = 2 + rb.len() + 2 + sb.len();
    let mut out = vec![0x30, body_len as u8, 0x02, rb.len() as u8];
    out.extend_from_slice(&rb);
    out.extend_from_slice(&[0x02, sb.len() as u8]);
    out.extend_from_slice(&sb);
    out.push(sighash_type);
    out
}

fn hash160(data: &[u8]) -> Vec<u8> {
    let sha = Sha256::digest(data);
    Ripemd160::digest(sha).to_vec()
}

fn convert_bits(data: &[u8], from: u32, to: u32) -> Vec<u8> {
    let mut acc = 0u32;
    let mut bits = 0u32;
    let maxv = (1u32 << to) - 1;
    let mut out = Vec::new();
    for value in data {
        acc = (acc << from) | *value as u32;
        bits += from;
        while bits >= to {
            bits -= to;
            out.push(((acc >> bits) & maxv) as u8);
        }
    }
    if bits > 0 {
        out.push(((acc << (to - bits)) & maxv) as u8);
    }
    out
}

fn bech32_polymod(values: &[u8]) -> u32 {
    let generators = [
        0x3b6a57b2u32,
        0x26508e6du32,
        0x1ea119fau32,
        0x3d4233ddu32,
        0x2a1462b3u32,
    ];
    let mut check = 1u32;
    for value in values {
        let top = check >> 25;
        check = (check & 0x1ffffff) << 5 ^ *value as u32;
        for i in 0..5 {
            if (top >> i) & 1 == 1 {
                check ^= generators[i];
            }
        }
    }
    check
}

fn p2wsh_address(hrp: &str, script: &[u8]) -> String {
    let program = Sha256::digest(script);
    let mut data = vec![0]; // witness version 0
    data.extend(convert_bits(&program, 8, 5));
    let mut expanded = Vec::new();
    expanded.extend(hrp.bytes().map(|b| b >> 5));
    expanded.push(0);
    expanded.extend(hrp.bytes().map(|b| b & 31));
    expanded.extend_from_slice(&data);
    expanded.extend_from_slice(&[0; 6]);
    let checksum = bech32_polymod(&expanded) ^ 1;
    let mut encoded = format!("{hrp}1");
    for value in data
        .iter()
        .copied()
        .chain((0..6).map(|i| ((checksum >> (5 * (5 - i))) & 31) as u8))
    {
        encoded.push(BECH32[value as usize] as char);
    }
    encoded
}

fn segwit_script_from_address(address: &str, network_id: &str) -> Result<Vec<u8>, String> {
    if !matches!(network_id, "mainnet" | "testnet4") {
        return Err("unsupported Bitcoin network".into());
    }
    let address = address.to_ascii_lowercase();
    let split = address
        .rfind('1')
        .ok_or("destination must be a SegWit address")?;
    let (hrp, encoded) = address.split_at(split);
    let expected_hrp = if network_id == "mainnet" { "bc" } else { "tb" };
    if hrp != expected_hrp {
        return Err(format!(
            "destination must use a {network_id} SegWit address"
        ));
    }
    let payload = &encoded[1..];
    let values: Vec<u8> = payload
        .bytes()
        .map(|c| {
            BECH32
                .iter()
                .position(|v| *v == c)
                .map(|v| v as u8)
                .ok_or_else(|| "invalid SegWit address character".to_string())
        })
        .collect::<Result<_, _>>()?;
    if values.len() < 7 {
        return Err("destination address is too short".into());
    }
    let mut expanded: Vec<u8> = hrp.bytes().map(|b| b >> 5).collect();
    expanded.push(0);
    expanded.extend(hrp.bytes().map(|b| b & 31));
    expanded.extend_from_slice(&values);
    let check = bech32_polymod(&expanded);
    if check != 1 && check != 0x2bc830a3 {
        return Err("invalid SegWit address checksum".into());
    }
    let version = values[0];
    if version > 16 || (version == 0) != (check == 1) {
        return Err("invalid SegWit witness version".into());
    }
    let mut acc = 0u32;
    let mut bits = 0u32;
    let mut program = Vec::new();
    for value in &values[1..values.len() - 6] {
        acc = (acc << 5) | *value as u32;
        bits += 5;
        while bits >= 8 {
            bits -= 8;
            program.push((acc >> bits) as u8);
        }
    }
    if bits >= 5 || ((acc << (8 - bits)) & 0xff) != 0 {
        return Err("invalid SegWit address padding".into());
    }
    if !(2..=40).contains(&program.len())
        || (version == 0 && program.len() != 20 && program.len() != 32)
    {
        return Err("invalid SegWit witness program length".into());
    }
    let mut script = vec![
        if version == 0 { 0 } else { 0x50 + version },
        program.len() as u8,
    ];
    script.extend(program);
    Ok(script)
}

#[derive(Clone)]
struct TxInput {
    txid: [u8; 32],
    vout: u32,
    script_sig: Vec<u8>,
    sequence: u32,
    witness: Vec<Vec<u8>>,
}

struct TxOutput {
    value: u64,
    script_pubkey: Vec<u8>,
}

struct BitcoinTx {
    version: i32,
    inputs: Vec<TxInput>,
    outputs: Vec<TxOutput>,
    locktime: u32,
}

fn read_varint(raw: &[u8], at: &mut usize) -> Result<u64, String> {
    let tag = *raw.get(*at).ok_or("truncated transaction varint")?;
    *at += 1;
    let (size, min) = match tag {
        0xfd => (2, 0xfd),
        0xfe => (4, 0x1_0000),
        0xff => (8, 0x1_0000_0000),
        _ => return Ok(tag as u64),
    };
    let end = at.checked_add(size).ok_or("transaction size overflow")?;
    let bytes = raw.get(*at..end).ok_or("truncated transaction varint")?;
    *at = end;
    let mut value = 0u64;
    for (i, byte) in bytes.iter().enumerate() {
        value |= (*byte as u64) << (i * 8);
    }
    if value < min {
        return Err("non-canonical transaction varint".into());
    }
    Ok(value)
}

fn write_varint(out: &mut Vec<u8>, value: u64) {
    match value {
        0..=0xfc => out.push(value as u8),
        0xfd..=0xffff => {
            out.push(0xfd);
            out.extend_from_slice(&(value as u16).to_le_bytes());
        }
        0x1_0000..=0xffff_ffff => {
            out.push(0xfe);
            out.extend_from_slice(&(value as u32).to_le_bytes());
        }
        _ => {
            out.push(0xff);
            out.extend_from_slice(&value.to_le_bytes());
        }
    }
}

impl BitcoinTx {
    fn parse(raw: &[u8]) -> Result<Self, String> {
        if raw.len() < 10 {
            return Err("transaction hex is too short".into());
        }
        let version = i32::from_le_bytes(raw[0..4].try_into().unwrap());
        let has_witness = raw.get(4..6) == Some(&[0, 1]);
        let mut at = if has_witness { 6 } else { 4 };
        let input_count = read_varint(raw, &mut at)? as usize;
        if input_count == 0 || input_count > 100_000 {
            return Err("invalid transaction input count".into());
        }
        let mut inputs = Vec::with_capacity(input_count);
        for _ in 0..input_count {
            let end = at.checked_add(36).ok_or("transaction size overflow")?;
            let fixed = raw.get(at..end).ok_or("truncated transaction input")?;
            let mut txid = [0u8; 32];
            txid.copy_from_slice(&fixed[..32]);
            let vout = u32::from_le_bytes(fixed[32..36].try_into().unwrap());
            at = end;
            let script_len = read_varint(raw, &mut at)? as usize;
            let end = at
                .checked_add(script_len)
                .ok_or("transaction size overflow")?;
            let script_sig = raw.get(at..end).ok_or("truncated input script")?.to_vec();
            at = end;
            let end = at.checked_add(4).ok_or("transaction size overflow")?;
            let sequence = u32::from_le_bytes(
                raw.get(at..end)
                    .ok_or("truncated input sequence")?
                    .try_into()
                    .unwrap(),
            );
            at = end;
            inputs.push(TxInput {
                txid,
                vout,
                script_sig,
                sequence,
                witness: Vec::new(),
            });
        }
        let output_count = read_varint(raw, &mut at)? as usize;
        if output_count > 100_000 {
            return Err("invalid transaction output count".into());
        }
        let mut outputs = Vec::with_capacity(output_count);
        for _ in 0..output_count {
            let end = at.checked_add(8).ok_or("transaction size overflow")?;
            let value = u64::from_le_bytes(
                raw.get(at..end)
                    .ok_or("truncated transaction output")?
                    .try_into()
                    .unwrap(),
            );
            at = end;
            let script_len = read_varint(raw, &mut at)? as usize;
            let end = at
                .checked_add(script_len)
                .ok_or("transaction size overflow")?;
            let script_pubkey = raw.get(at..end).ok_or("truncated output script")?.to_vec();
            at = end;
            outputs.push(TxOutput {
                value,
                script_pubkey,
            });
        }
        if has_witness {
            for input in &mut inputs {
                let count = read_varint(raw, &mut at)? as usize;
                if count > 10_000 {
                    return Err("invalid witness item count".into());
                }
                for _ in 0..count {
                    let len = read_varint(raw, &mut at)? as usize;
                    let end = at.checked_add(len).ok_or("transaction size overflow")?;
                    input
                        .witness
                        .push(raw.get(at..end).ok_or("truncated witness")?.to_vec());
                    at = end;
                }
            }
        }
        let end = at.checked_add(4).ok_or("transaction size overflow")?;
        let locktime = u32::from_le_bytes(
            raw.get(at..end)
                .ok_or("truncated transaction locktime")?
                .try_into()
                .unwrap(),
        );
        if end != raw.len() {
            return Err("trailing bytes after transaction".into());
        }
        Ok(Self {
            version,
            inputs,
            outputs,
            locktime,
        })
    }

    fn serialize(&self, witness: bool) -> Vec<u8> {
        let include_witness = witness && self.inputs.iter().any(|input| !input.witness.is_empty());
        let mut out = self.version.to_le_bytes().to_vec();
        if include_witness {
            out.extend_from_slice(&[0, 1]);
        }
        write_varint(&mut out, self.inputs.len() as u64);
        for input in &self.inputs {
            out.extend_from_slice(&input.txid);
            out.extend_from_slice(&input.vout.to_le_bytes());
            write_varint(&mut out, input.script_sig.len() as u64);
            out.extend_from_slice(&input.script_sig);
            out.extend_from_slice(&input.sequence.to_le_bytes());
        }
        write_varint(&mut out, self.outputs.len() as u64);
        for output in &self.outputs {
            out.extend_from_slice(&output.value.to_le_bytes());
            write_varint(&mut out, output.script_pubkey.len() as u64);
            out.extend_from_slice(&output.script_pubkey);
        }
        if include_witness {
            for input in &self.inputs {
                write_varint(&mut out, input.witness.len() as u64);
                for item in &input.witness {
                    write_varint(&mut out, item.len() as u64);
                    out.extend_from_slice(item);
                }
            }
        }
        out.extend_from_slice(&self.locktime.to_le_bytes());
        out
    }

    fn txid(&self) -> String {
        let digest = sha256d(&self.serialize(false));
        digest
            .iter()
            .rev()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }
}

fn sha256d(data: &[u8]) -> Vec<u8> {
    Sha256::digest(Sha256::digest(data)).to_vec()
}

#[derive(Clone)]
struct PreparedDigest {
    hasher: Sha256,
    tail: Vec<u8>,
}

impl PreparedDigest {
    fn new(prefix: &[u8]) -> Self {
        let cut = prefix.len() / 64 * 64;
        let mut hasher = Sha256::new();
        hasher.update(&prefix[..cut]);
        Self {
            hasher,
            tail: prefix[cut..].to_vec(),
        }
    }

    fn digest(&self, locktime: u32, sighash_type: u32) -> [u8; 32] {
        let mut inner = self.hasher.clone();
        inner.update(&self.tail);
        inner.update(locktime.to_le_bytes());
        inner.update(sighash_type.to_le_bytes());
        let once = inner.finalize();
        Sha256::digest(once).into()
    }
}

fn script_code_offsets(script: &[u8]) -> Result<Vec<usize>, String> {
    let mut offsets = vec![0];
    let mut at = 0usize;
    while at < script.len() {
        let opcode = script[at];
        at += 1;
        let data_len = match opcode {
            1..=75 => opcode as usize,
            0x4c => {
                let n = *script.get(at).ok_or("truncated PUSHDATA1")? as usize;
                at += 1;
                n
            }
            0x4d => {
                let b = script.get(at..at + 2).ok_or("truncated PUSHDATA2")?;
                at += 2;
                u16::from_le_bytes(b.try_into().unwrap()) as usize
            }
            0x4e => {
                let b = script.get(at..at + 4).ok_or("truncated PUSHDATA4")?;
                at += 4;
                u32::from_le_bytes(b.try_into().unwrap()) as usize
            }
            _ => 0,
        };
        at = at.checked_add(data_len).ok_or("script length overflow")?;
        if at > script.len() {
            return Err("push runs past end of script".into());
        }
        if opcode == OP_CODESEPARATOR {
            offsets.push(at);
        }
    }
    Ok(offsets)
}

fn output_serialize(output: &TxOutput) -> Vec<u8> {
    let mut out = output.value.to_le_bytes().to_vec();
    write_varint(&mut out, output.script_pubkey.len() as u64);
    out.extend_from_slice(&output.script_pubkey);
    out
}

fn prepare_bip143(
    input: &TxInput,
    outputs: &[TxOutput],
    version: i32,
    script: &[u8],
    amount: u64,
    sighash_type: u32,
) -> Result<Vec<PreparedDigest>, String> {
    if sighash_type != 1 && sighash_type != 0x81 {
        return Err("PQSB vault signatures require SIGHASH_ALL or SIGHASH_ALL|ANYONECANPAY".into());
    }
    let mut outpoint = input.txid.to_vec();
    outpoint.extend_from_slice(&input.vout.to_le_bytes());
    let hash_prevouts: [u8; 32] = if sighash_type & 0x80 != 0 {
        [0u8; 32]
    } else {
        sha256d(&outpoint).try_into().unwrap()
    };
    let hash_sequence: [u8; 32] = if sighash_type & 0x80 != 0 {
        [0u8; 32]
    } else {
        sha256d(&input.sequence.to_le_bytes()).try_into().unwrap()
    };
    let serialized_outputs = outputs
        .iter()
        .flat_map(output_serialize)
        .collect::<Vec<_>>();
    let hash_outputs = sha256d(&serialized_outputs);
    let mut prefixes = Vec::new();
    for offset in script_code_offsets(script)? {
        let script_code = &script[offset..];
        let mut prefix = version.to_le_bytes().to_vec();
        prefix.extend_from_slice(&hash_prevouts);
        prefix.extend_from_slice(&hash_sequence);
        prefix.extend_from_slice(&outpoint);
        write_varint(&mut prefix, script_code.len() as u64);
        prefix.extend_from_slice(script_code);
        prefix.extend_from_slice(&amount.to_le_bytes());
        prefix.extend_from_slice(&input.sequence.to_le_bytes());
        prefix.extend_from_slice(&hash_outputs);
        prefixes.push(PreparedDigest::new(&prefix));
    }
    Ok(prefixes)
}

fn mod_sub(a: &BigUint, b: &BigUint, modulus: &BigUint) -> BigUint {
    if a >= b {
        (a - b) % modulus
    } else {
        (modulus - ((b - a) % modulus)) % modulus
    }
}

fn mod_pow(mut base: BigUint, mut exp: BigUint, modulus: &BigUint) -> BigUint {
    let mut result = BigUint::one();
    base %= modulus;
    while !exp.is_zero() {
        if (&exp & BigUint::one()) == BigUint::one() {
            result = (result * &base) % modulus;
        }
        exp >>= 1usize;
        base = (&base * &base) % modulus;
    }
    result
}

fn scalar_bytes(value: &BigUint) -> Result<[u8; 32], String> {
    let raw = value.to_bytes_be();
    if raw.len() > 32 {
        return Err("PQSB scalar exceeds 32 bytes".into());
    }
    let mut out = [0u8; 32];
    out[32 - raw.len()..].copy_from_slice(&raw);
    Ok(out)
}

fn scalar_public_key(value: &BigUint) -> Result<Vec<u8>, String> {
    let key = SigningKey::from_bytes((&scalar_bytes(value)?).into())
        .map_err(|_| "invalid PQSB ECDSA scalar")?;
    Ok(key
        .verifying_key()
        .to_encoded_point(true)
        .as_bytes()
        .to_vec())
}

fn sign_digest(key: &BigUint, digest: &[u8; 32], sighash_type: u8) -> Result<Vec<u8>, String> {
    let signing = SigningKey::from_bytes((&scalar_bytes(key)?).into())
        .map_err(|_| "invalid PQSB signing key")?;
    let (signature, _) = signing
        .sign_prehash_recoverable(digest)
        .map_err(|_| "ECDSA signing failed")?;
    let der = signature.to_der();
    let mut out = der.as_bytes().to_vec();
    out.push(sighash_type);
    Ok(out)
}

fn parse_lock(
    value: &Value,
) -> Result<(Vec<BigUint>, BigUint, Vec<usize>, usize, Vec<u8>, u32), String> {
    let lock = value.get("lock").filter(|v| v.is_object()).unwrap_or(value);
    if lock.get("lock").and_then(Value::as_str) != Some("p2wsh-pins") {
        return Err("not a PQSB P2WSH lock".into());
    }
    // Locks created before multi-vault signing use SIGHASH_ALL. New locks use
    // SIGHASH_ALL|ANYONECANPAY so each input remains valid as other vaults sign.
    let sighash_type = lock.get("sighashType").and_then(Value::as_u64).unwrap_or(1) as u32;
    if sighash_type != 1 && sighash_type != 0x81 {
        return Err("PQSB lock has an unsupported signature mode".into());
    }
    let limits = lock
        .get("limits")
        .and_then(Value::as_array)
        .ok_or("PQSB lock has no limits")?
        .iter()
        .map(|v| {
            v.as_u64()
                .map(|n| n as usize)
                .ok_or_else(|| "invalid PQSB limit".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let pins = lock
        .get("pins")
        .and_then(Value::as_u64)
        .ok_or("PQSB lock has no pin count")? as usize;
    let scalars = lock
        .get("scalars")
        .and_then(Value::as_array)
        .ok_or("PQSB lock has no scalars")?
        .iter()
        .map(|v| {
            BigUint::parse_bytes(v.as_str().ok_or("invalid PQSB scalar")?.as_bytes(), 16)
                .ok_or_else(|| "invalid PQSB scalar hex".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let key = BigUint::parse_bytes(
        lock.get("key")
            .and_then(Value::as_str)
            .ok_or("PQSB lock has no signing key")?
            .as_bytes(),
        16,
    )
    .ok_or("invalid PQSB signing key hex")?;
    let script = hex::decode(
        lock.get("script")
            .and_then(Value::as_str)
            .ok_or("PQSB lock has no script")?,
    )
    .map_err(|_| "invalid PQSB script hex")?;
    if limits.len() < 1
        || limits.len() > 10
        || pins >= limits.len()
        || scalars.len() > 127
        || scalars.len() < limits.len() + pins
    {
        return Err("invalid PQSB lock dimensions".into());
    }
    let order = BigUint::parse_bytes(SECP_N_HEX.as_bytes(), 16).unwrap();
    if key.is_zero() || key >= order || scalars.iter().any(|s| s.is_zero() || s >= &order) {
        return Err("PQSB lock contains an out-of-range scalar".into());
    }
    let max_limit = *limits.iter().max().ok_or("PQSB lock has no limits")?;
    if max_limit < 30 {
        return Err("PQSB lock digest limit is too small".into());
    }
    let low = (BigUint::one() << (8 * (max_limit - 28) - 1)) - BigUint::one();
    let half_order = (&order - BigUint::one()) / 2u8;
    if scalars
        .iter()
        .any(|scalar| scalar <= &low || scalar > &half_order)
    {
        return Err("PQSB lock scalars are outside the safe generation range".into());
    }
    let pubkey = scalar_public_key(&key)?;
    let r = hex::decode(FIXED_R_HEX).unwrap();
    let openings: Vec<Vec<u8>> = scalars
        .iter()
        .map(|s| opening_der(&r, s, sighash_type as u8))
        .collect();
    let commitments: Vec<Vec<u8>> = openings.iter().map(|o| hash160(o)).collect();
    let unique: std::collections::HashSet<Vec<u8>> = commitments.iter().cloned().collect();
    if unique.len() != commitments.len() {
        return Err("PQSB lock contains duplicate commitments".into());
    }
    let mut signed: Vec<BigUint> = scalars
        .iter()
        .flat_map(|scalar| [scalar.clone(), &order - scalar])
        .collect();
    signed.sort();
    for pair in signed.windows(2) {
        if &pair[1] - &pair[0] <= 2u8 * &low {
            return Err("PQSB lock has overlapping scalar windows".into());
        }
    }
    if &signed[0] + &order - signed.last().unwrap() <= 2u8 * &low {
        return Err("PQSB lock has overlapping scalar windows".into());
    }
    let expected = p2wsh_pins_script(&commitments, &pubkey, &limits, pins)?;
    if expected != script {
        return Err("PQSB lock secrets do not match its script".into());
    }
    Ok((scalars, key, limits, pins, script, sighash_type))
}

fn matches_digest(
    z0: &BigUint,
    z1: &BigUint,
    signed: &[(BigUint, usize, i8)],
    exact_len: usize,
    order: &BigUint,
) -> Vec<(usize, i8)> {
    let delta = mod_sub(z0, z1, order) * 2u8 % order;
    let low = BigUint::one() << (8 * (exact_len - 28) - 9);
    let high = (BigUint::one() << (8 * (exact_len - 28) - 1)) - BigUint::one();
    let target = if delta.is_zero() {
        BigUint::zero()
    } else {
        order - &delta
    };
    let at = signed.partition_point(|entry| entry.0 < target);
    let mut found = Vec::new();
    for candidate in [
        at.checked_sub(1),
        (at < signed.len()).then_some(at),
        Some(0),
        signed.len().checked_sub(1),
    ]
    .into_iter()
    .flatten()
    {
        let (_, index, sign) = &signed[candidate];
        if found.contains(&(*index, *sign)) {
            continue;
        }
        let t = (delta.clone() + &signed[candidate].0) % order;
        let folded = if t <= order - &t { t } else { order - t };
        if folded >= low && folded <= high {
            found.push((*index, *sign));
        }
    }
    found
}

fn picks(n: usize, pins: usize, entries: &[usize]) -> Option<(Vec<usize>, Vec<usize>)> {
    let mut pool: Vec<usize> = (0..n).collect();
    let mut indexes = Vec::new();
    let mut tags = Vec::new();
    for (i, entry) in entries.iter().copied().enumerate() {
        let depth = pool.iter().position(|v| *v == entry)?;
        pool.remove(depth);
        indexes.push(depth);
        if i < pins {
            let tag_at = depth.checked_add(i)?;
            if tag_at >= pool.len() || entries[i + 1..].contains(&pool[tag_at]) {
                return None;
            }
            tags.push(pool.remove(tag_at));
        }
    }
    Some((indexes, tags))
}

fn arrangement_count(
    n: usize,
    h: usize,
    pins: usize,
    gates: u128,
    tags: u128,
    used: u128,
    shown: u128,
    memo: &mut HashMap<(u128, u128), u64>,
) -> u64 {
    let i = used.count_ones() as usize;
    if i == pins {
        return (1..=(h - pins) as u64).product();
    }
    if let Some(value) = memo.get(&(used, shown)) {
        return *value;
    }
    let gone = used | shown;
    let mut total = 0u64;
    for g in 0..h {
        let gb = 1u128 << g;
        if gates & gb == 0 || used & gb != 0 {
            continue;
        }
        let mut at = g + 1;
        let mut skip = i;
        while at < n && (gone & (1u128 << at) != 0 || skip > 0) {
            if gone & (1u128 << at) == 0 {
                skip -= 1;
            }
            at += 1;
        }
        if at < n && tags & (1u128 << at) != 0 && shown & (1u128 << at) == 0 {
            total += arrangement_count(
                n,
                h,
                pins,
                gates,
                tags,
                used | gb,
                shown | (1u128 << at),
                memo,
            );
        }
    }
    memo.insert((used, shown), total);
    total
}

fn assign_candidates(
    candidates: &[Vec<(usize, i8)>],
    n: usize,
    pins: usize,
) -> Option<Vec<(usize, i8)>> {
    fn recurse(
        i: usize,
        candidates: &[Vec<(usize, i8)>],
        chosen: &mut Vec<(usize, i8)>,
        used: u128,
        n: usize,
        pins: usize,
    ) -> bool {
        if i == candidates.len() {
            let entries: Vec<usize> = chosen.iter().map(|v| v.0).collect();
            let Some((_, tags)) = picks(n, pins, &entries) else {
                return false;
            };
            let gates = entries.iter().fold(0u128, |a, v| a | (1u128 << v));
            let tag_bits = tags.iter().fold(0u128, |a, v| a | (1u128 << v));
            let cutoff: u64 = (1..=(candidates.len() - pins) as u64).product();
            return arrangement_count(
                n,
                candidates.len(),
                pins,
                gates,
                tag_bits,
                0,
                0,
                &mut HashMap::new(),
            ) <= cutoff;
        }
        for candidate in &candidates[i] {
            let bit = 1u128 << candidate.0;
            if used & bit == 0 {
                chosen.push(*candidate);
                if recurse(i + 1, candidates, chosen, used | bit, n, pins) {
                    return true;
                }
                chosen.pop();
            }
        }
        false
    }
    let mut chosen = Vec::new();
    recurse(0, candidates, &mut chosen, 0, n, pins).then_some(chosen)
}

fn witness_items(
    digests: &[BigUint],
    scalars: &[BigUint],
    key: &BigUint,
    solution: &[(usize, i8)],
    pins: usize,
    script: &[u8],
    sighash_type: u8,
) -> Result<Vec<Vec<u8>>, String> {
    let order = BigUint::parse_bytes(SECP_N_HEX.as_bytes(), 16).unwrap();
    let half = (&order + BigUint::one()) / 2u8;
    let r = BigUint::parse_bytes(FIXED_R_HEX.as_bytes(), 16).unwrap();
    let r_inv = mod_pow(r.clone(), &order - 2u8, &order);
    let n = scalars.len();
    let entries: Vec<usize> = solution.iter().map(|v| v.0).collect();
    let (indexes, tags) =
        picks(n, pins, &entries).ok_or("PQSB solution does not satisfy its pinned picks")?;
    let mut groups: Vec<Vec<Vec<u8>>> = Vec::new();
    for (i, (j, sign)) in solution.iter().copied().enumerate() {
        let diff = mod_sub(&digests[i + 1], &digests[i], &order);
        let signed_s = if sign == 1 {
            scalars[j].clone()
        } else {
            &order - &scalars[j]
        };
        let t = (diff.clone() * 2u8 + signed_s.clone()) % &order;
        let folded = if t <= &order - &t { t } else { &order - t };
        let c = (signed_s * &half) % &order;
        let a = mod_sub(&c, &digests[i], &order) * &r_inv % &order;
        let neg_c = if c.is_zero() {
            BigUint::zero()
        } else {
            &order - &c
        };
        let b = mod_sub(&neg_c, &digests[i + 1], &order) * &r_inv % &order;
        if a.is_zero() || b.is_zero() {
            return Err("PQSB selected a zero ECDSA key; retry signing".into());
        }
        let t_der = opening_der(&r.to_bytes_be(), &folded, sighash_type);
        let a_pub = scalar_public_key(&a)?;
        let b_pub = scalar_public_key(&b)?;
        let opening = opening_der(
            &hex::decode(FIXED_R_HEX).unwrap(),
            &scalars[j],
            sighash_type,
        );
        let mut group = Vec::new();
        if i < pins {
            let tag_opening = opening_der(
                &hex::decode(FIXED_R_HEX).unwrap(),
                &scalars[tags[i]],
                sighash_type,
            );
            group.push(Sha256::digest(&tag_opening).to_vec());
        }
        group.push(t_der);
        group.push(a_pub);
        group.push(opening);
        group.push(b_pub);
        group.push(encode_num(indexes[i]));
        groups.push(group);
    }
    let mut result = vec![sign_digest(
        key,
        &scalar_digest(digests.last().ok_or("missing final digest")?)?,
        sighash_type,
    )?];
    for group in groups.iter().rev() {
        result.extend(group.iter().cloned());
    }
    result.push(script.to_vec());
    Ok(result)
}

fn scalar_digest(value: &BigUint) -> Result<[u8; 32], String> {
    scalar_bytes(value)
}

fn sign_spend(value: &Value) -> Result<Value, String> {
    const MAX_MONEY: u64 = 2_100_000_000_000_000;
    let (scalars, key, limits, pins, script, sighash_type) =
        parse_lock(value.get("lockData").ok_or("lockData is required")?)?;
    let amount = value
        .get("amountSats")
        .and_then(Value::as_u64)
        .ok_or("amountSats is required")?;
    let input_index = value
        .get("inputIndex")
        .and_then(Value::as_u64)
        .ok_or("inputIndex is required")? as usize;
    let funding_outputs = value
        .get("fundingOutputs")
        .and_then(Value::as_array)
        .ok_or("fundingOutputs is required")?;
    let tx_hex = value
        .get("txHex")
        .and_then(Value::as_str)
        .ok_or("txHex is required")?;
    let raw = hex::decode(tx_hex).map_err(|_| "transaction must be hex")?;
    if raw.len() > 200_000 {
        return Err("transaction exceeds 200 KB".into());
    }
    let mut tx = BitcoinTx::parse(&raw)?;
    if tx.inputs.is_empty()
        || tx.inputs.len() > 16
        || tx.inputs.len() != funding_outputs.len()
        || !(1..=2).contains(&tx.outputs.len())
        || input_index >= tx.inputs.len()
    {
        return Err("PQSB spend has an invalid input or output count".into());
    }
    if tx.inputs.len() > 1 && sighash_type != 0x81 {
        return Err("This legacy PQSB vault can only sign a single-input transaction.".into());
    }
    let mut input_total = 0u64;
    let mut seen_outpoints = std::collections::HashSet::new();
    for (input, funding) in tx.inputs.iter().zip(funding_outputs) {
        if !input.script_sig.is_empty() {
            return Err("PQSB spend inputs must not contain script signatures".into());
        }
        let txid = funding
            .get("txid")
            .and_then(Value::as_str)
            .ok_or("funding output txid is required")?
            .to_ascii_lowercase();
        if txid.len() != 64 || !txid.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("funding output txid must be 32-byte hex".into());
        }
        let vout = funding
            .get("vout")
            .and_then(Value::as_u64)
            .ok_or("funding output index is required")?;
        if vout > u32::MAX as u64 {
            return Err("funding output index is out of range".into());
        }
        let amount_sats = funding
            .get("amountSats")
            .and_then(Value::as_u64)
            .ok_or("funding output amount is required")?;
        if amount_sats == 0 || amount_sats > MAX_MONEY {
            return Err("funding output amount is out of range".into());
        }
        let mut txid_le = hex::decode(&txid).unwrap();
        txid_le.reverse();
        if input.txid.as_slice() != txid_le || input.vout != vout as u32 {
            return Err("transaction inputs do not match the selected PQSB funding outputs".into());
        }
        let outpoint_key = format!("{txid}:{vout}");
        if !seen_outpoints.insert(outpoint_key) {
            return Err("the same Bitcoin funding output cannot be selected more than once".into());
        }
        input_total = input_total
            .checked_add(amount_sats)
            .filter(|total| *total <= MAX_MONEY)
            .ok_or("total funding amount is out of range")?;
    }
    if funding_outputs[input_index]
        .get("amountSats")
        .and_then(Value::as_u64)
        != Some(amount)
    {
        return Err("selected funding amount does not match its vault input".into());
    }
    if !tx.inputs[input_index].witness.is_empty() {
        return Err("selected PQSB input has already been signed".into());
    }
    let locktime = tx.locktime;
    if !(500_000_000..=1_036_870_911).contains(&locktime)
        || value
            .get("startLocktime")
            .and_then(Value::as_u64)
            .is_some_and(|requested| requested != locktime as u64)
    {
        return Err("transaction locktime must be fixed before signing".into());
    }
    let output_total = tx
        .outputs
        .iter()
        .try_fold(0u64, |total, output| total.checked_add(output.value))
        .ok_or("transaction output total is invalid")?;
    if amount == 0
        || amount > MAX_MONEY
        || output_total == 0
        || output_total >= input_total
        || tx
            .outputs
            .iter()
            .any(|output| output.value == 0 || output.value > MAX_MONEY)
    {
        return Err("invalid send amount or fee".into());
    }
    let destination = value
        .get("destination")
        .and_then(Value::as_str)
        .ok_or("destination is required")?;
    let lock_network = value
        .get("lockData")
        .and_then(|v| v.get("networkId"))
        .and_then(Value::as_str);
    let request_network = value
        .get("networkId")
        .and_then(Value::as_str)
        .ok_or("networkId is required")?;
    let recipient_sats = value
        .get("recipientSats")
        .and_then(Value::as_u64)
        .unwrap_or(tx.outputs[0].value);
    if tx.outputs[0].value != recipient_sats
        || segwit_script_from_address(destination, request_network)? != tx.outputs[0].script_pubkey
    {
        return Err("transaction output does not match the destination address".into());
    }
    if tx.outputs.len() == 2 {
        let change_destination = value
            .get("changeDestination")
            .and_then(Value::as_str)
            .ok_or("changeDestination is required for a change output")?;
        if tx.outputs[1].value < 546
            || segwit_script_from_address(change_destination, request_network)?
                != tx.outputs[1].script_pubkey
        {
            return Err("transaction change output does not match the fresh PQSB vault".into());
        }
    } else if value
        .get("changeDestination")
        .and_then(Value::as_str)
        .is_some()
    {
        return Err("change vault was provided without a change output".into());
    }
    if lock_network.is_none() {
        return Err("PQSB lock is missing its network binding".into());
    }
    if lock_network.is_some_and(|network| network != request_network) {
        return Err("PQSB lock belongs to a different network".into());
    }
    let fee = input_total - output_total;
    let requested_fee = value
        .get("feeSats")
        .and_then(Value::as_u64)
        .ok_or("feeSats is required")?;
    if fee != requested_fee {
        return Err("transaction fee does not match the reviewed amount".into());
    }
    let fee_cap = value
        .get("maxFeeSats")
        .and_then(Value::as_u64)
        .unwrap_or(10_000);
    if fee > fee_cap {
        return Err("transaction fee exceeds the allowed fee limit".into());
    }

    let order = BigUint::parse_bytes(SECP_N_HEX.as_bytes(), 16).unwrap();
    let mut signed_scalars: Vec<(BigUint, usize, i8)> = scalars
        .iter()
        .enumerate()
        .flat_map(|(index, scalar)| [(scalar.clone(), index, 1i8), (&order - scalar, index, -1i8)])
        .collect();
    signed_scalars.sort_by(|a, b| a.0.cmp(&b.0));
    let first = (0..limits.len()).min_by_key(|i| limits[*i]).unwrap();
    let mut sequence = value
        .get("startSequence")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .clamp(1, 0x7fff_ffff);
    let locktime = tx.locktime;
    let max_tries = value
        .get("maxTries")
        .and_then(Value::as_u64)
        .unwrap_or(100_000)
        .clamp(1, 2_000_000);
    let mut tries = 0u64;
    while tries < max_tries && sequence <= 0x7fff_ffff {
        tx.inputs[input_index].sequence = 0x8000_0000 | sequence as u32;
        // With ANYONECANPAY, each input can search its own sequence independently.
        let prepared = prepare_bip143(
            &tx.inputs[input_index],
            &tx.outputs,
            tx.version,
            &script,
            amount,
            sighash_type,
        )?;
        if prepared.len() != limits.len() + 1 {
            return Err("PQSB script has an unexpected number of code separators".into());
        }
        let first0 = prepared[first + 1].digest(locktime, sighash_type);
        let first1 = prepared[first].digest(locktime, sighash_type);
        tries += 1;
        if !matches_digest(
            &BigUint::from_bytes_be(&first0),
            &BigUint::from_bytes_be(&first1),
            &signed_scalars,
            limits[first],
            &order,
        )
        .is_empty()
        {
            let digests: Vec<BigUint> = prepared
                .iter()
                .map(|p| BigUint::from_bytes_be(&p.digest(locktime, sighash_type)))
                .collect();
            let mut candidates: Vec<Vec<(usize, i8)>> = vec![Vec::new(); limits.len()];
            let mut positions: Vec<usize> = (0..limits.len()).collect();
            positions.sort_by_key(|i| limits[*i]);
            let mut possible = true;
            for i in positions {
                candidates[i] = matches_digest(
                    &digests[i + 1],
                    &digests[i],
                    &signed_scalars,
                    limits[i],
                    &order,
                );
                if candidates[i].is_empty() {
                    possible = false;
                    break;
                }
            }
            if possible {
                if let Some(solution) = assign_candidates(&candidates, scalars.len(), pins) {
                    if let Ok(witness) = witness_items(
                        &digests,
                        &scalars,
                        &key,
                        &solution,
                        pins,
                        &script,
                        sighash_type as u8,
                    ) {
                        tx.inputs[input_index].witness = witness;
                        return Ok(json!({
                            "signedTx": hex::encode(tx.serialize(true)),
                            "txid": tx.txid(),
                            "feeSats": fee,
                            "sighashType": sighash_type,
                            "sequence": tx.inputs[input_index].sequence,
                            "locktime": locktime,
                            "tries": tries,
                            "nextSequence": sequence.saturating_add(1),
                            "complete": true,
                        }));
                    }
                }
            }
        }
        sequence += 1;
    }
    Ok(json!({"complete":false,"tries":tries,"nextSequence":sequence}))
}

fn build_spend(value: &Value) -> Result<Value, String> {
    const MAX_MONEY: u64 = 2_100_000_000_000_000;
    let funding_outputs = value
        .get("fundingOutputs")
        .and_then(Value::as_array)
        .ok_or("fundingOutputs is required")?;
    if funding_outputs.is_empty() || funding_outputs.len() > 16 {
        return Err("a PQSB spend must use between 1 and 16 vault inputs".into());
    }
    let mut inputs = Vec::with_capacity(funding_outputs.len());
    let mut input_total = 0u64;
    let mut seen_outpoints = std::collections::HashSet::new();
    for funding in funding_outputs {
        let txid = funding
            .get("txid")
            .and_then(Value::as_str)
            .ok_or("funding output txid is required")?;
        if txid.len() != 64 || !txid.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("funding output txid must be 32-byte hex".into());
        }
        let mut reversed = hex::decode(txid).map_err(|_| "funding output txid must be hex")?;
        reversed.reverse();
        let vout = funding
            .get("vout")
            .and_then(Value::as_u64)
            .ok_or("funding output index is required")?;
        if vout > u32::MAX as u64 {
            return Err("funding output index is out of range".into());
        }
        let amount = funding
            .get("amountSats")
            .and_then(Value::as_u64)
            .ok_or("funding output amount is required")?;
        if amount == 0 || amount > MAX_MONEY {
            return Err("funding output amount is out of range".into());
        }
        if !seen_outpoints.insert(format!("{}:{vout}", txid.to_ascii_lowercase())) {
            return Err("the same Bitcoin funding output cannot be selected more than once".into());
        }
        input_total = input_total
            .checked_add(amount)
            .filter(|total| *total <= MAX_MONEY)
            .ok_or("total funding amount is out of range")?;
        let mut txid_bytes = [0u8; 32];
        txid_bytes.copy_from_slice(&reversed);
        inputs.push(TxInput {
            txid: txid_bytes,
            vout: vout as u32,
            script_sig: Vec::new(),
            sequence: 0xffff_ffff,
            witness: Vec::new(),
        });
    }
    let fee = value
        .get("feeSats")
        .and_then(Value::as_u64)
        .ok_or("feeSats is required")?;
    if fee == 0 || fee >= input_total || fee > 20_000 {
        return Err("invalid funding amount or fee".into());
    }
    let destination = value
        .get("destination")
        .and_then(Value::as_str)
        .ok_or("destination is required")?;
    let network_id = value
        .get("networkId")
        .and_then(Value::as_str)
        .ok_or("networkId is required")?;
    let output_script = segwit_script_from_address(destination, network_id)?;
    let change_destination = value.get("changeDestination").and_then(Value::as_str);
    if change_destination.is_none() && value.get("recipientSats").and_then(Value::as_u64).is_some()
    {
        return Err("a recipient amount requires a fresh change vault address".into());
    }
    let recipient_sats = value
        .get("recipientSats")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| input_total.saturating_sub(fee));
    if recipient_sats < 546 || recipient_sats > MAX_MONEY || recipient_sats >= input_total {
        return Err(
            "recipient amount must leave enough for the network fee and change vault".into(),
        );
    }
    let change_sats = input_total
        .checked_sub(recipient_sats)
        .and_then(|left| left.checked_sub(fee))
        .ok_or("recipient amount and fee exceed the confirmed balance")?;
    let outputs = if let Some(address) = change_destination {
        if change_sats < 546 {
            return Err("change is below the dust threshold for a fresh PQSB vault".into());
        }
        vec![
            TxOutput {
                value: recipient_sats,
                script_pubkey: output_script,
            },
            TxOutput {
                value: change_sats,
                script_pubkey: segwit_script_from_address(address, network_id)?,
            },
        ]
    } else {
        let send_sats = input_total
            .checked_sub(fee)
            .ok_or("fee exceeds confirmed balance")?;
        if send_sats < 546 {
            return Err("fee leaves no spendable output".into());
        }
        vec![TxOutput {
            value: send_sats,
            script_pubkey: output_script,
        }]
    };
    let locktime = value
        .get("locktime")
        .and_then(Value::as_u64)
        .ok_or("locktime is required")?;
    if !(500_000_000..=1_036_870_911).contains(&locktime) {
        return Err("locktime must be a past timestamp in the supported range".into());
    }
    let tx = BitcoinTx {
        version: 2,
        inputs,
        outputs,
        locktime: locktime as u32,
    };
    Ok(
        json!({"txHex":hex::encode(tx.serialize(false)),"feeSats":fee,"sendSats":recipient_sats,"changeSats":change_sats,"inputTotalSats":input_total,"inputCount":tx.inputs.len(),"destination":destination,"changeDestination":change_destination}),
    )
}

fn create_lock(
    bits: u64,
    network_id: &str,
    entropy: &[u8],
    signature_version: u64,
) -> Result<Value, String> {
    let sighash_type: u8 = match signature_version {
        1 => 1,
        2 => 0x81,
        _ => return Err("unsupported PQSB signature version".into()),
    };
    let limits = limits_for(bits).ok_or("unsupported PQSB level")?;
    let (n, pins) = level(bits).ok_or("unsupported PQSB level")?;
    let python_network = match network_id {
        "mainnet" => "main",
        "testnet4" => "test",
        _ => return Err("network must be Bitcoin Mainnet or Testnet 4".into()),
    };
    let mut rng = EntropyStream::new(entropy)?;
    let order = BigUint::parse_bytes(SECP_N_HEX.as_bytes(), 16).expect("secp256k1 order is valid");
    let max_d = *limits.iter().max().expect("supported levels are nonempty");
    let l = (BigUint::one() << (8 * (max_d - 28) - 1)) - BigUint::one();
    let lo = &l + BigUint::one();
    let hi = (&order - BigUint::one()) / 2u8 - &l;
    let width = (&hi - &lo + BigUint::one()) / n;
    let spread = &width - 2u8 * &l - BigUint::one();
    if spread.bits() < 200 {
        return Err("level leaves too little scalar-generation range".into());
    }

    let mut cells: Vec<usize> = (0..n).collect();
    for i in (1..cells.len()).rev() {
        let j = rng
            .below(&BigUint::from(i + 1))
            .to_usize()
            .ok_or("invalid shuffle index")?;
        cells.swap(i, j);
    }
    let scalars: Vec<BigUint> = cells
        .iter()
        .map(|cell| &lo + BigUint::from(*cell) * &width + rng.below(&spread))
        .collect();
    let key = BigUint::one() + rng.below(&(&order - BigUint::one()));
    let encoded_key = key.to_bytes_be();
    if encoded_key.len() > 32 {
        return Err("generated key exceeds 32 bytes".into());
    }
    let mut key_bytes = [0u8; 32];
    key_bytes[32 - encoded_key.len()..].copy_from_slice(&encoded_key);
    let secret_key = SigningKey::from_bytes((&key_bytes).into())
        .map_err(|_| "could not construct secp256k1 key")?;
    let pubkey = secret_key.verifying_key().to_encoded_point(true);
    let r = hex::decode(FIXED_R_HEX).expect("fixed signature scalar is valid hex");
    let openings: Vec<Vec<u8>> = scalars
        .iter()
        .map(|scalar| opening_der(&r, scalar, sighash_type))
        .collect();
    let commitments: Vec<Vec<u8>> = openings.iter().map(|opening| hash160(opening)).collect();
    let script = p2wsh_pins_script(&commitments, pubkey.as_bytes(), &limits, pins)?;
    let address = p2wsh_address(if network_id == "mainnet" { "bc" } else { "tb" }, &script);
    let lock = json!({
        "lock": "p2wsh-pins",
        "network": python_network,
        "limits": limits,
        "pins": pins,
        "signatureVersion": signature_version,
        "sighashType": sighash_type,
        "scalars": scalars.iter().map(padded_hex).collect::<Vec<_>>(),
        "key": padded_hex(&key),
        "script": hex::encode(&script),
        "spent_by": Value::Null,
    });
    Ok(
        json!({ "address": address, "level": bits, "networkId": network_id, "signatureVersion": signature_version, "lock": lock }),
    )
}

fn push(out: &mut Vec<u8>, data: &[u8]) -> Result<(), String> {
    match data.len() {
        0 => out.push(OP_0),
        1..=75 => {
            out.push(data.len() as u8);
            out.extend_from_slice(data);
        }
        76..=255 => {
            out.extend_from_slice(&[0x4c, data.len() as u8]);
            out.extend_from_slice(data);
        }
        256..=520 => {
            out.push(0x4d);
            out.extend_from_slice(&(data.len() as u16).to_le_bytes());
            out.extend_from_slice(data);
        }
        _ => return Err("script push exceeds the Bitcoin limit".into()),
    }
    Ok(())
}

fn encode_num(value: usize) -> Vec<u8> {
    if value == 0 {
        return vec![];
    }
    let mut n = value;
    let mut encoded = Vec::new();
    while n > 0 {
        encoded.push((n & 0xff) as u8);
        n >>= 8;
    }
    if encoded.last().is_some_and(|byte| byte & 0x80 != 0) {
        encoded.push(0);
    }
    encoded
}

fn num(out: &mut Vec<u8>, value: usize) -> Result<(), String> {
    if value == 0 {
        out.push(OP_0);
    } else if value <= 16 {
        out.push(OP_1 + value as u8 - 1);
    } else {
        push(out, &encode_num(value))?;
    }
    Ok(())
}

/// Byte-for-byte port of qsb2.p2wsh_pins.script_of for supported production levels.
pub fn p2wsh_pins_script(
    commitments: &[Vec<u8>],
    pubkey: &[u8],
    limits: &[usize],
    pins: usize,
) -> Result<Vec<u8>, String> {
    let n = commitments.len();
    let h = limits.len();
    if n == 0 || h == 0 || pins > h || n > 127 || h > 10 {
        return Err("invalid PQSB script dimensions".into());
    }
    if commitments.iter().any(|c| c.len() != 20) {
        return Err("each commitment must be 20 bytes".into());
    }
    if pubkey.len() != 33 {
        return Err("compressed public key must be 33 bytes".into());
    }
    if limits.iter().any(|d| !(1..=75).contains(d)) {
        return Err("digest length is outside the supported push range".into());
    }

    let mut script = Vec::with_capacity(2_300);
    for commitment in commitments.iter().rev() {
        push(&mut script, commitment)?;
    }

    let mut below: Vec<(u8, usize)> = Vec::new();
    for i in (0..h).rev() {
        if i < pins {
            below.push((b't', i));
        }
        below.extend_from_slice(&[(b'T', i), (b'A', i), (b'h', i), (b'B', i)]);
        below.push((b'i', i));
    }
    let (mut pool, mut top) = (n, 0usize);
    for i in 0..h {
        let depth = |label: (u8, usize),
                     top: usize,
                     pool: usize,
                     below: &[(u8, usize)]|
         -> Result<usize, String> {
            let pos = below
                .iter()
                .position(|v| *v == label)
                .ok_or("internal script stack model mismatch")?;
            Ok(top + pool + below.len() - 1 - pos)
        };
        if i < pins {
            num(&mut script, depth((b'i', i), top, pool, &below)?)?;
            script.push(OP_PICK);
        } else {
            num(&mut script, depth((b'i', i), top, pool, &below)?)?;
            script.push(OP_ROLL);
            below.retain(|v| *v != (b'i', i));
        }
        script.push(OP_ROLL);
        pool -= 1;
        top = 1;
        num(&mut script, depth((b'h', i), top, pool, &below)?)?;
        script.extend_from_slice(&[OP_PICK, OP_HASH160, OP_EQUALVERIFY]);
        top = 0;
        if i < pins {
            num(&mut script, depth((b'i', i), top, pool, &below)?)?;
            script.push(OP_ROLL);
            below.retain(|v| *v != (b'i', i));
            if i > 0 {
                num(&mut script, i)?;
                script.push(OP_ADD);
            }
            script.push(OP_ROLL);
            pool -= 1;
            top = 1;
            num(&mut script, depth((b't', i), top, pool, &below)?)?;
            script.extend_from_slice(&[OP_ROLL, OP_RIPEMD160, OP_EQUALVERIFY]);
            below.retain(|v| *v != (b't', i));
            top = 0;
        }
    }
    for _ in 0..(pool / 2) {
        script.push(OP_2DROP);
    }
    if pool % 2 != 0 {
        script.push(OP_DROP);
    }
    for limit in limits {
        script.extend_from_slice(&[OP_OVER]);
        num(&mut script, 3)?;
        script.extend_from_slice(&[OP_PICK, OP_CHECKSIGVERIFY]);
        num(&mut script, 3)?;
        script.extend_from_slice(&[OP_PICK, OP_SIZE]);
        num(&mut script, *limit)?;
        script.extend_from_slice(&[
            OP_EQUALVERIFY,
            OP_OVER,
            OP_CHECKSIGVERIFY,
            OP_CODESEPARATOR,
            OP_CHECKSIGVERIFY,
            OP_CHECKSIGVERIFY,
        ]);
    }
    push(&mut script, pubkey)?;
    script.push(OP_CHECKSIG);
    Ok(script)
}

fn build_request(value: &Value) -> Result<Vec<u8>, String> {
    let bits = value
        .get("level")
        .and_then(Value::as_u64)
        .ok_or("level is required")?;
    let cfg = level(bits).ok_or("unsupported PQSB level")?;
    let limits = limits_for(bits).ok_or("unsupported PQSB level")?;
    let commitments = value
        .get("commitments")
        .and_then(Value::as_array)
        .ok_or("commitments are required")?
        .iter()
        .map(|v| {
            hex::decode(v.as_str().ok_or("commitment must be hex")?)
                .map_err(|_| "invalid commitment hex".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let pubkey = hex::decode(
        value
            .get("pubkey")
            .and_then(Value::as_str)
            .ok_or("pubkey is required")?,
    )
    .map_err(|_| "invalid public key hex".to_string())?;
    if commitments.len() != cfg.0 {
        return Err("wrong commitment count for level".into());
    }
    let built = p2wsh_pins_script(&commitments, &pubkey, &limits, cfg.1)?;
    Ok(built)
}

fn process_request(value: &Value) -> Result<Value, String> {
    match value
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("build-script")
    {
        "build-script" => Ok(json!({"script": hex::encode(build_request(value)?)})),
        "create-lock" => {
            let bits = value
                .get("level")
                .and_then(Value::as_u64)
                .ok_or("level is required")?;
            let network_id = value
                .get("networkId")
                .and_then(Value::as_str)
                .ok_or("networkId is required")?;
            let entropy = hex::decode(
                value
                    .get("entropy")
                    .and_then(Value::as_str)
                    .ok_or("entropy is required")?,
            )
            .map_err(|_| "entropy must be hex".to_string())?;
            let signature_version = value
                .get("signatureVersion")
                .and_then(Value::as_u64)
                .unwrap_or(2);
            create_lock(bits, network_id, &entropy, signature_version)
        }
        "sign-spend" => sign_spend(value),
        "build-spend" => build_spend(value),
        _ => Err("unsupported PQSB action".into()),
    }
}

/// JSON boundary shared by the browser WASM export and the native parity test.
pub fn handle_json(raw: &[u8]) -> Vec<u8> {
    let response = if raw.len() > 64_000 {
        json!({"error":"invalid or oversized request"})
    } else {
        match std::str::from_utf8(raw)
            .map_err(|_| "request is not UTF-8".to_string())
            .and_then(|text| {
                serde_json::from_str::<Value>(text).map_err(|_| "invalid JSON".to_string())
            })
            .and_then(|value| process_request(&value))
        {
            Ok(result) => result,
            Err(error) => json!({"error": error}),
        }
    };
    serde_json::to_vec(&response).expect("JSON response serializes")
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn pqsb_alloc(len: usize) -> *mut u8 {
    if len == 0 || len > 64_000 {
        return std::ptr::null_mut();
    }
    let mut buffer = Vec::<u8>::with_capacity(len);
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn pqsb_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(Vec::from_raw_parts(ptr, 0, len));
    }
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn pqsb_run(ptr: *const u8, len: usize) -> *mut u8 {
    let mut encoded = if ptr.is_null() {
        handle_json(&[])
    } else {
        handle_json(std::slice::from_raw_parts(ptr, len))
    };
    encoded.push(0);
    let mut result = encoded.into_boxed_slice();
    let output = result.as_mut_ptr();
    std::mem::forget(result);
    output
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn pqsb_free_result(ptr: *mut u8) {
    if !ptr.is_null() {
        let mut len = 0usize;
        while *ptr.add(len) != 0 {
            len += 1;
        }
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
            ptr,
            len + 1,
        )));
    }
}

#[cfg(test)]
mod tests {
    use super::{encode_num, limits_for};

    #[test]
    fn script_number_encoding_matches_bitcoin_minimal_form() {
        assert_eq!(encode_num(0), Vec::<u8>::new());
        assert_eq!(encode_num(16), vec![16]);
        assert_eq!(encode_num(128), vec![128, 0]);
        assert_eq!(encode_num(256), vec![0, 1]);
    }

    #[test]
    fn levels_match_python_layouts() {
        assert_eq!(
            limits_for(64).unwrap(),
            [58, 59, 59, 59, 59, 59, 59, 59, 59]
        );
        assert_eq!(limits_for(72).unwrap()[0], 57);
        assert_eq!(limits_for(80).unwrap()[0], 56);
        assert_eq!(limits_for(87).unwrap(), [55, 59, 59, 59, 59, 59, 59, 59]);
        assert_eq!(limits_for(88).unwrap()[0], 55);
        assert_eq!(limits_for(95).unwrap(), [55, 58, 59, 59, 59, 59, 59, 59]);
    }
}
