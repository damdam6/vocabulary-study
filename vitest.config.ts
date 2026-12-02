import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// vite.config.ts에 있는 @cloudflare/vite-plugin이 순수 함수 단위 테스트 실행에
// 끼어들지 않도록, vite.config.ts를 읽지 않는 별도 설정으로 분리한다.
// workerd 전용 모듈(`cloudflare:workers`)은 Node에서 대역으로 바꿔 진입점 클래스를 불러올 수 있게 한다.
export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(new URL("./tests/stubs/cloudflare-workers.ts", import.meta.url)),
    },
  },
  test: {},
});
