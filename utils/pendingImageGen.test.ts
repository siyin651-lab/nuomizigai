import { beforeEach, describe, expect, it, vi } from 'vitest';

// 占位文字图流程（角色发图 [[SEND_IMAGE:]] → 先落占位气泡 → 原地变真图 / 失败可重试）。
// DB 与生图通道全部 mock，只测 pendingImageGen 自己的编排逻辑。

const h = vi.hoisted(() => ({
  generateImageWithFaceLock: vi.fn(),
  resolveImageGenEndpoint: vi.fn<any>(() => 'https://example.test/v1'),
  readImageGenConfigFromStorage: vi.fn(() => ({ enabled: true, apiMode: 'images', baseUrl: 'https://example.test/v1', apiKey: 'k', model: 'm', size: '' })),
  buildFaceLockPrompt: vi.fn(() => 'FACE_LOCK_PROMPT'),
  putImageBlobDeduped: vi.fn(async () => ({ token: 'blobref:b_mock' })),
  // DB 类 mock 用 any 收窄不了参数就放宽，测试里要断言 calls[0][0] 与 mockResolvedValue 换实现。
  saveMessage: vi.fn<any>(async () => 999),
  updateMessageFields: vi.fn<any>(async () => undefined),
  saveGalleryImage: vi.fn<any>(async () => undefined),
  getCharacter: vi.fn<any>(async () => ({ id: 'c1', name: '小雪', faceRefs: [{ imageRef: 'data:image/png;base64,iVBORw0KGgo=' }] })),
  getMessageById: vi.fn<any>(async () => null),
  trackEvent: vi.fn(),
}));

vi.mock('./imageGenApi', () => ({
  generateImageWithFaceLock: h.generateImageWithFaceLock,
  resolveImageGenEndpoint: h.resolveImageGenEndpoint,
  readImageGenConfigFromStorage: h.readImageGenConfigFromStorage,
  buildFaceLockPrompt: h.buildFaceLockPrompt,
}));

vi.mock('./blobRef', () => ({
  isBlobRef: () => false,
  putImageBlobDeduped: h.putImageBlobDeduped,
  resolveRefToDataUrl: vi.fn(async () => ''),
}));

vi.mock('./analytics', () => ({ trackEvent: h.trackEvent }));

vi.mock('./db', () => ({
  DB: {
    saveMessage: h.saveMessage,
    updateMessageFields: h.updateMessageFields,
    saveGalleryImage: h.saveGalleryImage,
    getCharacter: h.getCharacter,
    getMessageById: h.getMessageById,
  },
}));

import { drainPendingImageGens, enqueuePendingImageGen, hasPendingImageGens, retryImageGen } from './pendingImageGen';

const OK_IMAGE = 'data:image/png;base64,iVBORw0KGgo=';

describe('pendingImageGen 占位气泡流程', () => {
  beforeEach(() => {
    localStorage.removeItem('os_pending_image_gens');
    vi.clearAllMocks();
    h.resolveImageGenEndpoint.mockReturnValue('https://example.test/v1');
    h.generateImageWithFaceLock.mockReset();
    h.generateImageWithFaceLock.mockResolvedValue(OK_IMAGE);
  });

  it('成功时原地更新占位消息为真图，不另起新消息', async () => {
    enqueuePendingImageGen({ charId: 'c1', scene: '在窗边看雪', messageId: 42 });
    await drainPendingImageGens();
    expect(h.updateMessageFields).toHaveBeenCalledWith(42, expect.objectContaining({
      content: 'blobref:b_mock',
      metadata: expect.objectContaining({ imageGenStatus: 'done', imageGenPrompt: 'FACE_LOCK_PROMPT' }),
    }));
    expect(h.saveMessage).not.toHaveBeenCalled();
    expect(h.saveGalleryImage).toHaveBeenCalledWith(expect.objectContaining({ sourceMessageId: 42 }));
    expect(hasPendingImageGens()).toBe(false);
  });

  it('没有占位行的旧条目（升级前落盘）成功后另起新消息', async () => {
    enqueuePendingImageGen({ charId: 'c1', scene: '老条目' });
    await drainPendingImageGens();
    expect(h.saveMessage).toHaveBeenCalledTimes(1);
    expect(h.saveMessage.mock.calls[0][0]).toEqual(expect.objectContaining({ type: 'image', content: 'blobref:b_mock', metadata: expect.objectContaining({ imageGenStatus: 'done' }) }));
    expect(h.updateMessageFields).not.toHaveBeenCalled();
  });

  it('连败到上限后占位标失败、队列清空并通知', async () => {
    h.generateImageWithFaceLock.mockRejectedValue(new Error('boom'));
    const notify = vi.fn();
    enqueuePendingImageGen({ charId: 'c1', scene: '会失败的图', messageId: 7 });
    for (let i = 0; i < 3; i++) await drainPendingImageGens({ onNotify: notify });
    expect(h.updateMessageFields).toHaveBeenCalledWith(7, expect.objectContaining({
      metadata: expect.objectContaining({ imageGenStatus: 'failed', imageGenError: 'boom' }),
    }));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(hasPendingImageGens()).toBe(false);
  });

  it('生图 API 未配置时占位标失败，不静默卡在生成中', async () => {
    h.resolveImageGenEndpoint.mockReturnValue(null);
    enqueuePendingImageGen({ charId: 'c1', scene: '没配 API', messageId: 5 });
    await drainPendingImageGens();
    expect(h.updateMessageFields).toHaveBeenCalledWith(5, expect.objectContaining({
      metadata: expect.objectContaining({ imageGenStatus: 'failed' }),
    }));
    expect(h.generateImageWithFaceLock).not.toHaveBeenCalled();
    expect(hasPendingImageGens()).toBe(false);
  });

  it('角色没有参考脸时占位标失败并告警', async () => {
    h.getCharacter.mockResolvedValue({ id: 'c1', name: '小雪', faceRefs: [] });
    const notify = vi.fn();
    enqueuePendingImageGen({ charId: 'c1', scene: '没参考脸', messageId: 9 });
    await drainPendingImageGens({ onNotify: notify });
    expect(h.updateMessageFields).toHaveBeenCalledWith(9, expect.objectContaining({
      metadata: expect.objectContaining({ imageGenStatus: 'failed' }),
    }));
    expect(notify).toHaveBeenCalled();
    expect(hasPendingImageGens()).toBe(false);
    h.getCharacter.mockResolvedValue({ id: 'c1', name: '小雪', faceRefs: [{ imageRef: 'data:image/png;base64,iVBORw0KGgo=' }] });
  });

  it('retryImageGen 重置占位状态并重新入队生成', async () => {
    h.getMessageById.mockResolvedValue({ id: 7, charId: 'c1', type: 'image', content: '', metadata: { imageGenScene: '重试这张', imageGenStatus: 'failed', imageGenError: 'boom' } });
    const ok = await retryImageGen(7);
    expect(ok).toBe(true);
    expect(h.updateMessageFields).toHaveBeenCalledWith(7, expect.objectContaining({
      metadata: expect.objectContaining({ imageGenStatus: 'pending', imageGenError: '' }),
    }));
    expect(h.generateImageWithFaceLock).toHaveBeenCalledTimes(1);
    expect(h.updateMessageFields).toHaveBeenLastCalledWith(7, expect.objectContaining({ content: 'blobref:b_mock' }));
  });

  it('生成中的占位拒绝重试（防双击重复入队）', async () => {
    h.getMessageById.mockResolvedValue({ id: 7, charId: 'c1', type: 'image', content: '', metadata: { imageGenScene: '生成中', imageGenStatus: 'pending' } });
    const ok = await retryImageGen(7);
    expect(ok).toBe(false);
    expect(h.updateMessageFields).not.toHaveBeenCalled();
    expect(h.generateImageWithFaceLock).not.toHaveBeenCalled();
  });
});
