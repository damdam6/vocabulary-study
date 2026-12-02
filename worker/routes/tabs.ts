/**
 * GET /api/tabs — 학습 대상 탭 목록(`_` 접두·비활성 탭 제외). 등록 화면의 탭 선택 목록이 사용한다(플랜 §6).
 * POST /api/tabs — 단어 탭 생성(#120). 탭 관리 화면 "생성" 버튼이 클릭 시점에 호출한다 — 트림 후
 * 기존 탭과 같으면 생성 없이 성공(멱등, created: false — 그 탭을 선택하라는 의미), 새 이름이면
 * lib/tabs.ts 공통 로직으로 생성(헤더 복사/기본 헤더 부트스트랩). 이름 규칙은 등록과 같은
 * normalizeTabName이 단일 원본이다.
 */

import { getWordTabTitles } from "../lib/words.ts";
import { createWordTab } from "../lib/tabs.ts";
import { normalizeTabName } from "../lib/register.ts";
import { readTabModes } from "../lib/tabModes.ts";
import type { Profile } from "../lib/profiles.ts";

export async function handleGetTabs(_request: Request, env: Env, profile: Profile): Promise<Response> {
  const { tabs, disabledIds } = await readTabModes(env, profile);
  return Response.json({ tabs: tabs.filter((tab) => !disabledIds.has(tab.id)).map((tab) => tab.name) });
}

export type CreateTabOutcome =
  | { ok: true; name: string; created: boolean }
  | { ok: false; error: string };

/** 탭 생성 규칙 본체 — HTTP 라우트와 MCP 내부 진입점(worker/internal.ts)이 공유한다. */
export async function createTabForProfile(env: Env, profile: Profile, rawName: unknown): Promise<CreateTabOutcome> {
  const nameResult = normalizeTabName(rawName);
  if ("error" in nameResult) {
    return { ok: false, error: nameResult.error };
  }
  const name = nameResult.name;

  const wordTabs = await getWordTabTitles(env, profile.sheetId);
  if (wordTabs.includes(name)) {
    return { ok: true, name, created: false };
  }
  await createWordTab(env, profile.sheetId, name, wordTabs, profile.contentType);
  return { ok: true, name, created: true };
}

export async function handleCreateTab(request: Request, env: Env, profile: Profile): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null) {
    return Response.json({ error: "name 필드가 필요합니다" }, { status: 400 });
  }

  const outcome = await createTabForProfile(env, profile, (body as Record<string, unknown>).name);
  if (!outcome.ok) {
    return Response.json({ error: outcome.error }, { status: 400 });
  }
  return Response.json({ name: outcome.name, created: outcome.created });
}
