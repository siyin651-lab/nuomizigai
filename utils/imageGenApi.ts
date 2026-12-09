import type { ApiPreset, CharacterProfile, ImageGenApiConfig } from '../types';
import { getApiCallAmbientContext, type ApiCallMeta } from './apiCallLog';
import { safeFetchJson } from './safeApi';
import { resolveEffectiveSlot, slotFromPreset } from './apiSlots';
import { isBlobRef, resolveRefToDataUrl } from './blobRef';
import { dataUrlToBlob } from '@rei-standard/blob-store';

/**
 * 独立生图 API — 与识图（visionApi）同构的副 API 槽位，负责「角色发图」：
 * 模型在私聊回复里输出 [[SEND_IMAGE: 画面描述]]，客户端把场景描述 + 该角色的
 * 参考脸（CharacterProfile.faceRefs）+ 锁脸铁则提示词一起交给生图端点。
 *
 * 支持两种请求形态（apiMode）：
 * - 'images'（默认）：OpenAI 兼容 images/generations（无参考图）与 images/edits
 *   （multipart，带参考脸，gpt-image-1 等）。
 * - 'chat'：对话式生图，POST chat/completions，参考脸以 image_url 内容块传入，
 *   从回复里解析出图（gemini-image 系经 new-api/one-api 类网关的常见形态）。
 */

/** 生图测试提示词：便宜、稳定、容易判断端点是否真的出图。 */
const IMAGE_GEN_TEST_PROMPT = '一张极简测试图：纯白色背景的正中央只有一个深紫色实心圆形，无其他元素。';

/**
 * 锁脸铁则 — 多轮实测沉淀的句式，要点是把五官项一项项列全（笼统的"保持一致"
 * 模型会偷懒）。脸部身份永远锁死；姿势 / 机位 / 构图的松紧由全局「锁脸强度」
 * 滑杆分三档控制（见 buildFaceLockPrompt）：越高越贴近参考图，越低越自由。
 */
const FACE_IDENTITY_RULE =
  '【绝对铁则】参考图中人物的脸部必须与参考图完全一致：五官、眉形、眼型与瞳孔、妆容、唇形唇色、脸型轮廓、肤色一模一样，发型与发色保持参考图原样。';

type FaceLockTier = 'strict' | 'balanced' | 'free';

const POSE_RULES: Record<FaceLockTier, string> = {
  // 高强度（≥80）：贴近参考图——头部角度、取景距离都照着来，姿势自由度最小。
  strict:
    '不得重绘脸部；头部旋转与倾斜角度、取景距离都贴近参考图，只允许按场景描述小幅调整人物的动作、服装与所处环境。',
  // 中档（40-79，默认）：姿势构图自由，但脸部透视别变形。
  balanced:
    '不得重绘脸部。姿势、头部角度、景别与构图按场景描述自由发挥，不要照搬参考图里的姿势和机位；但脸部角度的变化以不引起五官透视变形为限。',
  // 低强度（<40）：参考图只提供这张脸和发型，其余全部按描述来。
  free: '不得重绘脸部。身体姿势、头部角度、景别、构图与光线完全按场景描述发挥，忽略参考图的姿势与机位；参考图只提供这张脸和发型。',
};

const faceLockTier = (strength: number): FaceLockTier => (strength >= 80 ? 'strict' : strength >= 40 ? 'balanced' : 'free');

export const FACE_LOCK_STRENGTH_STORAGE_KEY = 'os_image_gen_face_lock_strength';
export const DEFAULT_FACE_LOCK_STRENGTH = 60;
/** 全局锁脸强度（0-100，所有角色共用）。没存过或存坏值时回默认档。 */
export const readFaceLockStrengthFromStorage = (): number => {
  try {
    const raw = localStorage.getItem(FACE_LOCK_STRENGTH_STORAGE_KEY);
    const n = raw == null ? NaN : Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_FACE_LOCK_STRENGTH;
    return Math.min(100, Math.max(0, Math.round(n)));
  } catch {
    return DEFAULT_FACE_LOCK_STRENGTH;
  }
};

export const writeFaceLockStrengthToStorage = (value: number): void => {
  const clamped = Math.min(100, Math.max(0, Math.round(Number.isFinite(value) ? value : DEFAULT_FACE_LOCK_STRENGTH)));
  try {
    localStorage.setItem(FACE_LOCK_STRENGTH_STORAGE_KEY, String(clamped));
  } catch { /* 存不进就本次会话用内存值 */ }
};

export const IMAGE_GEN_CHANCE_STORAGE_KEY = 'os_image_gen_chance';
/** 100 = 教会以后角色自己决定发不发（原行为）。 */
export const DEFAULT_IMAGE_GEN_CHANCE = 100;

/** 全局发图频率（0-100，所有角色共用）：每轮对话按这个概率教角色 [[SEND_IMAGE]]。 */
export const readImageGenChanceFromStorage = (): number => {
  try {
    const raw = localStorage.getItem(IMAGE_GEN_CHANCE_STORAGE_KEY);
    const n = raw == null ? NaN : Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_IMAGE_GEN_CHANCE;
    return Math.min(100, Math.max(0, Math.round(n)));
  } catch {
    return DEFAULT_IMAGE_GEN_CHANCE;
  }
};

export const writeImageGenChanceToStorage = (value: number): void => {
  const clamped = Math.min(100, Math.max(0, Math.round(Number.isFinite(value) ? value : DEFAULT_IMAGE_GEN_CHANCE)));
  try {
    localStorage.setItem(IMAGE_GEN_CHANCE_STORAGE_KEY, String(clamped));
  } catch { /* 存不进就本次会话用内存值 */ }
};

/**
 * 这一轮要不要教 [[SEND_IMAGE]]。按全局发图频率掷骰：50% 大约每两轮注入一次发图指令，
 * 没注入的轮次角色就不会发图。注入本身不等于一定发——具体节奏仍由角色性格决定，
 * 所以这是"频率旋钮"而不是精确次数。
 */
export const shouldOfferImageGenThisTurn = (chance: number = readImageGenChanceFromStorage()): boolean => {
  if (chance >= 100) return true;
  if (chance <= 0) return false;
  return Math.random() * 100 < chance;
};

export const buildFaceLockPrompt = (scene: string, refCount: number, strength: number = readFaceLockStrengthFromStorage()): string => {
  const trimmed = (scene || '').trim();
  const refIntro = refCount > 0
    ? `参考图（共 ${refCount} 张）提供的是同一位人物的脸部基准。`
    : '本次没有参考图，请直接按描述生成。';
  return [
    refIntro,
    refCount > 0 ? `${FACE_IDENTITY_RULE}${POSE_RULES[faceLockTier(strength)]}` : '',
    refCount > 0
      ? '多张参考图冲突时，以正面清晰的那张为准；参考图只提供脸部与发型，不要把参考图里的背景或服装带进结果。'
      : '',
    `场景描述：${trimmed}`,
  ].filter(Boolean).join('\n');
};

/** 把一份通用模型预设绑定到独立生图配置（保留 presetId 引用，随预设更新自动联动）。 */
export const imageGenConfigFromPreset = (preset: ApiPreset, enabled = true): ImageGenApiConfig => {
  const slot = slotFromPreset(preset);
  return {
    enabled,
    baseUrl: slot.baseUrl,
    apiKey: slot.apiKey,
    model: slot.model,
    presetId: slot.presetId,
    presetFp: slot.presetFp,
  };
};

const isLocalImageEndpoint = (url: string): boolean => {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '[::1]' ||
      h === '0.0.0.0' ||
      h.endsWith('.local') ||
      /^192\.168\./.test(h) ||
      /^10\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    );
  } catch {
    return false;
  }
};

export const resolveImageGenEndpoint = (config?: ImageGenApiConfig | null) => {
  if (!config || config.enabled !== true) return null;
  const resolved = resolveEffectiveSlot(config);
  if (!resolved || !resolved.baseUrl.trim() || !resolved.model.trim()) return null;
  if (!resolved.apiKey.trim() && !isLocalImageEndpoint(resolved.baseUrl)) return null;
  return resolved;
};

export const isImageGenApiReady = (config?: ImageGenApiConfig | null): config is ImageGenApiConfig =>
  Boolean(resolveImageGenEndpoint(config));

/**
 * 提示词侧的就绪判定：全局生图 API 已接入，且这个角色真的传过参考脸。
 * 没参考脸就不教 [[SEND_IMAGE]] —— 没有锁脸基准的生图等于随机换脸，
 * 与这个功能的存在目的相反。
 */
export const isImageGenPromptReady = (
  char: Pick<CharacterProfile, 'faceRefs'> | null | undefined,
  config?: ImageGenApiConfig | null,
): boolean => {
  if (!isImageGenApiReady(config)) return false;
  return (char?.faceRefs ?? []).some(ref => typeof ref?.imageRef === 'string' && ref.imageRef.trim());
};

/** 从 localStorage 的全局 API 配置里读独立生图槽位（设置页写入，各处只读）。 */
export const readImageGenConfigFromStorage = (): ImageGenApiConfig | undefined => {
  try {
    const raw = localStorage.getItem('os_api_config');
    if (!raw) return undefined;
    const parsed = JSON.parse(raw);
    const config = parsed?.imageGenApi;
    return config && typeof config === 'object' ? config as ImageGenApiConfig : undefined;
  } catch {
    return undefined;
  }
};

const resolveFaceRefDataUrls = async (faceRefs: CharacterProfile['faceRefs']): Promise<string[]> => {
  const tokens = (faceRefs ?? [])
    .map(ref => (typeof ref?.imageRef === 'string' ? ref.imageRef.trim() : ''))
    .filter(Boolean)
    .slice(0, 4);
  const dataUrls = await Promise.all(tokens.map(async (token) => {
    // 参考脸必须是"整字段就是一张图"的形态：blobref 令牌先在本机还原成 data URL，
    // 不依赖请求出口的令牌替换（嵌在文本中间的令牌会被替换成 [图片] 占位符，图就丢了）。
    if (isBlobRef(token)) {
      const dataUrl = await resolveRefToDataUrl(token);
      return dataUrl.startsWith('data:image/') ? dataUrl : '';
    }
    return /^data:image\//i.test(token) ? token : '';
  }));
  return dataUrls.filter(Boolean);
};

/** 从 chat/completions 回复里解析出生成的图。返回 data URL 或 http(s) 直链，取不到返回 null。 */
const extractImageFromChatResponse = (data: unknown): string | null => {
  const msg = (data as any)?.choices?.[0]?.message;
  const candidates: string[] = [];
  if (Array.isArray(msg?.images)) {
    for (const item of msg.images) {
      const url = item?.image_url?.url ?? item?.url ?? (typeof item === 'string' ? item : '');
      if (typeof url === 'string' && url) candidates.push(url);
      const b64 = item?.b64_json ?? item?.image_base64;
      if (typeof b64 === 'string' && b64) candidates.push(`data:image/png;base64,${b64}`);
    }
  }
  if (Array.isArray(msg?.content)) {
    for (const part of msg.content) {
      const url = part?.image_url?.url ?? (typeof part === 'string' ? part : '');
      if (typeof url === 'string' && url) candidates.push(url);
    }
  }
  const content = typeof msg?.content === 'string' ? msg.content : '';
  if (content) {
    for (const match of content.matchAll(/data:image\/[a-zA-Z.+-]+;base64,[A-Za-z0-9+/=]+/g)) {
      candidates.push(match[0]);
    }
  }
  return candidates.find(u => /^data:image\//i.test(u))
    ?? candidates.find(u => /^https?:\/\//i.test(u))
    ?? null;
};

/** images 系端点返回的 data[0] → data URL 或 http 直链。 */
const extractImageFromImagesResponse = (data: unknown): string | null => {
  const item = (data as any)?.data?.[0];
  const b64 = item?.b64_json;
  if (typeof b64 === 'string' && b64) return `data:image/png;base64,${b64}`;
  const url = item?.url;
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) return url;
  return null;
};

export interface GenerateFaceLockImageInput {
  scene: string;
  /** 参考脸 data URL 列表（整字段即图的形态）。 */
  faceRefDataUrls?: string[];
  config: ImageGenApiConfig;
  meta?: ApiCallMeta;
  size?: string;
}

/**
 * 调独立生图端点生成一张锁脸图，返回 data URL 或 http(s) 直链。
 * 配置不全、端点没出图、上游明确报错都会抛 Error，文案直接面向用户。
 */
export async function generateImageWithFaceLock(input: GenerateFaceLockImageInput): Promise<string> {
  const endpoint = resolveImageGenEndpoint(input.config);
  if (!endpoint) {
    throw new Error('生图 API 已开启，但 API 地址或模型尚未填写完整');
  }
  const refs = (input.faceRefDataUrls ?? []).filter(u => /^data:image\//i.test(u)).slice(0, 4);
  const prompt = buildFaceLockPrompt(input.scene, refs.length);
  const baseUrl = endpoint.baseUrl.trim().replace(/\/+$/, '');
  const ambient = getApiCallAmbientContext();
  const callMeta: ApiCallMeta = input.meta
    ? { ...input.meta, purpose: input.meta.purpose || '角色发图' }
    : {
      ...ambient,
      appName: ambient.appName || '消息',
      purpose: '角色发图',
    };
  const size = input.size?.trim() || input.config.size?.trim() || '';

  /** 对话式生图：参考脸以 image_url 内容块传入（blobref 已在上游还原成 data URL）。 */
  const callChatMode = async (): Promise<string> => {
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }];
    for (const ref of refs) content.push({ type: 'image_url', image_url: { url: ref } });
    const data = await safeFetchJson(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${endpoint.apiKey.trim() || 'sk-none'}`,
      },
      body: JSON.stringify({
        model: endpoint.model.trim(),
        messages: [{ role: 'user', content }],
        ...(size ? { size } : {}),
      }),
      __sullyMeta: { ...callMeta, slotStream: false },
    } as RequestInit, 1, 180_000, callMeta);
    const image = extractImageFromChatResponse(data);
    if (!image) throw new Error('生图 API 没有返回图片（对话式端点请确认模型支持出图）');
    return image;
  };

  /** multipart 交给 images/edits。单张用 image 字段，多张用 image[]（OpenAI SDK 口径）。 */
  const callImagesEdits = async (): Promise<string> => {
    const form = new FormData();
    form.append('model', endpoint.model.trim());
    form.append('prompt', prompt);
    form.append('n', '1');
    if (size) form.append('size', size);
    const field = refs.length > 1 ? 'image[]' : 'image';
    for (const ref of refs) {
      form.append(field, dataUrlToBlob(ref), 'face.png');
    }
    const data = await safeFetchJson(`${baseUrl}/images/edits`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${endpoint.apiKey.trim() || 'sk-none'}`,
      },
      body: form,
      __sullyMeta: { ...callMeta, slotStream: false },
    } as RequestInit, 1, 180_000, callMeta);
    const image = extractImageFromImagesResponse(data);
    if (!image) throw new Error('生图 API 没有返回图片（images/edits）');
    return image;
  };

  const callImagesGenerations = async (): Promise<string> => {
    const data = await safeFetchJson(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${endpoint.apiKey.trim() || 'sk-none'}`,
      },
      body: JSON.stringify({
        model: endpoint.model.trim(),
        prompt,
        n: 1,
        ...(size ? { size } : {}),
        response_format: 'b64_json',
      }),
      __sullyMeta: { ...callMeta, slotStream: false },
    } as RequestInit, 1, 180_000, callMeta);
    const image = extractImageFromImagesResponse(data);
    if (!image) throw new Error('生图 API 没有返回图片（images/generations）');
    return image;
  };

  const apiMode = input.config.apiMode === 'chat' ? 'chat' : 'images';
  if (apiMode === 'chat') return callChatMode();
  if (refs.length === 0) return callImagesGenerations();

  // 带参考脸走 images/edits；转售型网关（one-api/new-api 系）经常只代理了
  // generations、没实现 edits，失败时退回对话式出图再试一次（参考脸以
  // image_url 传入，锁脸效果一致）。两条路都挂才向上抛，把两边的报错都带上。
  try {
    return await callImagesEdits();
  } catch (editsError) {
    const editsMsg = editsError instanceof Error ? editsError.message : String(editsError);
    try {
      return await callChatMode();
    } catch (chatError) {
      const chatMsg = chatError instanceof Error ? chatError.message : String(chatError);
      throw new Error(`生图失败：images/edits 与对话式端点都没出图。edits：${editsMsg.slice(0, 160)}；对话式：${chatMsg.slice(0, 160)}`);
    }
  }
}

/** 设置页测试连接：发一张极简测试图，验证端点真的能出图。 */
export async function testImageGenConnection(
  config: ImageGenApiConfig,
  meta?: ApiCallMeta,
): Promise<string> {
  const image = await generateImageWithFaceLock({
    scene: IMAGE_GEN_TEST_PROMPT,
    config,
    meta: { ...meta, purpose: '测试连接' },
  });
  if (/^data:image\//i.test(image)) return '生图成功 — 已收到测试图（base64）';
  return `生图成功 — 已收到图片直链（${image.slice(0, 60)}…）`;
}
