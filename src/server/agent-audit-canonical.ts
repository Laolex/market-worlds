import crypto from "node:crypto";

function quote(value: string): string {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError("JCS strings must not contain unpaired surrogates");
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError("JCS strings must not contain unpaired surrogates");
    }
  }
  return JSON.stringify(value);
}

function serialize(value: unknown, ancestors: WeakSet<object>): string {
  if (value === null) return "null";
  if (typeof value === "string") return quote(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("JCS numbers must be finite");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") {
    throw new TypeError("JCS values must be JSON-compatible");
  }
  if (ancestors.has(value)) throw new TypeError("JCS values must not be cyclic");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.some((key) => typeof key === "symbol")) {
        throw new TypeError("JCS arrays must not contain symbol keys");
      }
      for (const key of ownKeys) {
        if (key === "length") continue;
        const index = Number(key);
        if (!Number.isSafeInteger(index) || index < 0 || index >= value.length || String(index) !== key) {
          throw new TypeError("JCS arrays must not contain extra properties");
        }
      }
      const parts: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
          throw new TypeError("JCS arrays must not contain sparse entries or accessors");
        }
        parts.push(serialize(descriptor.value, ancestors));
      }
      return `[${parts.join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("JCS objects must be plain objects");
    }
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some((key) => typeof key === "symbol")) {
      throw new TypeError("JCS objects must not contain symbol keys");
    }
    const keys = ownKeys.filter((key): key is string => typeof key === "string");
    if (keys.some((key) => !Object.getOwnPropertyDescriptor(value, key)?.enumerable)) {
      throw new TypeError("JCS objects must not contain non-enumerable properties");
    }
    keys.sort();
    const properties: string[] = [];
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
        throw new TypeError("JCS objects must contain enumerable data properties");
      }
      properties.push(`${quote(key)}:${serialize(descriptor.value, ancestors)}`);
    }
    return `{${properties.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalJsonJcs(value: unknown): string {
  return serialize(value, new WeakSet<object>());
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function hashCanonicalJson(value: unknown): string {
  return sha256Hex(canonicalJsonJcs(value));
}

export function hashIdempotencyKey(value: string): string {
  if (value.length < 1 || value.length > 256) {
    throw new TypeError("Idempotency keys must contain between 1 and 256 characters");
  }
  return sha256Hex(value);
}
