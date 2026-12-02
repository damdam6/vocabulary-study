/**
 * 내부 RPC 진입점 — MCP Worker가 Service Binding(`entrypoint: "VocaInternal"`)으로만 호출한다.
 * 기본 fetch 진입점과 달리 공개 URL이 없으므로 신뢰 경계가 되고, 호출자는 비밀번호 대신
 * OAuth 승인 때 확인된 프로필 ID를 넘긴다. 등록·탭 생성 규칙은 HTTP 라우트와 같은 함수를 쓴다.
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  InternalProfile,
  InternalResult,
  InternalTab,
  TabSettingsChange,
  VocaContext,
  VocaInternalApi,
  VocaRegisterResult,
} from "../shared/vocaInternal.ts";
import type { RegistrationWord } from "../shared/registration.ts";
import { isStudyModes } from "../shared/studyModes.ts";
import { findProfileByPassword } from "./lib/auth.ts";
import { getProfiles, type Profile } from "./lib/profiles.ts";
import { normalizeTabName } from "./lib/register.ts";
import { readTabModes } from "./lib/tabModes.ts";
import { registerWordsForProfile } from "./routes/register.ts";
import { renameTab, saveTabSettings, type TabManageOutcome } from "./routes/tab-manage.ts";
import { createTabForProfile } from "./routes/tabs.ts";

const PROFILE_NOT_FOUND = {
  ok: false,
  code: "profile_not_found",
  error: "연결된 단어장 프로필을 찾을 수 없습니다. MCP 연결을 다시 승인하세요.",
} as const;

function toFailure(outcome: Extract<TabManageOutcome, { ok: false }>): { ok: false; code: "conflict" | "invalid_settings"; error: string } {
  return { ok: false, code: outcome.status === 409 ? "conflict" : "invalid_settings", error: outcome.error };
}

function toInternalProfile(profile: Profile): InternalProfile {
  return { id: profile.id, name: profile.name, contentType: profile.contentType };
}

export class VocaInternal extends WorkerEntrypoint<Env> implements VocaInternalApi {
  async authenticate(password: string): Promise<InternalProfile | null> {
    if (typeof password !== "string" || password === "") return null;
    const profile = await findProfileByPassword(this.env, password);
    return profile ? toInternalProfile(profile) : null;
  }

  async getContext(profileId: string): Promise<InternalResult<VocaContext>> {
    const profile = this.#profile(profileId);
    if (!profile) return PROFILE_NOT_FOUND;
    const { tabs, disabledIds } = await readTabModes(this.env, profile);
    return {
      ok: true,
      profile: toInternalProfile(profile),
      tabs: tabs.map((tab) => ({ name: tab.name, modes: tab.modes, disabled: disabledIds.has(tab.id) })),
    };
  }

  async createTab(profileId: string, name: string): Promise<InternalResult<{ name: string; created: boolean }>> {
    const profile = this.#profile(profileId);
    if (!profile) return PROFILE_NOT_FOUND;
    const outcome = await createTabForProfile(this.env, profile, name);
    if (!outcome.ok) return { ok: false, code: "invalid_tab", error: outcome.error };
    return { ok: true, name: outcome.name, created: outcome.created };
  }

  /**
   * 탭 관리 화면의 옵션(출제 유형·표시·이름)을 바꾼다. 저장은 화면과 같은 saveTabSettings·renameTab이
   * 하고, 여기서는 이름으로 탭을 찾고 쓰기 전에 모든 값을 검증해 일부만 반영되는 일을 줄인다.
   */
  async updateTabSettings(profileId: string, tabName: string, change: TabSettingsChange): Promise<InternalResult<{ tab: InternalTab }>> {
    const profile = this.#profile(profileId);
    if (!profile) return PROFILE_NOT_FOUND;
    if (change.modes !== undefined && !isStudyModes(change.modes)) {
      return { ok: false, code: "invalid_settings", error: "출제 유형은 뜻 보기(m1)·쓰기(m2) 중 하나 이상이어야 합니다." };
    }
    if (change.disabled !== undefined && typeof change.disabled !== "boolean") {
      return { ok: false, code: "invalid_settings", error: "표시 여부는 true/false여야 합니다." };
    }
    let newName: string | undefined;
    if (change.name !== undefined) {
      const nameResult = normalizeTabName(change.name);
      if ("error" in nameResult) return { ok: false, code: "invalid_tab", error: nameResult.error };
      newName = nameResult.name;
    }

    const { tabs, sheets, disabledIds } = await readTabModes(this.env, profile);
    const target = tabs.find((tab) => tab.name === tabName.trim());
    if (!target) return { ok: false, code: "tab_not_found", error: `"${tabName}" 탭이 없습니다.` };
    const renaming = newName !== undefined && newName !== target.name;
    if (renaming && sheets.some((sheet) => sheet.name === newName)) {
      return { ok: false, code: "conflict", error: "같은 이름의 탭이 이미 있습니다." };
    }

    const modes = change.modes ?? target.modes;
    const disabled = change.disabled ?? disabledIds.has(target.id);
    if (change.modes !== undefined || change.disabled !== undefined) {
      const saved = await saveTabSettings(this.env, profile, { tabs: [{ id: target.id, modes, disabled }] });
      if (!saved.ok) return toFailure(saved);
    }
    if (renaming) {
      const renamed = await renameTab(this.env, profile, { id: target.id, name: newName });
      if (!renamed.ok) return toFailure(renamed);
    }
    return { ok: true, tab: { name: renaming ? newName! : target.name, modes, disabled } };
  }

  async registerWords(profileId: string, tab: string, words: RegistrationWord[]): Promise<InternalResult<VocaRegisterResult>> {
    const profile = this.#profile(profileId);
    if (!profile) return PROFILE_NOT_FOUND;
    // createTab은 보내지 않는다 — 탭 생성은 사용자가 요청했을 때 createTab으로만 한다.
    const outcome = await registerWordsForProfile(this.env, profile, { tab, words });
    if (!outcome.ok) return outcome;
    return { ok: true, tab: outcome.tab, added: outcome.added, skipped: outcome.skipped };
  }

  #profile(profileId: string): Profile | undefined {
    return getProfiles(this.env).find((profile) => profile.id === profileId);
  }
}
