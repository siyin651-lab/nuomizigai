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

const STORAGE_KEY = 'os_pending_image_gens';
const MAX_ATTEMPTS = 3;
const MAX_FACE_REFS = 4;

export interface PendingImageGen {
  id: string;
  charId: string;
  scene: string;
  attempts: number;
  createdAt: number;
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
export function enqueuePendingImageGen(entry: { charId: string; scene: string }): string {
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
 *  - 生图 API 未配置 → 整体跳过（留在队列，等配置好再打）。
 *  - 角色没有参考脸 → 丢弃并告警：没有锁脸基准的生图等于随机换脸，不做。
 *  - 成功 → assistant 图片消息落库 + 存相册 + 删除该条 + onPersisted 刷新 UI。
 *  - 失败 → 计数；连败 MAX_ATTEMPTS 次丢弃并经 onNotify 弹用户可见的失败提示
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
    if (resolveImageGenEndpoint(config) == null) return;

    for (const entry of list) {
      const char = await DB.getCharacter(entry.charId).catch(() => undefined);
      const faceRefs = (char?.faceRefs ?? [])
        .map(ref => (typeof ref?.imageRef === 'string' ? ref.imageRef.trim() : ''))
        .filter(Boolean)
        .slice(0, MAX_FACE_REFS);
      if (faceRefs.length === 0) {
        console.warn('[pendingImageGen] 角色没有可用的参考脸，丢弃这次发图', { charId: entry.charId, scene: entry.scene });
        removePendingImageGen(entry.id);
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
        const savedId = await DB.saveMessage({
          charId: entry.charId,
          role: 'assistant',
          type: 'image',
          content,
          metadata: { imageGenScene: entry.scene, imageGenPrompt: buildFaceLockPrompt(entry.scene, faceRefDataUrls.length) },
        } as any);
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
        onPersisted?.(entry.charId);
      } catch (e) {
        const attempts = entry.attempts + 1;
        console.error('[pendingImageGen] 生图失败', { charId: entry.charId, attempts }, e);
        if (attempts >= MAX_ATTEMPTS) {
          removePendingImageGen(entry.id);
          trackEvent('角色发图', { 结果: '失败' });
          const msg = e instanceof Error ? e.message : String(e);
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
