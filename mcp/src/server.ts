/**
 * voca MCP 도구 정의. 요청마다 연결된 프로필(OAuth grant의 props)로 서버를 새로 만들어,
 * 그 프로필의 콘텐츠 타입에 맞는 단어 필드만 도구 입력 형식으로 노출한다.
 * 시트 읽기·쓰기는 모두 vocabulary-study의 VocaInternal 진입점이 한다.
 */

import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod";
import { MAX_REGISTER_WORDS } from "../../shared/registration.ts";
import type { StudyMode } from "../../shared/studyModes.ts";
import type { InternalResult, InternalTab, TabSettingsChange, VocaInternalApi } from "../../shared/vocaInternal.ts";
import { grantOf, type AuthProps } from "./env.ts";
import { formatRowNotes, listPreview, prepareWords, type RowNote } from "./words.ts";

const SERVER_INSTRUCTIONS = `This server adds words to the user's "voca" vocabulary study spreadsheet (Google Sheets).
Workflow:
1. Call get_vocabulary_context first. It tells you the connected profile, its content type and its tabs (word lists).
2. Pick the tab the user named, using the exact tab name. Only call create_tab when the user asked for a new tab.
3. Call register_words with the words. It only appends: words already in the tab are skipped, existing rows and study history are never changed or deleted.
Tab options (study modes, visibility, name) can be changed with update_tab_settings, only when the user asks. Tabs cannot be deleted through this server.
Limits: at most ${MAX_REGISTER_WORDS} words per call. For a longer list, split it and call register_words one chunk at a time (not in parallel).
If a call reports invalid rows or pinyin warnings, nothing was written. Fix the listed rows (or, for pinyin warnings, confirm with the user) and call again.
Re-sending the same words is safe: already-registered words come back as skipped.
Report results to the user in their language with the counts and any skipped words.`;

const SHEET_UNAVAILABLE = "단어장 시트에 접근하지 못했습니다. 잠시 후 다시 시도하세요.";

const zhWord = z.object({
  hanzi: z.string().describe("Chinese text, a word or a sentence (simplified characters as the user's list has them)."),
  pinyin: z.string().describe("Pinyin with a dictionary tone mark on every Han syllable, e.g. \"jīngjì\". Neutral tones and tone sandhi spellings are rejected."),
  meaning: z.string().describe("Meaning in Korean."),
});

const genericWord = z.object({
  term: z.string().describe("The headword (word or phrase being studied)."),
  note: z.string().optional().describe("Optional auxiliary notation: part of speech, reading, pronunciation, etc."),
  meaning: z.string().describe("Meaning in Korean."),
});

/** 웹의 출제 유형 m1(뜻 보기: 표제어를 보고 뜻 떠올리기)·m2(쓰기: 뜻을 보고 표제어 입력)를 모델이 읽기 쉬운 이름으로. */
const STUDY_MODE_IDS = { meaning: "m1", writing: "m2" } as const satisfies Record<string, StudyMode>;
type StudyModeName = keyof typeof STUDY_MODE_IDS;
const STUDY_MODE_LABELS: Record<StudyModeName, string> = { meaning: "뜻 보기", writing: "쓰기" };

const studyModesField = z
  .array(z.enum(["meaning", "writing"]))
  .min(1)
  .max(2)
  .describe(
    "Quiz types for the tab, at least one: \"meaning\" = 뜻 보기 (see the headword, recall the meaning), " +
      "\"writing\" = 쓰기 (see the meaning, type the headword).",
  );
const visibleField = z
  .boolean()
  .describe("false hides the tab from the home screen and study sessions (표시 off). Its words and history stay.");

function toModeIds(names: readonly StudyModeName[]): StudyMode[] {
  return (["meaning", "writing"] as const).filter((name) => names.includes(name)).map((name) => STUDY_MODE_IDS[name]);
}

function toModeNames(modes: readonly StudyMode[]): StudyModeName[] {
  return (["meaning", "writing"] as const).filter((name) => modes.includes(STUDY_MODE_IDS[name]));
}

/** 내부 탭 표현(m1/m2, disabled)을 도구 출력(meaning/writing, visible)으로. */
function toTabOutput(tab: InternalTab) {
  return { name: tab.name, studyModes: toModeNames(tab.modes), visible: !tab.disabled };
}

function describeTab(tab: ReturnType<typeof toTabOutput>): string {
  const modes = tab.studyModes.map((mode) => STUDY_MODE_LABELS[mode]).join("·");
  return `${tab.name}(${modes}${tab.visible ? "" : ", 숨김"})`;
}

function settingsChange(args: { studyModes?: StudyModeName[]; visible?: boolean; newName?: string }): TabSettingsChange {
  return {
    ...(args.studyModes ? { modes: toModeIds(args.studyModes) } : {}),
    ...(args.visible !== undefined ? { disabled: !args.visible } : {}),
    ...(args.newName !== undefined ? { name: args.newName } : {}),
  };
}

const tabSchema = z.object({ name: z.string(), studyModes: z.array(z.enum(["meaning", "writing"])), visible: z.boolean() });

const rowNoteSchema = z.object({ row: z.number(), headword: z.string(), messages: z.array(z.string()) });

const registerOutput = z.object({
  status: z.enum(["registered", "needs_review"]),
  tab: z.string(),
  added: z.array(z.string()).describe("Headwords newly written to the tab."),
  skipped: z.array(z.string()).describe("Headwords that were already in the tab and were left as they are."),
  warnings: z.array(rowNoteSchema),
});

function text(value: string): CallToolResult["content"] {
  return [{ type: "text", text: value }];
}

function toolError(message: string): CallToolResult {
  return { isError: true, content: text(message) };
}

/** RPC 실패(예외)는 원인과 무관하게 같은 안내로 바꾸고 로그에만 남긴다 — 프로필 비밀값은 싣지 않는다. */
async function call<T>(label: string, run: () => Promise<InternalResult<T>>): Promise<InternalResult<T> | null> {
  try {
    return await run();
  } catch (error) {
    console.error(`[voca-mcp] ${label} failed`, error instanceof Error ? error.message : String(error));
    return null;
  }
}

export function createVocaServer(voca: VocaInternalApi, props: AuthProps): McpServer {
  const server = new McpServer(
    { name: "voca", title: "voca 단어장", version: "1.0.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );
  const zh = props.contentType === "zh";
  const grant = grantOf(props);

  server.registerTool(
    "get_vocabulary_context",
    {
      title: "단어장 정보 보기",
      description:
        "Returns the connected vocabulary profile (name and content type), which word fields register_words expects, " +
        "and the tabs (word lists) in sheet order with their options: study modes and visibility. " +
        "Hidden tabs (visible: false) are left out of study but can still receive words.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        profileName: z.string(),
        contentType: z.enum(["zh", "generic"]),
        wordFields: z.string(),
        tabs: z.array(tabSchema),
        maxWordsPerCall: z.number(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const result = await call("getContext", () => voca.getContext(grant));
      if (!result) return toolError(SHEET_UNAVAILABLE);
      if (!result.ok) return toolError(result.error);
      const wordFields = zh
        ? "hanzi (Chinese text), pinyin (dictionary tone on every Han syllable), meaning (Korean)"
        : "term (headword), note (optional auxiliary notation), meaning (Korean)";
      const output = {
        profileName: result.profile.name,
        contentType: result.profile.contentType,
        wordFields,
        tabs: result.tabs.map(toTabOutput),
        maxWordsPerCall: MAX_REGISTER_WORDS,
      };
      const tabList = output.tabs.length ? output.tabs.map(describeTab).join(", ") : "없음";
      return {
        content: text(`프로필 "${output.profileName}" (${output.contentType}). 탭: ${tabList}`),
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "create_tab",
    {
      title: "새 탭 만들기",
      description:
        "Creates a new word tab at the top of the tab list, with the same header row as the other tabs. " +
        "Call it only when the user asks for a new tab. Optional studyModes/visible set the new tab's options " +
        "(otherwise the profile defaults apply). Idempotent: if a tab with this name exists, it is left as is " +
        "(options included) and created is false — use update_tab_settings to change an existing tab.",
      inputSchema: z.object({
        name: z.string().describe("Tab name. Leading/trailing spaces are trimmed; it must not start with \"_\"."),
        studyModes: studyModesField.optional(),
        visible: visibleField.optional(),
      }),
      outputSchema: z.object({ name: z.string(), created: z.boolean(), tab: tabSchema.optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, studyModes, visible }) => {
      const result = await call("createTab", () => voca.createTab(grant, name));
      if (!result) return toolError(SHEET_UNAVAILABLE);
      if (!result.ok) return toolError(result.error);
      if (!result.created) {
        return {
          content: text(`"${result.name}" 탭은 이미 있어 그대로 두었습니다.${studyModes || visible !== undefined ? " 옵션을 바꾸려면 update_tab_settings를 쓰세요." : ""}`),
          structuredContent: { name: result.name, created: false },
        };
      }
      const change = settingsChange({ studyModes, visible });
      if (Object.keys(change).length === 0) {
        return { content: text(`"${result.name}" 탭을 만들었습니다.`), structuredContent: { name: result.name, created: true } };
      }
      const updated = await call("updateTabSettings", () => voca.updateTabSettings(grant, result.name, change));
      if (!updated || !updated.ok) {
        return toolError(
          `"${result.name}" 탭은 만들었지만 옵션을 저장하지 못했습니다${updated ? `(${updated.error})` : ""}. update_tab_settings로 다시 설정하세요.`,
        );
      }
      const tab = toTabOutput(updated.tab);
      return {
        content: text(`"${tab.name}" 탭을 만들었습니다. 옵션: ${describeTab(tab)}`),
        structuredContent: { name: tab.name, created: true, tab },
      };
    },
  );

  server.registerTool(
    "update_tab_settings",
    {
      title: "탭 옵션 바꾸기",
      description:
        "Changes an existing tab's options, the same ones as the web tab-management screen: study modes, visibility and name. " +
        "Give only the options to change. Words and study history are not affected (renaming keeps them). " +
        "Call it only when the user asks. Tabs cannot be deleted or reordered through this server.",
      inputSchema: z.object({
        tab: z.string().describe("Current exact tab name."),
        studyModes: studyModesField.optional(),
        visible: visibleField.optional(),
        newName: z.string().optional().describe("New tab name. Must not start with \"_\" or clash with another tab."),
      }),
      outputSchema: z.object({ tab: tabSchema }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ tab, studyModes, visible, newName }) => {
      const change = settingsChange({ studyModes, visible, newName });
      if (Object.keys(change).length === 0) {
        return toolError("바꿀 옵션이 없습니다. studyModes, visible, newName 중 하나 이상을 주세요.");
      }
      const result = await call("updateTabSettings", () => voca.updateTabSettings(grant, tab, change));
      if (!result) return toolError(SHEET_UNAVAILABLE);
      if (!result.ok) {
        if (result.code === "tab_not_found") {
          return toolError(`"${tab}" 탭이 없습니다. get_vocabulary_context로 탭 이름을 확인하세요.`);
        }
        return toolError(result.error);
      }
      const output = { tab: toTabOutput(result.tab) };
      return { content: text(`탭 옵션을 저장했습니다: ${describeTab(output.tab)}`), structuredContent: output };
    },
  );

  const wordsField = z
    .array(zh ? zhWord : genericWord)
    .min(1)
    .max(MAX_REGISTER_WORDS)
    .describe(`1 to ${MAX_REGISTER_WORDS} words. Each headword must appear only once in the list.`);
  const registerInput = zh
    ? z.object({
        tab: z.string().describe("Exact name of an existing tab."),
        words: wordsField,
        acceptPinyinWarnings: z
          .boolean()
          .optional()
          .describe("Set to true only after the user reviewed the pinyin warnings returned by a previous call."),
      })
    : z.object({ tab: z.string().describe("Exact name of an existing tab."), words: wordsField });

  server.registerTool(
    "register_words",
    {
      title: "단어 등록",
      description:
        "Appends words to an existing tab. Words whose headword is already in the tab are skipped (never overwritten); " +
        "existing rows and study history are untouched. If any word is invalid, nothing is written and each problem row is listed: fix them and call again. " +
        (zh
          ? "Pinyin is compared with dictionary readings; if it contradicts them, nothing is written and the rows are returned (status needs_review): " +
            "correct the pinyin, or confirm with the user and call again with acceptPinyinWarnings: true. "
          : "") +
        `At most ${MAX_REGISTER_WORDS} words per call; for the same tab, send chunks one after another, not in parallel.`,
      inputSchema: registerInput,
      outputSchema: registerOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const { tab, words } = args;
      const acceptWarnings = "acceptPinyinWarnings" in args && args.acceptPinyinWarnings === true;
      const prepared = prepareWords(words, props.contentType, acceptWarnings);

      if (prepared.kind === "blocked") {
        return toolError(`아무것도 등록하지 않았습니다. 아래 행을 고친 뒤 전체 목록을 다시 보내세요.\n${formatRowNotes(prepared.issues)}`);
      }
      if (prepared.kind === "needs_review") {
        return reviewResult(tab, prepared.warnings);
      }

      const result = await call("registerWords", () => voca.registerWords(grant, tab, prepared.words));
      if (!result) {
        return toolError(
          "등록 결과를 확인하지 못했습니다(시트 응답 오류). 일부가 반영됐을 수 있습니다. " +
            "같은 목록으로 다시 호출하면 이미 들어간 단어는 건너뛰므로 안전합니다.",
        );
      }
      if (!result.ok) {
        if (result.code === "tab_not_found") {
          return toolError(
            `"${tab}" 탭이 없습니다. get_vocabulary_context로 탭 이름을 확인하거나, 사용자가 새 탭을 원하면 create_tab으로 만든 뒤 다시 호출하세요.`,
          );
        }
        return toolError(result.error);
      }

      const output = {
        status: "registered" as const,
        tab: result.tab,
        added: result.added.map((word) => word.hanzi),
        skipped: result.skipped,
        warnings: prepared.warnings,
      };
      return { content: text(registeredSummary(output)), structuredContent: output };
    },
  );

  return server;
}

function reviewResult(tab: string, warnings: RowNote[]): CallToolResult {
  const output = { status: "needs_review" as const, tab, added: [], skipped: [], warnings };
  return {
    content: text(
      "아무것도 등록하지 않았습니다. 병음 확인이 필요한 행이 있습니다. 병음을 고쳐 다시 보내거나, " +
        `사용자 확인 후 acceptPinyinWarnings: true로 다시 호출하세요.\n${formatRowNotes(warnings)}`,
    ),
    structuredContent: output,
  };
}

function registeredSummary(output: { tab: string; added: string[]; skipped: string[]; warnings: RowNote[] }): string {
  const parts = [output.added.length ? `${output.tab} 탭에 ${output.added.length}개 추가.` : `${output.tab} 탭에 새로 추가된 단어 없음.`];
  if (output.skipped.length) parts.push(`기존 단어 ${output.skipped.length}개 건너뜀(${listPreview(output.skipped)}).`);
  if (output.warnings.length) parts.push(`병음 경고를 확인하고 등록한 행 ${output.warnings.length}개.`);
  return parts.join(" ");
}
