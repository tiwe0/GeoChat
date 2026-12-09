import { describe, expect, test } from "bun:test";
import type { RuntimeInfo } from "@geochat-ai/app";
import type { GeoChatDesktopApi } from "../src/shared/desktop-api";
import {
  createImprovementPlanUploader,
  type ImprovementPlanUploaderRuntime
} from "../src/shared/desktop/improvement-plan";
import { createDefaultDesktopConfig } from "../src/shared/desktop/desktop-config";
import type { DesktopChatMessage, DesktopConfig } from "../src/shared/desktop/workbench-types";

const runtime: RuntimeInfo = {
  platform: "darwin",
  appVersion: "0.2.4-test",
  backendBaseUrl: "http://127.0.0.1:17369",
  backendAuth: { status: "authorized", token: "test-token" }
};

const config: DesktopConfig = {
  ...createDefaultDesktopConfig("zh-CN"),
  model: {
    provider: "deepseek",
    model: "deepseek-chat",
    credentialRef: "cred-deepseek",
  },
  visionModel: {
    provider: "openai",
    model: "gpt-4o-mini",
    credentialRef: "cred-openai",
  },
  providerCredentials: {},
  skills: {
    enabled: true,
    autoActivate: true,
    enabledSkillNames: [],
    visualProfile: "exam-clean"
  },
  locale: "zh-CN"
};

function partialDesktopApi(api: Partial<GeoChatDesktopApi>): GeoChatDesktopApi {
  return api as GeoChatDesktopApi;
}

function createMemoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    }
  };
}

describe("improvement plan uploader", () => {
  test("requires an explicit native queue boundary", () => {
    expect(() => createImprovementPlanUploader({
      runtime: () => runtime,
      enabled: () => true,
      desktopRuntime: {},
    })).toThrow("Improvement plan queue storage must be supplied by the native runtime");
  });

  test("uploads queued samples through injected runtime boundaries", async () => {
    const uploadedBatches: unknown[][] = [];
    const desktopApi = partialDesktopApi({
      uploadImprovementPlanSamples: async (samples) => {
        uploadedBatches.push(samples);
        return { ok: true, accepted: samples.length, uploadedCount: samples.length, failedCount: 0 };
      }
    });
    const storage = createMemoryStorage();
    let intervalId: number | undefined;
    let clearedIntervalId: number | undefined;
    let timeoutId: number | undefined;
    let clearedTimeoutId: number | undefined;
    let onlineListener: (() => void) | undefined;
    let removedOnlineListener: (() => void) | undefined;
    const desktopRuntime: Partial<ImprovementPlanUploaderRuntime> = {
      desktopApi: () => desktopApi,
      queueStorage: storage,
      isOnline: () => true,
      setInterval: (() => {
        intervalId = 101;
        return intervalId;
      }) as unknown as typeof window.setInterval,
      clearInterval: ((id: unknown) => {
        clearedIntervalId = Number(id);
      }) as unknown as typeof window.clearInterval,
      setTimeout: (() => {
        timeoutId = 202;
        return timeoutId;
      }) as unknown as typeof window.setTimeout,
      clearTimeout: ((id: unknown) => {
        clearedTimeoutId = Number(id);
      }) as unknown as typeof window.clearTimeout,
      addOnlineListener: (handler) => {
        onlineListener = handler;
      },
      removeOnlineListener: (handler) => {
        removedOnlineListener = handler;
      }
    };
    const message: DesktopChatMessage = {
      id: "message-1",
      role: "assistant",
      content: "hello admin@example.com https://example.test/path",
      createdAt: "2026-06-24T00:00:00.000Z"
    };

    const uploader = createImprovementPlanUploader({
      runtime: () => runtime,
      enabled: () => true,
      desktopRuntime
    });

    await uploader.enqueueMessage({
      conversationId: "conversation-1",
      message,
      config,
      locale: "zh-CN",
      appVersion: runtime.appVersion
    });
    await uploader.flush();

    expect(intervalId).toBe(101);
    expect(timeoutId).toBe(202);
    expect(onlineListener).toBeDefined();
    expect(uploadedBatches).toHaveLength(1);
    expect(uploadedBatches[0]).toHaveLength(1);
    expect(uploadedBatches[0]?.[0]).toMatchObject({
      source: "desktop",
      appVersion: "0.2.4-test",
      contentRedacted: "hello [email] [url]"
    });

    uploader.dispose();

    expect(clearedIntervalId).toBe(101);
    expect(clearedTimeoutId).toBe(202);
    expect(removedOnlineListener).toBe(onlineListener);
  });
});
