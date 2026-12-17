import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { devicePublicKeysMatch, normalizeDevicePublicKey } from "@/lib/services/activations";

function makePublicKey() {
  const pair = generateKeyPairSync("ed25519");
  return Buffer.from(pair.publicKey.export({ type: "spki", format: "der" }));
}

describe("已激活设备的公钥连续性", () => {
  it("比较规范化的 Ed25519 SPKI DER 并拒绝不同或缺失的登记公钥", () => {
    const original = makePublicKey();
    const another = makePublicKey();

    expect(normalizeDevicePublicKey(original.toString("base64url")).equals(original)).toBe(true);
    expect(devicePublicKeysMatch(original, original)).toBe(true);
    expect(devicePublicKeysMatch(original, another)).toBe(false);
    expect(devicePublicKeysMatch(null, original)).toBe(false);
  });

  it("拒绝无法规范化的存储公钥，不让历史坏数据导致权限放行", () => {
    expect(devicePublicKeysMatch(Buffer.alloc(44), makePublicKey())).toBe(false);
  });
});
