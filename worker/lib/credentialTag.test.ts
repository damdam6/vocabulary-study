import { describe, expect, it } from "vitest";
import { credentialTag, verifyCredentialTag } from "./credentialTag.ts";
import type { Profile } from "./profiles.ts";

const SECRET = "test-mcp-grant-secret-0123456789abcdef";
const env = { MCP_GRANT_SECRET: SECRET } as Env;
const profile: Profile = { id: "en", name: "영어", password: "en-pass", sheetId: "sheet", modes: ["m1"], contentType: "generic" };

describe("credentialTag", () => {
  it("같은 프로필·비밀번호·키면 같은 증표가 맞는다", async () => {
    const tag = await credentialTag(env, profile);
    expect(tag).toMatch(/^[\w-]{43}$/);
    expect(await credentialTag(env, profile)).toBe(tag);
    expect(await verifyCredentialTag(env, profile, tag)).toBe(true);
  });

  it("비밀번호·프로필 ID·키 중 하나라도 바뀌면 맞지 않는다", async () => {
    const tag = await credentialTag(env, profile);
    expect(await verifyCredentialTag(env, { ...profile, password: "en-pass-2" }, tag)).toBe(false);
    expect(await verifyCredentialTag(env, { ...profile, id: "en2" }, tag)).toBe(false);
    expect(await verifyCredentialTag({ MCP_GRANT_SECRET: `${SECRET}-rotated` } as Env, profile, tag)).toBe(false);
  });

  it("형식이 틀린 증표는 false", async () => {
    const tag = await credentialTag(env, profile);
    for (const bad of ["", tag.slice(1), `${tag}A`, `${tag.slice(0, 42)}+`, null, 42]) {
      expect(await verifyCredentialTag(env, profile, bad)).toBe(false);
    }
  });

  it("키가 없거나 짧으면 증표를 만들지도 확인하지도 않고 던진다", async () => {
    for (const broken of [{}, { MCP_GRANT_SECRET: "short" }] as Env[]) {
      await expect(credentialTag(broken, profile)).rejects.toThrow("MCP_GRANT_SECRET");
      await expect(verifyCredentialTag(broken, profile, "A".repeat(43))).rejects.toThrow("MCP_GRANT_SECRET");
    }
  });
});
