import { DB } from './db';
import { dataUrlToBlob } from '@rei-standard/blob-store';
import { isBlobRef, putImageBlobDeduped, resolveRefToDataUrl } from './blobRef';
import { buildFaceLockPrompt, generateImageWithFaceLock, readImageGenConfigFromStorage, resolveImageGenEndpoint } from './imageGenApi';
import type { ImageGenApiConfig } from '../types';
import { trackEvent } from './analytics';

// 待生图队列（角色发图 [[SEND_IMAGE:]]）。
//
// 为什么需要: 生图是几十秒级的网络动作，绝不能 await 进聊天后处理的串行管线
// （会把后面的文字气泡全部卡死）。所以任务先落盘（localStorage 同步写，参照
// pendingDiary 的预写日志思路），前台立刻后台开跑；页面被切后台/冻结时 fetch
// 会被打断，任务留在队列，回前台由 handlePageBecameVisible 的 drain 补打。
// 连续失败超过上限的任务丢弃，避免每次回前台都重试一笔注定失败的扣费请求。
//
// 占位气泡联动: sendImageBubble 先落一条空 content 的 image 占位消息（metadata
// 带 imageGenScene / imageGenStatus），队列条目用 messageId 关联这条占位行。
// 成功 → 原地把占位行改成真图；失败到上限 → 占位标记 failed，界面上出现
// 「重新生图」按钮走 retryImageGen。这样"即使生图失败也有文字图兜底"，用户
// 永远看得见角色确实发过图，而不是角色"假装发过"。

const STORAGE_KEY = 'os_pending_image_gens';
const MAX_ATTEMPTS = 3;
const MAX_FACE_REFS = 4;

/** 占位消息原地更新（真图落库 / 失败标记）后广播，聊天界面监听后回刷消息列表。 */
export const IMAGE_GEN_UPDATED_EVENT = 'sully-image-gen-updated';

export interface PendingImageGen {
  id: string;
  charId: string;
  scene: string;
  attempts: number;
  createdAt: number;
  /** 关联的占位消息行 id。老队列条目（升级前落盘的）没有这个字段，走旧的"成功后另起新消息"路径。 */
  messageId?: number;
}

function read(): PendingImageGen[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(e => e && typeof e.charId === 'string') : [];
  } catch {
    return [];
  }
}

function write(list: PendingImageGen[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch (e) {
    console.warn('[pendingImageGen] persist failed', e);
  }
}

/** 预写：入队即落盘。成功或最终丢弃后用 removePendingImageGen(id) 删掉。 */
export function enqueuePendingImageGen(entry: { charId: string; scene: string; messageId?: number }): string {
  const id = `${entry.charId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const list = read();
  list.push({ ...entry, id, attempts: 0, createdAt: Date.now() });
  write(list);
  return id;
}

export function removePendingImageGen(id: string): void {
  write(read().filter(e => e.id !== id));
}

export function hasPendingImageGens(): boolean {
  return read().length > 0;
}

/** 占位行标记失败（有 messageId 的条目才有占位行可标）。DB 挂了不抛，主流程照常。 */
async function markPlaceholderFailed(messageId: number | undefined, error: string): Promise<void> {
  if (typeof messageId !== 'number') return;
  try {
    await DB.updateMessageFields(messageId, { metadata: { imageGenStatus: 'failed', imageGenError: error.slice(0, 300) } });
  } catch (e) {
    console.warn('[pendingImageGen] 占位消息标记失败状态时出错', e);
  }
}

function notifyUpdated(charId: string): void {
  try { window.dispatchEvent(new CustomEvent(IMAGE_GEN_UPDATED_EVENT, { detail: { charId } })); } catch { /* 非浏览器环境静默 */ }
}

const localDateKey = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** 生成结果 → Blob：data URL 直接转；http 直链跨域下载（失败返回 null，调用方退回存直链）。 */
async function toBlob(value: string): Promise<Blob | null> {
  if (value.startsWith('data:')) {
    try { return dataUrlToBlob(value); } catch { return null; }
  }
  if (/^https?:\/\//i.test(value)) {
    try {
      const res = await fetch(value);
      if (res.ok) return await res.blob();
    } catch { /* 跨域或网络失败，退回直链 */ }
  }
  return null;
}

// 串行保护：drain 是后台任务，多处同时触发（发图 + 回前台）会重复消费同一条队列。
let draining = false;

/**
 * 排空待生图队列（可按角色过滤）。
 *  - 生图 API 未配置 → 占位标失败（用户配置好点「重新生图」再打），不再静默卡"生成中"。
 *  - 角色没有参考脸 → 丢弃并告警：没有锁脸基准的生图等于随机换脸，不做。
 *  - 成功 → 原地更新占位消息为真图（无占位的旧条目另起新消息）+ 存相册 + 删除该条 + 刷新 UI。
 *  - 失败 → 计数；连败 MAX_ATTEMPTS 次占位标 failed 并经 onNotify 弹用户可见的失败提示
 *    （生图是几十秒级后台动作，静默失败会让用户误以为角色在"假装发图"）。
 */
export async function drainPendingImageGens(handlers?: {
  onPersisted?: (charId: string) => void;
  onNotify?: (message: string) => void;
  charId?: string;
}): Promise<void> {
  const onPersisted = handlers?.onPersisted;
  const onNotify = handlers?.onNotify;
  const charIdFilter = handlers?.charId;
  if (draining) return;
  draining = true;
  try {
    const list = read().filter(e => !charIdFilter || e.charId === charIdFilter);
    if (list.length === 0) return;
    const config: ImageGenApiConfig | undefined = readImageGenConfigFromStorage();
    if (resolveImageGenEndpoint(config) == null) {
      // API 没配置：占位不能永远停在"生成中"，标成失败让用户看见、配置好后手动重试。
      for (const entry of list) {
        await markPlaceholderFailed(entry.messageId, '生图 API 还没配置，配置好后可重新生图');
        removePendingImageGen(entry.id);
        notifyUpdated(entry.charId);
      }
      return;
    }

    for (const entry of list) {
      const char = await DB.getCharacter(entry.charId).catch(() => undefined);
      const faceRefs = (char?.faceRefs ?? [])
        .map(ref => (typeof ref?.imageRef === 'string' ? ref.imageRef.trim() : ''))
        .filter(Boolean)
        .slice(0, MAX_FACE_REFS);
      if (faceRefs.length === 0) {
        console.warn('[pendingImageGen] 角色没有可用的参考脸，丢弃这次发图', { charId: entry.charId, scene: entry.scene });
        removePendingImageGen(entry.id);
        await markPlaceholderFailed(entry.messageId, `${char?.name || '该角色'}还没上传参考脸，上传后可重新生图`);
        notifyUpdated(entry.charId);
        onNotify?.(`${char?.name || '该角色'}还没上传参考脸，这张图发不了`);
        continue;
      }
      const faceRefDataUrls = (await Promise.all(faceRefs.map(async (token) => {
        if (isBlobRef(token)) {
          const dataUrl = await resolveRefToDataUrl(token);
          return dataUrl.startsWith('data:image/') ? dataUrl : '';
        }
        return /^data:image\//i.test(token) ? token : '';
      }))).filter(Boolean);

      try {
        const image = await generateImageWithFaceLock({
          scene: entry.scene,
          faceRefDataUrls,
          config: config!,
          meta: { appId: 'chat', appName: '消息', charId: entry.charId, charName: char?.name, purpose: '角色发图' },
        });
        const blob = await toBlob(image);
        let content: string;
        if (blob) {
          const { token } = await putImageBlobDeduped(blob);
          content = token;
        } else {
          content = image;
        }
        // 有占位行就原地改成真图（用户从"生成中…"看到成品，气泡顺序不跳）；
        // 占位行没了（被删）或旧条目没有占位，退回另起新消息的老路径。
        let savedId: number | null = null;
        if (typeof entry.messageId === 'number') {
          try {
            await DB.updateMessageFields(entry.messageId, {
              content,
              metadata: { imageGenStatus: 'done', imageGenError: '', imageGenPrompt: buildFaceLockPrompt(entry.scene, faceRefDataUrls.length) },
            });
            savedId = entry.messageId;
          } catch (e) {
            console.warn('[pendingImageGen] 占位消息原地更新失败，退回另起新消息', e);
          }
        }
        if (savedId == null) {
          savedId = await DB.saveMessage({
            charId: entry.charId,
            role: 'assistant',
            type: 'image',
            content,
            metadata: { imageGenScene: entry.scene, imageGenStatus: 'done', imageGenPrompt: buildFaceLockPrompt(entry.scene, faceRefDataUrls.length) },
          } as any);
        }
        try {
          await DB.saveGalleryImage({
            id: `img-${Date.now()}-${Math.random()}`,
            charId: entry.charId,
            url: content,
            timestamp: Date.now(),
            sourceMessageId: savedId,
            savedDate: localDateKey(),
          });
        } catch (e) {
          console.warn('[pendingImageGen] 相册写入失败，消息照常落库', e);
        }
        removePendingImageGen(entry.id);
        trackEvent('角色发图', { 结果: '成功' });
        notifyUpdated(entry.charId);
        onPersisted?.(entry.charId);
      } catch (e) {
        const attempts = entry.attempts + 1;
        console.error('[pendingImageGen] 生图失败', { charId: entry.charId, attempts }, e);
        if (attempts >= MAX_ATTEMPTS) {
          removePendingImageGen(entry.id);
          trackEvent('角色发图', { 结果: '失败' });
          const msg = e instanceof Error ? e.message : String(e);
          await markPlaceholderFailed(entry.messageId, msg);
          notifyUpdated(entry.charId);
          onPersisted?.(entry.charId);
          onNotify?.(`${char?.name || '角色'}想发图但生图失败了（重试 ${MAX_ATTEMPTS} 次）：${msg.slice(0, 180)}`);
        } else {
          write(read().map(e => (e.id === entry.id ? { ...e, attempts } : e)));
        }
      }
    }
  } finally {
    draining = false;
  }
}

/**
 * 从占位消息重新生图（占位卡片上的「重新生图」按钮）。
 * 读消息 metadata 里的 scene，重置状态为生成中，重新入队并排空。
 * 返回是否受理成功（消息不存在 / scene 丢失 / 正在生成中会被拒绝，防双击重复入队）。
 */
export async function retryImageGen(messageId: number, handlers?: {
  onPersisted?: (charId: string) => void;
  onNotify?: (message: string) => void;
}): Promise<boolean> {
  const msg = await DB.getMessageById(messageId).catch(() => null);
  if (!msg || msg.type !== 'image') return false;
  const meta = (msg.metadata || {}) as Record<string, any>;
  const scene = typeof meta.imageGenScene === 'string' ? meta.imageGenScene.trim() : '';
  if (!scene) return false;
  if (meta.imageGenStatus === 'pending') return false;
  try {
    await DB.updateMessageFields(messageId, { metadata: { imageGenStatus: 'pending', imageGenError: '' } });
  } catch (e) {
    console.warn('[pendingImageGen] 重试时重置占位状态失败', e);
    return false;
  }
  notifyUpdated(msg.charId);
  enqueuePendingImageGen({ charId: msg.charId, scene, messageId });
  await drainPendingImageGens(handlers);
  return true;
}
