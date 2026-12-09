/** 문자별 사전 성조를 등록 병음과 비교한다. 다음자의 문맥상 음가는 별도로 검토한다. */
import { pinyin } from "pinyin-pro";
import { MAX_HANZI_CODE_POINTS, MAX_PINYIN_CODE_POINTS, REGISTRATION_PUNCTUATION, TONED_VOWELS } from "./registration.ts";

export type PinyinReview = "match" | "mismatch" | "unverified" | "invalid_tone";
export const PINYIN_REVIEW_WARNING = "병음을 자동 확인하지 못했어요. 원문과 함께 확인하세요.";
export const PINYIN_TONE_ERROR = "병음은 모든 한자 음절에 경성이나 변조 없이 사전 성조를 표기해야 합니다.";
export const MAX_PINYIN_TRANSITIONS = 20_000;

const separators = new Set(` \u3000${REGISTRATION_PUNCTUATION}`);
const syllable = new RegExp(`^[a-zü${TONED_VOWELS}]+$`, "u");
const toneMark = new RegExp(`[${TONED_VOWELS}]`, "u");
const hanzi = /^[一-鿿]$/u;
const digit = /^[0-9]$/u;
const digitReadings = ["líng", "yī", "èr liǎng", "sān", "sì", "wǔ", "liù", "qī", "bā", "jiǔ"];

function withoutTone(value: string): string {
  return value.normalize("NFD").replace(/[\u0300\u0301\u0304\u030c]/gu, "").normalize("NFC");
}

export function reviewPinyin(sourceText: string, claimedPinyin: string): PinyinReview {
  const source = sourceText.normalize("NFC");
  const claim = claimedPinyin.normalize("NFC").toLowerCase();
  if (Array.from(source).length > MAX_HANZI_CODE_POINTS || Array.from(claim).length > MAX_PINYIN_CODE_POINTS) return "unverified";
  const parts = source.normalize("NFKC").match(/[a-zA-Z]+|[0-9]|[一-鿿]/gu) ?? [];
  const normalized = Array.from(claim).filter((c) => !separators.has(c)).join("");
  if (!parts.some((part) => hanzi.test(part)) || !normalized) return "unverified";
  const plainClaim = withoutTone(normalized);
  if (plainClaim.length !== normalized.length) return "unverified";

  const cache = new Map<string, { marked: string; plain: string; hasTone: boolean }[]>();
  let ambiguous = false;
  let transitions = 0;
  // 병음 철자가 일치하는 위치별로 사전 성조까지 일치하는 경로가 있는지 기록한다.
  let offsets = new Map([[0, true]]);
  for (const part of parts) {
    const isHanzi = hanzi.test(part);
    let candidates = cache.get(part);
    if (!candidates) {
      let readings: string[];
      if (isHanzi) {
        readings = pinyin(part, { multiple: true, type: "array", toneType: "symbol" });
        if (!readings.length || readings.some((candidate) => !syllable.test(candidate))) return "unverified";
      } else {
        readings = digit.test(part) ? digitReadings[Number(part)].split(" ") : [part.toLowerCase()];
      }
      candidates = readings.map((marked) => ({ marked, plain: withoutTone(marked), hasTone: toneMark.test(marked) }));
      cache.set(part, candidates);
    }
    if (!isHanzi || candidates.length > 1) ambiguous = true;

    const next = new Map<number, boolean>();
    for (const [offset, tonesMatch] of offsets) {
      for (const { marked, plain, hasTone } of candidates) {
        if (++transitions > MAX_PINYIN_TRANSITIONS) return "unverified";
        if (!plainClaim.startsWith(plain, offset)) continue;
        const end = offset + plain.length;
        const exact = tonesMatch && (!isHanzi || hasTone) && normalized.slice(offset, end) === marked;
        next.set(end, exact || next.get(end) === true);
      }
    }
    offsets = next;
  }

  const exact = offsets.get(normalized.length);
  if (exact === false) return "invalid_tone";
  if (ambiguous) return "unverified";
  return exact ? "match" : "mismatch";
}
